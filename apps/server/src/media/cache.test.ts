import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RenditionRelation } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newId } from '../db/ids.js';
import { alerts, mediaItems, mediaLinks, stickerPacks, stickers } from '../db/schema.js';
import { fakeVideoBytes } from '../test-harness/fake-video-tool.js';
import {
  bytesResponse,
  createIngestFixture,
  type IngestFixture,
} from '../test-harness/ingest-fixture.js';
import { noiseImage } from '../test-harness/media-fixtures.js';
import { MediaItemRepository } from './repository.js';
import type { StoredMedia } from './types.js';

const MIB = 1_048_576;
const MIN_CAP = 100 * MIB;
const MAX_CAP = 1_099_511_627_776;

let tmpDir: string;
let fx: IngestFixture;
let seed = 0;
/** Awaited by each download after its store commit (which pins the content), before its row. */
let beforePrepare: () => Promise<void>;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-cache-'));
  beforePrepare = async () => {};
  fx = createIngestFixture({
    mediaDir: tmpDir,
    wrapPipeline: (pipeline) => ({
      async prepare(stored) {
        await beforePrepare();
        return pipeline.prepare(stored);
      },
      afterStored: (input) => pipeline.afterStored(input),
    }),
  });
  // Seeding stays under any cap; each test lowers it to start sweeping.
  setCap(MAX_CAP);
});

