import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serializeChatMessages } from '@eku-pi/shared';
import { and, eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import { MessageRepository } from '../db/messages.js';
import { mediaLinks, messageMedia, messages, stickerPacks, stickers } from '../db/schema.js';
import { MessageViewBuilder } from '../messages/message-view.js';
import { DEFAULT_SETTINGS } from '../settings/runtime-settings.js';
import {
  bytesResponse,
  createIngestFixture,
  type IngestFixture,
} from '../test-harness/ingest-fixture.js';
import {
  animatedGif,
  animatedWebp,
  gradientPng,
  nearCopy,
  noiseFrames,
  noiseImage,
  oneFrameAnimatedWebp,
} from '../test-harness/media-fixtures.js';
import { storedOf } from './analyzer.js';
import { writePreparedMedia } from './commit.js';
import {
  animatedWebpToGif,
  DecodeBudgetError,
  ImageProcessError,
  sampleFrames,
  visualSignature,
} from './image-ops.js';
import type { MediaPipeline } from './pipeline.js';
import { MediaItemRepository } from './repository.js';
import { objectRelativePath } from './store.js';
import type { IngestPipeline } from './types.js';
import { visualMatchConfig } from './visual-match.js';

// Spies around the real operations, to count how often each runs and to make one fail.
vi.mock('./image-ops.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./image-ops.js')>();
  return {
    ...actual,
    sampleFrames: vi.fn(actual.sampleFrames),
    visualSignature: vi.fn(actual.visualSignature),
    animatedWebpToGif: vi.fn(actual.animatedWebpToGif),
  };
});

const md5 = (b: Buffer) => crypto.createHash('md5').update(b).digest('hex');

let tmpDir: string;
let fx: IngestFixture;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-pipeline-'));
  vi.mocked(sampleFrames).mockClear();
  vi.mocked(animatedWebpToGif).mockClear();
});

afterEach(async () => {
  await fx.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function setup(wrapPipeline?: (pipeline: MediaPipeline) => IngestPipeline): IngestFixture {
  fx = createIngestFixture({ mediaDir: tmpDir, ...(wrapPipeline ? { wrapPipeline } : {}) });
  return fx;
}

function setMedia(patch: Partial<typeof DEFAULT_SETTINGS.media>): void {
  fx.settings.override({
    ...fx.settings.get(),
    media: { ...fx.settings.get().media, ...patch },
  });
}

async function receive(
  bytes: Buffer,
  attachment: { kind?: 'image' | 'gif' } = {},
): Promise<{ messageId: string; row: typeof messageMedia.$inferSelect }> {
  fx.respond.next = async () => bytesResponse(bytes);
  const messageId = fx.addMessage([{ kind: attachment.kind ?? 'image' }]);
  fx.service.enqueueMessage(messageId);
  await fx.service.waitForMessages([messageId], 60_000);
  const [row] = fx.mediaRows(messageId);
  if (!row) throw new Error('no attachment row');
  return { messageId, row };
}

const item = (contentId: string) => fx.files.item(contentId);

function links(from: string) {
  return fx.handle.db.select().from(mediaLinks).where(eq(mediaLinks.fromContentId, from)).all();
}

function objectExists(contentId: string, mime: string): boolean {
  return fs.existsSync(fx.store.resolvePath(objectRelativePath(contentId, mime)));
}

describe('animated WebP', () => {
  it('is stored as a GIF, linked from the WebP, and the WebP object is deleted after the job', async () => {
    setup();
    const webp = await animatedWebp(noiseFrames(4));
    const webpId = md5(webp);
    const { row } = await receive(webp);
    await fx.files.idle();

    expect(row).toMatchObject({ status: 'ok', kind: 'gif' });
    const gifId = row.contentId ?? '';
    expect(gifId).not.toBe(webpId);
    expect(item(gifId)).toMatchObject({
      origin: 'source',
      mediaKind: 'gif',
      mimeType: 'image/gif',
      frameCount: 4,
      width: 60,
      height: 40,
      analysisError: null,
      describeStatus: 'none',
    });
    expect(item(gifId)?.dhashHex).toMatch(/^[0-9a-f]{16}$/);
    expect(item(webpId)).toBeUndefined();
    const [link] = links(webpId);
    expect(link).toMatchObject({ relation: 'gif_of_webp', toContentId: gifId });
    expect(objectExists(webpId, 'image/webp')).toBe(false);
    expect(objectExists(gifId, 'image/gif')).toBe(true);
    expect(vi.mocked(animatedWebpToGif)).toHaveBeenCalledTimes(1);
    // Four frames reach animMinFrames, so the renditions were built after the commit.
    expect(
      links(gifId)
        .map((l) => l.relation)
        .sort(),
    ).toEqual(['anim_video', 'frame_sheet']);

    // The same WebP again reuses the GIF the link names.
    const second = await receive(webp);
    await fx.files.idle();
    expect(second.row).toMatchObject({ status: 'ok', kind: 'gif', contentId: gifId });
    expect(vi.mocked(animatedWebpToGif)).toHaveBeenCalledTimes(1);
    expect(objectExists(webpId, 'image/webp')).toBe(false);
  });

  it('converts once when two downloads of it run at once, and deletes it after both jobs', async () => {
    let prepares = 0;
    let openGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    setup((pipeline) => ({
      async prepare(stored) {
        prepares += 1;
        const mine = prepares;
        const prepared = await pipeline.prepare(stored);
        // The second job holds its download pin until the test lets it commit.
        if (mine === 2) await gate;
        return prepared;
      },
      afterStored: (input) => pipeline.afterStored(input),
    }));
    expect(fx.settings.get().media.downloadConcurrency).toBe(3);
    const webp = await animatedWebp(noiseFrames(5, 30));
    const webpId = md5(webp);
    // Both downloads are answered together, so both jobs are in flight at once.
    let arrived = 0;
    let answerBoth: () => void = () => {};
    const bothArrived = new Promise<void>((resolve) => {
      answerBoth = resolve;
    });
    fx.respond.next = async () => {
      arrived += 1;
      if (arrived === 2) answerBoth();
      await bothArrived;
      return bytesResponse(webp);
    };
    const first = fx.addMessage([{}]);
    const second = fx.addMessage([{}]);
    fx.service.enqueueMessage(first);
    fx.service.enqueueMessage(second);
    const status = (id: string) => fx.mediaRows(id)[0]?.status;
    // Either job may reach prepare first; the other one is held at the gate.
    await vi.waitFor(
      () => {
        expect(prepares).toBe(2);
        expect([status(first), status(second)].filter((s) => s === 'ok')).toHaveLength(1);
      },
      { timeout: 30_000 },
    );
    const [done, held] = status(first) === 'ok' ? [first, second] : [second, first];
    await fx.service.waitForMessages([done], 60_000);
    await fx.files.idle();

    const gifId = fx.mediaRows(done)[0]?.contentId ?? '';
    expect(fx.mediaRows(done)[0]).toMatchObject({ status: 'ok', kind: 'gif' });
    expect(fx.mediaRows(held)[0]).toMatchObject({ status: 'pending' });
    // The held job still has the WebP pinned.
    expect(objectExists(webpId, 'image/webp')).toBe(true);

    openGate();
    await fx.service.waitForMessages([held], 60_000);
    await fx.files.idle();
    expect(fx.mediaRows(held)[0]).toMatchObject({ status: 'ok', kind: 'gif', contentId: gifId });
    expect(vi.mocked(animatedWebpToGif)).toHaveBeenCalledTimes(1);
    expect(objectExists(webpId, 'image/webp')).toBe(false);
    expect(objectExists(gifId, 'image/gif')).toBe(true);
    expect(fx.store.isPinned(gifId)).toBe(false);
    expect(fx.store.isPinned(webpId)).toBe(false);
  });

  it('converts an animation of one frame too, to a still GIF', async () => {
    setup();
    const webp = await oneFrameAnimatedWebp({ seed: 12 });
    const webpId = md5(webp);
    const { row } = await receive(webp);
    await fx.files.idle();
    const gifId = row.contentId ?? '';
    expect(row).toMatchObject({ status: 'ok', kind: 'image' });
    expect(gifId).not.toBe(webpId);
    expect(item(gifId)).toMatchObject({
      mediaKind: 'image',
      mimeType: 'image/gif',
      frameCount: 1,
      analysisError: null,
    });
    expect(links(webpId)).toMatchObject([{ relation: 'gif_of_webp', toContentId: gifId }]);
    expect(objectExists(webpId, 'image/webp')).toBe(false);
  });

  it('converts a WebP whose frames are over the decode budget only together', async () => {
    setup();
    setMedia({ decodeBudgetBytes: 16_777_216 });
    // 1100×1000×4 bytes × 4 frames = 17.6 MB, over the 16 MiB budget.
    const webp = await animatedWebp({
      frames: [{ seed: 1 }, [255, 0, 0], [0, 255, 0], [0, 0, 255]],
      delays: [100, 100, 100, 100],
      width: 1100,
      height: 1000,
    });
    const { row } = await receive(webp);
    await fx.files.idle();
    expect(item(row.contentId as string)).toMatchObject({
      mimeType: 'image/gif',
      frameCount: 4,
      analysisError: null,
      describeStatus: 'none',
    });
  });

  it('keeps a WebP it cannot convert, to be described from its own frames', async () => {
    setup();
    vi.mocked(animatedWebpToGif).mockRejectedValueOnce(new DecodeBudgetError('too much'));
    const webp = await animatedWebp({
      frames: [{ seed: 1 }, [255, 0, 0], [0, 255, 0], [0, 0, 255]],
      delays: [100, 100, 100, 100],
      width: 1100,
      height: 1000,
    });
    const webpId = md5(webp);
    const { row } = await receive(webp);
    await fx.files.idle();
    expect(row).toMatchObject({ status: 'ok', kind: 'gif', contentId: webpId });
    expect(item(webpId)).toMatchObject({
      mimeType: 'image/webp',
      mediaKind: 'gif',
      frameCount: 4,
      analysisError: 'webp_convert_failed',
      describeStatus: 'none',
    });
    expect(item(webpId)?.dhashHex).toMatch(/^[0-9a-f]{16}$/);
    expect(vi.mocked(animatedWebpToGif)).toHaveBeenCalledTimes(1);
    expect(await fx.files.animationRenditions(webpId, { create: true })).toMatchObject({
      frames: 4,
    });
    expect(objectExists(webpId, 'image/webp')).toBe(true);
  });

  it('converts a WebP again after a failed conversion, and leaves the one kept then', async () => {
    setup();
    const webp = await animatedWebp(noiseFrames(3, 20));
    const webpId = md5(webp);
    vi.mocked(animatedWebpToGif).mockRejectedValueOnce(new ImageProcessError('timeout'));
    const first = await receive(webp);
    await fx.files.idle();
    expect(first.row).toMatchObject({ status: 'ok', contentId: webpId });
    expect(item(webpId)).toMatchObject({
      analysisError: 'webp_convert_failed',
      describeStatus: 'none',
    });

    const second = await receive(webp);
    await fx.files.idle();
    const gifId = second.row.contentId ?? '';
    expect(item(gifId)).toMatchObject({
      mimeType: 'image/gif',
      frameCount: 3,
      analysisError: null,
    });
    expect(links(webpId)).toContainEqual(
      expect.objectContaining({ relation: 'gif_of_webp', toContentId: gifId }),
    );
    // The first message still shows the stored WebP.
    expect(fx.mediaRows(first.messageId)[0]?.contentId).toBe(webpId);
    expect(objectExists(webpId, 'image/webp')).toBe(true);
  });
});

describe('picture analysis at download', () => {
  it('corrects the kind from the frame count, and leaves her own sticker rows alone', async () => {
    setup();
    const single = await animatedGif({ frames: [{ seed: 9 }], delays: [100] });
    const one = await receive(single, { kind: 'gif' });
    expect(one.row).toMatchObject({ status: 'ok', kind: 'image' });
    expect(item(md5(single))).toMatchObject({ mediaKind: 'image', frameCount: 1 });

    const multi = await animatedGif(noiseFrames(2, 40));
    // Her earlier outbound sticker with the same bytes keeps its kind.
    new MessageRepository(fx.handle).insertMessage(
      {
        id: newId('msg'),
        groupId: fx.groupId,
        accountId: fx.accountId,
        platformMsgId: 'out-1',
        direction: 'out',
        createdAt: fx.clock.now(),
      },
      [
        {
          ordinal: 0,
          kind: 'sticker',
          status: 'ok',
          contentId: md5(multi),
          updatedAt: fx.clock.now(),
        },
      ],
    );
    const two = await receive(multi, { kind: 'image' });
    expect(two.row).toMatchObject({ status: 'ok', kind: 'gif' });
    expect(item(md5(multi))).toMatchObject({ mediaKind: 'gif', frameCount: 2 });
    const stickerRows = fx.handle.db
      .select({ kind: messageMedia.kind })
      .from(messageMedia)
      .where(and(eq(messageMedia.contentId, md5(multi)), eq(messageMedia.kind, 'sticker')))
      .all();
    expect(stickerRows).toEqual([{ kind: 'sticker' }]);
    // Two frames are below animMinFrames: no renditions.
    await fx.files.idle();
    expect(links(md5(multi))).toEqual([]);
  });

  it('accepts a GIF whose frames are over the decode budget only together', async () => {
    setup();
    // 1100×1000×4 bytes × 4 frames = 17.6 MB, over the 16 MiB budget.
    setMedia({ decodeBudgetBytes: 16_777_216 });
    const gif = await animatedGif({
      frames: [{ seed: 2 }, [255, 0, 0], [0, 255, 0], [0, 0, 255]],
      delays: [100, 100, 100, 100],
      width: 1100,
      height: 1000,
    });
    await receive(gif);
    await fx.files.idle();
    expect(item(md5(gif))).toMatchObject({
      frameCount: 4,
      analysisError: null,
      describeStatus: 'none',
    });
    const made = await fx.files.animationRenditions(md5(gif), { create: true });
    expect(made).toMatchObject({ frames: 4 });
  });

  it('marks a GIF with a frame over the decode budget unsupported, keeps the row and its first-frame dHash', async () => {
    setup();
    setMedia({ decodeBudgetBytes: 4_000_000 });
    const gif = await animatedGif({
      frames: [{ seed: 2 }, [255, 0, 0], [0, 255, 0], [0, 0, 255]],
      delays: [100, 100, 100, 100],
      width: 1100,
      height: 1000,
    });
    const { row } = await receive(gif);
    await fx.files.idle();
    expect(row).toMatchObject({ status: 'ok', kind: 'gif' });
    expect(item(md5(gif))).toMatchObject({
      frameCount: 4,
      analysisError: 'decode_budget',
      describeStatus: 'unsupported',
    });
    expect(item(md5(gif))?.dhashHex).toMatch(/^[0-9a-f]{16}$/);
    expect(vi.mocked(sampleFrames)).not.toHaveBeenCalled();
    expect(links(md5(gif))).toEqual([]);
  });

  it('lifts a refusal a timeout caused when the same content arrives again', async () => {
    setup();
    const gif = await animatedGif(noiseFrames(4, 45));
    vi.mocked(visualSignature).mockRejectedValueOnce(new ImageProcessError('timeout'));
    await receive(gif);
    await fx.files.idle();
    expect(item(md5(gif))).toMatchObject({
      analysisError: 'unreadable',
      describeStatus: 'unsupported',
      dhashHex: null,
    });
    expect(links(md5(gif))).toEqual([]);

    const again = await receive(gif);
    await fx.files.idle();
    expect(again.row).toMatchObject({ status: 'ok', kind: 'gif', contentId: md5(gif) });
    expect(item(md5(gif))).toMatchObject({ analysisError: null, describeStatus: 'none' });
    expect(item(md5(gif))?.dhashHex).toMatch(/^[0-9a-f]{16}$/);
    expect(
      links(md5(gif))
        .map((l) => l.relation)
        .sort(),
    ).toEqual(['anim_video', 'frame_sheet']);
  });

  it('refuses a still above the pixel limit and signs one that only exceeds the animation budget', async () => {
    setup();
    setMedia({ stillMaxMegapixels: 10, decodeBudgetBytes: 16_777_216 });
    const huge = await sharp({
      create: { width: 3200, height: 3200, channels: 3, background: { r: 9, g: 9, b: 9 } },
    })
      .png()
      .toBuffer();
    const refused = await receive(huge);
    expect(refused.row).toMatchObject({ status: 'ok', kind: 'image' });
    expect(item(md5(huge))).toMatchObject({
      analysisError: 'pixel_limit',
      describeStatus: 'unsupported',
      dhashHex: null,
    });

    // 2200×2000 = 4.4 Mpx: above the 16 MiB budget's 4.19 Mpx, below the 10 Mpx still limit.
    const large = await gradientPng(2200, 2000, [10, 60, 200], [250, 220, 40]);
    const signed = await receive(large);
    expect(signed.row).toMatchObject({ status: 'ok', kind: 'image' });
    expect(item(md5(large))).toMatchObject({
      width: 2200,
      height: 2000,
      frameCount: 1,
      analysisError: null,
      describeStatus: 'none',
    });
    expect(item(md5(large))?.dhashHex).toMatch(/^[0-9a-f]{16}$/);
    const view = await fx.files.readForModel(md5(large), { create: true });
    expect(await sharp(view?.data).metadata()).toMatchObject({ format: 'jpeg', width: 1536 });
  });

  it('marks unreadable bytes unsupported without failing the download', async () => {
    setup();
    const corrupt = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(64, 3),
    ]);
    const { row } = await receive(corrupt);
    expect(row).toMatchObject({ status: 'ok', kind: 'image' });
    expect(item(md5(corrupt))).toMatchObject({
      analysisError: 'unreadable',
      describeStatus: 'unsupported',
      frameCount: null,
    });
  });

  it('builds renditions once when model reads race the post-commit build', async () => {
    setup();
    const gif = await animatedGif({ ...noiseFrames(8, 50), width: 80, height: 60 });
    const gifId = md5(gif);
    const storeRendition = vi.spyOn(fx.files, 'storeRendition');
    await receive(gif);
    // afterStored has started the build; these join it.
    const [view, renditions] = await Promise.all([
      fx.files.readForModel(gifId, { create: true }),
      fx.files.animationRenditions(gifId, { create: true }),
    ]);
    await fx.files.idle();
    expect(view).toMatchObject({ mimeType: 'image/jpeg', frames: 8 });
    expect(renditions?.frames).toBe(8);
    expect(vi.mocked(sampleFrames)).toHaveBeenCalledTimes(1);
    expect(storeRendition.mock.calls.map((c) => c[1]).sort()).toEqual([
      'anim_video',
      'frame_sheet',
    ]);
    expect(links(gifId)).toHaveLength(2);
  });

  it('resolves waitForMessages only after the commit and afterStored', async () => {
    const events: string[] = [];
    setup((pipeline) => ({
      prepare: (stored) => pipeline.prepare(stored),
      afterStored(input) {
        if (input.messageId === null) throw new Error('The file came with a message');
        const [row] = fx.mediaRows(input.messageId);
        events.push(`afterStored:${row?.status}`);
        pipeline.afterStored(input);
      },
    }));
    const png = await noiseImage(60);
    fx.respond.next = async () => bytesResponse(png);
    const id = fx.addMessage([{}]);
    fx.service.enqueueMessage(id);
    await fx.service.waitForMessages([id], 60_000).then(() => {
      events.push(`resolved:${fx.mediaRows(id)[0]?.status}`);
    });
    expect(events).toEqual(['afterStored:ok', 'resolved:ok']);
  });
});