afterEach(async () => {
  await fx.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function setCap(cacheMaxBytes: number): void {
  fx.settings.override({
    ...fx.settings.get(),
    media: { ...fx.settings.get().media, cacheMaxBytes },
  });
}

async function settle(): Promise<void> {
  await fx.cache.idle();
  await fx.files.idle();
}

/**
 * A received picture whose row claims `mib` MiB: the sweep counts the rows' sizes, so small
 * files stand in for large ones.
 */
async function source(mib: number, seenAt: number): Promise<StoredMedia> {
  seed += 1;
  const pinned = await fx.store.putBuffer(await noiseImage(seed), { kindHint: 'image' });
  new MediaItemRepository(fx.handle).upsertMediaItem({ ...pinned.stored, now: seenAt });
  pinned.release();
  setSize(pinned.stored.contentId, mib);
  return pinned.stored;
}

async function rendition(from: string, relation: RenditionRelation, mib: number): Promise<string> {
  seed += 1;
  const bytes =
    relation === 'video_cache' || relation === 'anim_video'
      ? fakeVideoBytes({ durationMs: 1000, width: 2, height: 2, codec: 'h264', tag: `${seed}` })
      : await noiseImage(seed);
  const kind = relation === 'video_cache' || relation === 'anim_video' ? 'video' : 'image';
  const file = await fx.files.storeRendition(from, relation, bytes, kind);
  setSize(file.contentId, mib);
  return file.contentId;
}

function link(from: string, relation: RenditionRelation, to: string): void {
  new MediaItemRepository(fx.handle).upsertLink(from, relation, to, fx.clock.now());
}

function setSize(contentId: string, mib: number): void {
  fx.handle.db
    .update(mediaItems)
    .set({ byteSize: mib * MIB })
    .where(eq(mediaItems.contentId, contentId))
    .run();
}

function sticker(contentId: string): void {
  const packId = newId('spk');
  const now = fx.clock.now();
  fx.handle.db
    .insert(stickerPacks)
    .values({ id: packId, name: `pack ${packId}`, createdAt: now, updatedAt: now })
    .run();
  fx.handle.db
    .insert(stickers)
    .values({
      id: newId('stk'),
      packId,
      contentId,
      shortCode: 'x',
      description: '表情',
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

const item = (contentId: string) => new MediaItemRepository(fx.handle).get(contentId);

function hasFile(contentId: string): boolean {
  const row = item(contentId);
  if (row?.filePath == null) return false;
  return fs.existsSync(fx.store.resolvePath(row.filePath));
}

/** The row has no file and the object is gone from disk. */
function evicted(stored: { contentId: string; relativePath: string }): boolean {
  return (
    item(stored.contentId)?.filePath === null &&
    item(stored.contentId)?.evictedAt === fx.clock.now() &&
    !fs.existsSync(fx.store.resolvePath(stored.relativePath))
  );
}

function storedOfRendition(contentId: string): { contentId: string; relativePath: string } {
  const row = item(contentId);
  if (!row?.filePath) throw new Error(`no file for ${contentId}`);
  return { contentId, relativePath: row.filePath };
}

const totalMib = () => new MediaItemRepository(fx.handle).totalFileBytes() / MIB;

function overCapAlerts() {
  return fx.handle.db.select().from(alerts).where(eq(alerts.code, 'MEDIA_CACHE_OVER_CAP')).all();
}

/** A point a step waits at: `reached` resolves once the step arrives, `open` lets it go on. */
function gate(): { pass: () => Promise<void>; reached: Promise<void>; open: () => void } {
  let arrive: () => void = () => {};
  let open: () => void = () => {};
  const reached = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    async pass() {
      arrive();
      await opened;
    },
    reached,
    open,
  };
}

/** Runs `then` each time the cache's eviction of `contentId` has finished. */
function afterEvicting(contentId: string, then: () => void): void {
  const evict = fx.files.evict.bind(fx.files);
  vi.spyOn(fx.files, 'evict').mockImplementation(async (id, may) => {
    const result = await evict(id, may);
    if (id === contentId) then();
    return result;
  });
}

describe('MediaCache sweep', () => {
  it('evicts whole families, least recently seen first, and keeps every row', async () => {
    const a = await source(40, 1000);
    const sheet = storedOfRendition(await rendition(a.contentId, 'frame_sheet', 10));
    const b = await source(40, 2000);
    const c = await source(40, 3000);
    const messageId = fx.addMessage([
      { kind: 'image', status: 'ok', contentId: a.contentId, downloadUrl: null },
    ]);
    const rowsBefore = fx.handle.db.select().from(mediaItems).all().length;
    expect(totalMib()).toBe(130);

    // Lowering the cap starts a sweep.
    setCap(MIN_CAP);
    await settle();

    expect(evicted(a)).toBe(true);
    expect(evicted(sheet)).toBe(true);
    expect(hasFile(b.contentId)).toBe(true);
    expect(hasFile(c.contentId)).toBe(true);
    expect(totalMib()).toBe(80);
    expect(fx.handle.db.select().from(mediaItems).all()).toHaveLength(rowsBefore);
    expect(fx.mediaRows(messageId)[0]).toMatchObject({ status: 'ok', contentId: a.contentId });
    expect(
      fx.handle.db.select().from(mediaLinks).where(eq(mediaLinks.fromContentId, a.contentId)).all(),
    ).toMatchObject([{ relation: 'frame_sheet', toContentId: sheet.contentId }]);
    expect(overCapAlerts()).toHaveLength(0);
  });

  it('skips sticker families and pinned families, then evicts the next one', async () => {
    const pinned = await source(30, 1000);
    const stickerPicture = await source(30, 1001);
    const variant = await rendition(stickerPicture.contentId, 'send_variant', 5);
    sticker(stickerPicture.contentId);
    const renditionPinned = await source(20, 1002);
    const sheet = await rendition(renditionPinned.contentId, 'frame_sheet', 5);
    const next = await source(30, 1003);
    const newest = await source(10, 1004);
    expect(totalMib()).toBe(130);

    const releaseSource = fx.files.pin(pinned.contentId);
    const releaseSheet = fx.store.pin(sheet);
    setCap(MIN_CAP);
    await settle();

    expect(evicted(next)).toBe(true);
    for (const id of [
      pinned.contentId,
      stickerPicture.contentId,
      variant,
      renditionPinned.contentId,
      sheet,
      newest.contentId,
    ]) {
      expect(hasFile(id)).toBe(true);
    }
    expect(totalMib()).toBe(100);

    // Once the pins go, the oldest family is the first to leave.
    releaseSource();
    releaseSheet();
    setSize(newest.contentId, 40);
    fx.cache.requestSweep();
    await settle();
    expect(evicted(pinned)).toBe(true);
    expect(totalMib()).toBe(100);
    expect(hasFile(renditionPinned.contentId)).toBe(true);
    expect(overCapAlerts()).toHaveLength(0);
  });

  it('leaves a rendition another content or a message uses, and one received as a source', async () => {
    const a = await source(60, 1000);
    const shared = await rendition(a.contentId, 'frame_sheet', 5);
    const reposted = await rendition(a.contentId, 'send_variant', 5);
    const attached = await rendition(a.contentId, 'anim_video', 5);
    const b = await source(40, 5000);
    link(b.contentId, 'frame_sheet', shared);
    // The variant was sent by her and reposted by a member, so it is a source now.
    new MediaItemRepository(fx.handle).upsertMediaItem({
      ...storedOf(reposted),
      now: 6000,
    });
    fx.addMessage([{ kind: 'video', status: 'ok', contentId: attached, downloadUrl: null }]);

    setCap(MIN_CAP);
    await settle();

    expect(evicted(a)).toBe(true);
    expect(hasFile(shared)).toBe(true);
    expect(hasFile(reposted)).toBe(true);
    expect(hasFile(attached)).toBe(true);
    expect(hasFile(b.contentId)).toBe(true);
  });

  it('evicts a rendition two families share with the later of them, unless a sticker shares it', async () => {
    const stickerPicture = await source(5, 500);
    const held = await rendition(stickerPicture.contentId, 'send_variant', 5);
    sticker(stickerPicture.contentId);
    const a = await source(60, 1000);
    const shared = storedOfRendition(await rendition(a.contentId, 'frame_sheet', 30));
    const b = await source(40, 2000);
    link(b.contentId, 'frame_sheet', shared.contentId);
    link(b.contentId, 'anim_video', held);
    const c = await source(30, 3000);
    expect(totalMib()).toBe(170);

    setCap(MIN_CAP);
    await settle();

    expect(evicted(a)).toBe(true);
    expect(evicted(b)).toBe(true);
    expect(evicted(shared)).toBe(true);
    expect(hasFile(held)).toBe(true);
    expect(hasFile(stickerPicture.contentId)).toBe(true);
    expect(hasFile(c.contentId)).toBe(true);
    expect(totalMib()).toBe(40);
    // The first family has nothing left to evict; the second keeps only the sticker's file.
    expect(
      new MediaItemRepository(fx.handle).listEvictionCandidates().map((x) => x.contentId),
    ).toEqual([b.contentId, c.contentId]);
  });

  it('never takes a rendition row as a candidate of its own', async () => {
    const a = await source(10, 5000);
    const sheet = storedOfRendition(await rendition(a.contentId, 'frame_sheet', 10));
    // A rendition no link names any more, seen before every source.
    const orphan = await rendition(a.contentId, 'send_variant', 90);
    fx.handle.db.delete(mediaLinks).where(eq(mediaLinks.toContentId, orphan)).run();
    fx.handle.db.update(mediaItems).set({ lastSeenAt: 0 }).run();

    expect(new MediaItemRepository(fx.handle).listEvictionCandidates()).toEqual([
      { contentId: a.contentId, lastSeenAt: 0 },
    ]);
    setCap(MIN_CAP);
    await settle();
    expect(hasFile(orphan)).toBe(true);
    expect(evicted(a)).toBe(true);
    expect(evicted(sheet)).toBe(true);
  });

  for (const when of ['before its family', 'between its rendition and its source'] as const) {
    it(`keeps a family seen again during the sweep (${when}) and evicts the next one`, async () => {
      const a = await source(40, 1000);
      const m = await source(30, 2000);
      const sheet = storedOfRendition(await rendition(m.contentId, 'frame_sheet', 10));
      const b = await source(40, 3000);
      const c = await source(40, 4000);
      expect(totalMib()).toBe(160);
      // Attached to a turn while the sweep works through the families listed before it.
      afterEvicting(when === 'before its family' ? a.contentId : sheet.contentId, () =>
        fx.files.touch(m.contentId),
      );

      setCap(MIN_CAP);
      await settle();

      expect(evicted(a)).toBe(true);
      expect(hasFile(m.contentId)).toBe(true);
      expect(item(m.contentId)?.lastSeenAt).toBe(fx.clock.now());
      expect(evicted(b)).toBe(true);
      expect(hasFile(c.contentId)).toBe(true);
      if (when === 'before its family') {
        expect(hasFile(sheet.contentId)).toBe(true);
        expect(totalMib()).toBe(80);
      } else {
        expect(evicted(sheet)).toBe(true);
        expect(totalMib()).toBe(70);
      }
      expect(overCapAlerts()).toHaveLength(0);
    });
  }

  it('lists the candidates again, instead of alerting, when a family seen again must go', async () => {
    const a = await source(20, 1000);
    const m = await source(30, 2000);
    const stickerPicture = await source(80, 3000);
    sticker(stickerPicture.contentId);
    afterEvicting(a.contentId, () => fx.files.touch(m.contentId));

    setCap(MIN_CAP);
    await settle();

    expect(evicted(a)).toBe(true);
    expect(evicted(m)).toBe(true);
    expect(hasFile(stickerPicture.contentId)).toBe(true);
    expect(totalMib()).toBe(80);
    expect(overCapAlerts()).toHaveLength(0);
  });

  it('raises MEDIA_CACHE_OVER_CAP once until a sweep ends under the cap', async () => {
    const a = await source(60, 1000);
    const b = await source(60, 2000);
    sticker(a.contentId);
    sticker(b.contentId);

    setCap(MIN_CAP);
    await settle();
    expect(overCapAlerts()).toMatchObject([
      {
        severity: 'warn',
        source: 'media:cache',
        title: '媒体缓存超过上限，剩下的文件暂时不能清理',
      },
    ]);
    expect(JSON.parse(overCapAlerts()[0]?.detailJson ?? '')).toEqual({
      totalBytes: 120 * MIB,
      maxBytes: MIN_CAP,
      pinnedBytes: 120 * MIB,
    });

    fx.cache.requestSweep();
    await settle();
    expect(overCapAlerts()).toHaveLength(1);

    setCap(200 * MIB);
    await settle();
    setCap(MIN_CAP);
    await settle();
    expect(overCapAlerts()).toHaveLength(2);
    expect(hasFile(a.contentId) && hasFile(b.contentId)).toBe(true);
  });

  it('starts no sweep once stopped', async () => {
    const a = await source(60, 1000);
    const b = await source(60, 2000);
    await fx.cache.stop();
    setCap(MIN_CAP);
    fx.cache.requestSweep();
    await settle();
    expect(hasFile(a.contentId) && hasFile(b.contentId)).toBe(true);
    expect(overCapAlerts()).toHaveLength(0);
  });
});

describe('re-arrival', () => {
  async function receive(bytes: Buffer): Promise<string> {
    fx.respond.next = async () => bytesResponse(bytes);
    const messageId = fx.addMessage([{}]);
    fx.service.enqueueMessage(messageId);
    await fx.service.waitForMessages([messageId], 60_000);
    await settle();
    return messageId;
  }

  it('restores the file and the row when evicted bytes arrive again', async () => {
    const bytes = await noiseImage(900);
    const first = await receive(bytes);
    const id = fx.mediaRows(first)[0]?.contentId ?? '';
    const realSize = item(id)?.byteSize;
    const other = await source(60, fx.clock.now() + 1);
    setSize(id, 60);
    setCap(MIN_CAP);
    await settle();
    expect(item(id)).toMatchObject({ filePath: null, evictedAt: fx.clock.now() });
    expect(hasFile(other.contentId)).toBe(true);

    await fx.clock.advanceBy(1000);
    const again = await receive(bytes);
    expect(fx.mediaRows(again)[0]).toMatchObject({ status: 'ok', contentId: id });
    expect(item(id)).toMatchObject({
      evictedAt: null,
      byteSize: realSize,
      lastSeenAt: fx.clock.now(),
    });
    expect(hasFile(id)).toBe(true);
  });

  /** A received picture that the next sweep evicts first, beside a newer 60 MiB one. */
  async function oldestOfTwo(bytes: Buffer): Promise<{ id: string; other: StoredMedia }> {
    const first = await receive(bytes);
    const id = fx.mediaRows(first)[0]?.contentId ?? '';
    const other = await source(60, fx.clock.now() + 1);
    setSize(id, 60);
    await fx.clock.advanceBy(1000);
    return { id, other };
  }

  it('recreates the file when the sweep evicts it before a re-arrival started in the same tick stores it', async () => {
    const bytes = await noiseImage(901);
    const { id, other } = await oldestOfTwo(bytes);
    const stored = storedOf(id);
    const { size: realSize } = await fs.promises.stat(fx.store.resolvePath(stored.relativePath));
    const download = gate();
    fx.respond.next = async () => {
      await download.pass();
      return bytesResponse(bytes);
    };
    const again = fx.addMessage([{}]);
    setCap(MIN_CAP);
    fx.service.enqueueMessage(again);
    await download.reached;
    await fx.cache.idle();
    expect(evicted(stored)).toBe(true);
    expect(hasFile(other.contentId)).toBe(true);

    download.open();
    await fx.service.waitForMessages([again], 60_000);
    await settle();
    expect(fx.mediaRows(again)[0]).toMatchObject({ status: 'ok', contentId: id });
    expect(item(id)).toMatchObject({
      filePath: stored.relativePath,
      evictedAt: null,
      byteSize: realSize,
      lastSeenAt: fx.clock.now(),
    });
    expect(hasFile(id)).toBe(true);
    expect(hasFile(other.contentId)).toBe(true);
    expect(totalMib()).toBeLessThanOrEqual(100);
  });

  it('keeps the file a re-arrival has pinned, evicts the next family, and the commit names the file', async () => {
    const bytes = await noiseImage(902);
    const { id, other } = await oldestOfTwo(bytes);
    const stored = storedOf(id);
    const prepare = gate();
    beforePrepare = () => prepare.pass();
    fx.respond.next = async () => bytesResponse(bytes);
    const again = fx.addMessage([{}]);
    fx.service.enqueueMessage(again);
    // The download has stored the bytes under its pin; its row is not committed yet.
    await prepare.reached;
    expect(fx.store.isPinned(id)).toBe(true);
    setCap(MIN_CAP);
    await fx.cache.idle();
    expect(item(id)).toMatchObject({ filePath: stored.relativePath, evictedAt: null });
    expect(hasFile(id)).toBe(true);
    expect(evicted(other)).toBe(true);

    prepare.open();
    await fx.service.waitForMessages([again], 60_000);
    await settle();
    expect(fx.mediaRows(again)[0]).toMatchObject({ status: 'ok', contentId: id });
    expect(item(id)).toMatchObject({
      filePath: stored.relativePath,
      evictedAt: null,
      lastSeenAt: fx.clock.now(),
    });
    expect(hasFile(id)).toBe(true);
    expect(totalMib()).toBe(60);
  });
});

describe('sweepOrphans', () => {
  it('deletes known content no row names as its file, and keeps the pinned', async () => {
    const named = await source(1, 1000);
    const evictedRow = await source(1, 1000);
    fx.handle.db
      .update(mediaItems)
      .set({ filePath: null, evictedAt: 1000 })
      .where(eq(mediaItems.contentId, evictedRow.contentId))
      .run();
    // An animated WebP whose GIF was committed, but which was not deleted itself.
    const converted = await fx.store.putBuffer(await noiseImage(950), { kindHint: 'image' });
    converted.release();
    const busy = await fx.store.putBuffer(await noiseImage(951), { kindHint: 'image' });
    for (const from of [converted, busy]) {
      fx.handle.db
        .insert(mediaLinks)
        .values({
          fromContentId: from.stored.contentId,
          relation: 'gif_of_webp',
          toContentId: named.contentId,
          createdAt: 1000,
        })
        .run();
    }

    expect(await fx.cache.sweepOrphans()).toBe(2);
    const onDisk = (s: StoredMedia) => fs.existsSync(fx.store.resolvePath(s.relativePath));
    expect(onDisk(named)).toBe(true);
    expect(onDisk(evictedRow)).toBe(false);
    expect(onDisk(converted.stored)).toBe(false);
    expect(onDisk(busy.stored)).toBe(true);
    busy.release();
  });

  it('keeps the files of content the database does not know', async () => {
    const item = await source(1, 1000);
    fx.handle.db.delete(mediaItems).where(eq(mediaItems.contentId, item.contentId)).run();
    expect(await fx.cache.sweepOrphans()).toBe(0);
    expect(fs.existsSync(fx.store.resolvePath(item.relativePath))).toBe(true);
  });
});

describe('usage', () => {
  it('reports the total, the cap, and the bytes held by stickers and pins', async () => {
    const stickerPicture = await source(10, 1000);
    await rendition(stickerPicture.contentId, 'send_variant', 2);
    sticker(stickerPicture.contentId);
    const pinned = await source(20, 1000);
    const sheet = await rendition(pinned.contentId, 'frame_sheet', 3);
    await source(40, 1000);
    setCap(MIN_CAP);
    await settle();

    expect(fx.cache.usage()).toEqual({
      totalBytes: 75 * MIB,
      pinnedBytes: 12 * MIB,
      maxBytes: MIN_CAP,
    });
    const release = fx.store.pin(sheet);
    expect(fx.cache.usage().pinnedBytes).toBe(35 * MIB);
    release();
  });

  it('runs as many queries for many families as for a few', async () => {
    const addFamilies = async (count: number) => {
      for (let i = 0; i < count; i += 1) {
        const picture = await source(1, 1000 + seed);
        await rendition(picture.contentId, 'frame_sheet', 1);
      }
    };
    const queriesOfUsage = () => {
      const prepare = vi.spyOn(fx.handle.sqlite, 'prepare');
      try {
        fx.cache.usage();
        return prepare.mock.calls.length;
      } finally {
        prepare.mockRestore();
      }
    };
    const pinned = await source(1, 1);
    const sheet = await rendition(pinned.contentId, 'frame_sheet', 2);
    const release = fx.files.pin(pinned.contentId);
    await addFamilies(3);
    const few = queriesOfUsage();
    await addFamilies(12);
    expect(queriesOfUsage()).toBe(few);
    // The pin still holds the family through its source.
    expect(fx.cache.usage().pinnedBytes).toBe(3 * MIB);
    expect(fx.files.isPinned(sheet)).toBe(true);
    release();
  });
});

function storedOf(contentId: string): StoredMedia {
  const row = item(contentId);
  if (!row?.filePath) throw new Error(`no file for ${contentId}`);
  return {
    contentId,
    hashType: row.hashType as 'md5' | 'sha256',
    mediaKind: row.mediaKind as StoredMedia['mediaKind'],
    mimeType: row.mimeType,
    relativePath: row.filePath,
    byteSize: row.byteSize,
  };
}