describe('storedOf', () => {
  it('refuses a row whose media kind is none it knows', async () => {
    setup();
    const pinned = await fx.store.putBuffer(await noiseImage(84), { kindHint: 'image' });
    new MediaItemRepository(fx.handle).upsertMediaItem({ ...pinned.stored, now: fx.clock.now() });
    pinned.release();
    const row = new MediaItemRepository(fx.handle).get(pinned.stored.contentId);
    if (row === undefined || row.filePath === null) throw new Error('no stored row');
    const filePath = row.filePath;
    expect(storedOf({ ...row, filePath }).mediaKind).toBe('image');
    expect(() => storedOf({ ...row, filePath, mediaKind: 'sticker' })).toThrow();
  });
});

describe('sticker recognition', () => {
  it('recognises a recompressed repost of a sticker', async () => {
    setup();
    const stickerBytes = await noiseImage(90, { width: 240, height: 240 });
    const pinned = await fx.store.putBuffer(stickerBytes, { kindHint: 'image' });
    const now = fx.clock.now();
    writePreparedMedia(fx.handle, await fx.analyzer.prepare(pinned.stored), now);
    pinned.release();
    fx.handle.db
      .insert(stickerPacks)
      .values({ id: 'spk_1', name: '群里的表情', createdAt: now, updatedAt: now })
      .run();
    fx.handle.db
      .insert(stickers)
      .values({
        id: 'stk_1',
        packId: 'spk_1',
        contentId: pinned.stored.contentId,
        shortCode: 'wave',
        description: '艾可开心地挥手',
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const repost = await nearCopy(stickerBytes);
    expect(md5(repost)).not.toBe(pinned.stored.contentId);
    const { messageId, row } = await receive(repost);
    expect(row).toMatchObject({ status: 'ok', kind: 'image' });
    const identity = new IdentityRepository(fx.handle);
    const { userId } = identity.resolveOrCreateUser({
      accountId: fx.accountId,
      platformUserId: 'alice',
      platformUsername: 'Alice',
      now: fx.clock.now(),
    });
    identity.ensureMemberProfile({
      groupId: fx.groupId,
      userId,
      nickname: null,
      now: fx.clock.now(),
    });
    fx.handle.db.update(messages).set({ userId }).where(eq(messages.id, messageId)).run();

    const builder = new MessageViewBuilder(fx.handle, {
      visualMatch: () => visualMatchConfig(fx.settings.get().media),
    });
    const message = new MessageRepository(fx.handle).getById(messageId);
    if (!message) throw new Error('message missing');
    const view = { groupId: fx.groupId, accountId: fx.accountId };
    const xml = serializeChatMessages(builder.build({ view, selfDisplayName: '艾可' }, [message]), {
      timeZone: 'Asia/Tokyo',
      maxOcrChars: DEFAULT_SETTINGS.media.maxOcrChars,
      rootTag: 'chat',
      selfDisplayName: '艾可',
      includeAttachmentIds: true,
    });
    expect(xml).toContain(`[表情 #${md5(repost).slice(0, 8)}：艾可开心地挥手]`);
  });
});
