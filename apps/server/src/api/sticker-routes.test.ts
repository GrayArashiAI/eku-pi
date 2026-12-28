import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { StickerUploadResponse } from '@eku-pi/shared';
import { and, eq } from 'drizzle-orm';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { mediaItems, mediaLinks, stickers } from '../db/schema.js';
import { writePreparedMedia } from '../media/commit.js';
import { MediaItemRepository } from '../media/repository.js';
import type { RuntimeSettings } from '../settings/runtime-settings.js';
import { loggedIn, pngBytes } from '../test-harness/api-fixture.js';
import { fakeVideoBytes } from '../test-harness/fake-video-tool.js';
import {
  type AnimationSpec,
  animatedGif,
  animatedWebp,
  noiseFrames,
  noiseImage,
  oneFrameAnimatedWebp,
  solidPng,
} from '../test-harness/media-fixtures.js';

describe('stickers and media', () => {
  it('stores an uploaded sticker in the content store and serves it safely', async () => {
    const h = await loggedIn();
    const pack = await h.json<{ id: string }>('/api/sticker-packs', 'POST', {
      name: '常用表情',
      description: '测试用',
    });
    const png = await pngBytes();
    const upload = await h.json<{ id: string; contentId: string }>(
      `/api/sticker-packs/${pack.body.id}/stickers`,
      'POST',
      { shortCode: 'happy-01', description: '开心', uploadId: await h.uploadFile('sticker', png) },
    );
    expect(upload.status).toBe(201);
    const { contentId } = upload.body;
    const onDisk = path.join(
      h.config.mediaDir,
      'objects',
      contentId.slice(0, 2),
      `${contentId}.png`,
    );
    expect(fs.readFileSync(onDisk).equals(png)).toBe(true);

    const file = await h.request(`/api/media/${contentId}/file`);
    expect(file.status).toBe(200);
    expect(file.headers.get('content-type')).toBe('image/png');
    expect(file.headers.get('x-content-type-options')).toBe('nosniff');

    const again = await h.json<{ error: string }>(
      `/api/sticker-packs/${pack.body.id}/stickers`,
      'POST',
      { shortCode: 'happy-02', description: '同一张图', contentId },
    );
    expect(again.status).toBe(409);
    expect(again.body.error).toContain('happy-01');
    const other = await h.json<{ id: string }>('/api/sticker-packs', 'POST', {
      name: '另一包',
      description: '测试用',
    });
    const reuse = await h.request(`/api/sticker-packs/${other.body.id}/stickers`, 'POST', {
      shortCode: 'happy-02',
      description: '同一张图',
      contentId,
    });
    expect(reuse.status).toBe(201);

    const notImage = await h.request(`/api/sticker-packs/${pack.body.id}/stickers`, 'POST', {
      shortCode: 'text',
      description: '不是图',
      uploadId: await h.uploadFile('sticker', Buffer.from('plain text, not a picture')),
    });
    expect(notImage.status).toBe(400);
    const both = await h.request(`/api/sticker-packs/${pack.body.id}/stickers`, 'POST', {
      shortCode: 'both',
      description: '两个都给',
      contentId,
      uploadId: await h.uploadFile('sticker', png),
    });
    expect(both.status).toBe(400);
    const noPack = await h.request('/api/sticker-packs/spk_missing/stickers', 'POST', {
      shortCode: 'x',
      description: 'x',
      contentId,
    });
    expect(noPack.status).toBe(404);
  });

  it('serves the 360p copy of a video whose original was dropped', async () => {
    const h = await loggedIn();
    const put = async (bytes: Buffer) => {
      const { stored, release } = await h.services.mediaStore.putBuffer(bytes, {
        kindHint: 'video',
      });
      release();
      return stored;
    };
    const original = await put(
      fakeVideoBytes({ durationMs: 8000, width: 1280, height: 720, codec: 'vp9' }),
    );
    new MediaItemRepository(h.handle).upsertMediaItem({ ...original, now: h.clock.now() });
    const cacheBytes = fakeVideoBytes({ durationMs: 8000, width: 640, height: 360, codec: 'h264' });
    await h.services.mediaFiles.storeRendition(
      original.contentId,
      'video_cache',
      cacheBytes,
      'video',
    );
    await h.services.mediaFiles.dropFile(original.contentId);

    const file = await h.request(`/api/media/${original.contentId}/file`);
    expect(file.status).toBe(200);
    expect(file.headers.get('content-type')).toBe('video/mp4');
    expect(Buffer.from(await file.arrayBuffer()).equals(cacheBytes)).toBe(true);

    const missing = await h.request('/api/media/0000000000000000000000000000000000000000/file');
    expect(missing.status).toBe(404);
  });

  it('stores an uploaded animated WebP sticker as a GIF', async () => {
    const h = await loggedIn();
    const pack = await h.json<{ id: string }>('/api/sticker-packs', 'POST', {
      name: '动图',
      description: '测试用',
    });
    const upload = (shortCode: string, body: { uploadId: string } | { contentId: string }) =>
      h.json<StickerUploadResponse & { error: string }>(
        `/api/sticker-packs/${pack.body.id}/stickers`,
        'POST',
        { shortCode, description: '挥手', ...body },
      );
    const items = (contentId: string) =>
      h.handle.db.select().from(mediaItems).where(eq(mediaItems.contentId, contentId)).get();
    const link = (from: string, relation: string) =>
      h.handle.db
        .select()
        .from(mediaLinks)
        .where(and(eq(mediaLinks.fromContentId, from), eq(mediaLinks.relation, relation)))
        .get();

    const webp = await animatedWebp(noiseFrames(4));
    const uploaded = await upload('wave', { uploadId: await h.uploadFile('sticker', webp) });
    expect(uploaded.status).toBe(201);
    const webpId = crypto.createHash('md5').update(webp).digest('hex');
    const gifId = uploaded.body.contentId;
    expect(gifId).not.toBe(webpId);
    expect(uploaded.body).toMatchObject({
      convertedFromWebp: true,
      send: { ok: true, bytes: items(gifId)?.byteSize, compressed: false },
    });
    expect(items(gifId)).toMatchObject({
      mimeType: 'image/gif',
      mediaKind: 'gif',
      origin: 'source',
      frameCount: 4,
    });
    expect(items(gifId)?.analyzedAt).not.toBeNull();
    // Foreign keys are on, so the link could only be written after the GIF's row.
    expect(link(webpId, 'gif_of_webp')?.toContentId).toBe(gifId);
    expect(items(webpId)).toBeUndefined();
    const objects = fs.readdirSync(path.join(h.config.mediaDir, 'objects'), { recursive: true });
    expect(objects.some((f) => String(f).endsWith('.webp'))).toBe(false);
    // The renditions exist before the response, so the sticker is matched and shown at once.
    expect(link(gifId, 'anim_video')).toBeDefined();
    expect(link(gifId, 'frame_sheet')).toBeDefined();

    const still = await upload('still', {
      uploadId: await h.uploadFile('sticker', await noiseImage(3, { width: 40, height: 30 })),
    });
    expect(still.status).toBe(201);
    expect(still.body.convertedFromWebp).toBe(false);
  });

  it('converts an animated WebP of one frame, to a still GIF', async () => {
    const h = await loggedIn();
    const pack = await h.json<{ id: string }>('/api/sticker-packs', 'POST', {
      name: '甲',
      description: '测试用',
    });
    // QQ refuses the container from a bot whatever its frame count, so it is stored as a GIF.
    const uploaded = await h.json<StickerUploadResponse>(
      `/api/sticker-packs/${pack.body.id}/stickers`,
      'POST',
      {
        shortCode: 'one',
        description: '一帧',
        uploadId: await h.uploadFile('sticker', await oneFrameAnimatedWebp({ seed: 31 })),
      },
    );
    expect(uploaded.status).toBe(201);
    expect(uploaded.body).toMatchObject({ convertedFromWebp: true, send: { ok: true } });
    expect(h.services.mediaFiles.item(uploaded.body.contentId)).toMatchObject({
      mimeType: 'image/gif',
      mediaKind: 'image',
      frameCount: 1,
    });
  });

  it('refuses an animated WebP from the chat, which is kept only when it was not converted', async () => {
    const h = await loggedIn();
    const { media } = h.services.settings.get();
    h.services.settings.override({
      ...h.services.settings.get(),
      media: { ...media, decodeBudgetBytes: 16_777_216, stillMaxMegapixels: 1 },
    });
    const pack = await h.json<{ id: string }>('/api/sticker-packs', 'POST', {
      name: '动图',
      description: '测试用',
    });
    /** Stored and analysed as a download is, then chosen as a sticker. */
    const choose = async (shortCode: string, spec: AnimationSpec) => {
      const pinned = await h.services.mediaStore.putBuffer(await animatedWebp(spec), {
        kindHint: 'image',
      });
      const prepared = await h.services.mediaAnalyzer.prepare(pinned.stored);
      writePreparedMedia(h.handle, prepared, h.clock.now());
      prepared.release();
      pinned.release();
      const { contentId } = prepared.stored;
      expect(h.services.mediaFiles.item(contentId)?.mimeType).toBe('image/webp');
      return h.json<{ error: string }>(`/api/sticker-packs/${pack.body.id}/stickers`, 'POST', {
        shortCode,
        description: '挥手',
        contentId,
      });
    };

    // 900×900×4 bytes × 6 frames = 19.4 MB, over the 16 MiB budget.
    const frames: AnimationSpec['frames'] = [{ seed: 1 }, { seed: 2 }, { seed: 3 }];
    const many = [...frames, ...frames];
    const size = { width: 900, height: 900 };
    const delays = many.map(() => 100);
    expect(await choose('budget', { frames: many, delays, ...size })).toMatchObject({
      status: 400,
      body: { error: '动图太大，解码会超过内存上限' },
    });
    // Its first frame alone is over the pixel limit.
    expect(
      await choose('pixels', { frames, delays: [100, 100, 100], width: 1100, height: 1000 }),
    ).toMatchObject({ status: 400, body: { error: '图片太大，超过像素上限' } });
  });

  it('refuses pictures it cannot decode within the limits', async () => {
    const h = await loggedIn();
    const media = h.services.settings.get().media;
    h.services.settings.override({
      ...h.services.settings.get(),
      media: { ...media, decodeBudgetBytes: 16_777_216, stillMaxMegapixels: 10 },
    });
    const pack = await h.json<{ id: string }>('/api/sticker-packs', 'POST', {
      name: '大图',
      description: '测试用',
    });
    const upload = async (shortCode: string, bytes: Buffer) =>
      h.json<{ error: string }>(`/api/sticker-packs/${pack.body.id}/stickers`, 'POST', {
        shortCode,
        description: '太大',
        uploadId: await h.uploadFile('sticker', bytes),
      });

    // 4 frames of 1100×1000 decode to 17.6 MB, over the 16 MiB budget.
    const big = await animatedWebp({
      frames: [
        [255, 0, 0],
        [0, 255, 0],
        [0, 0, 255],
        [255, 255, 0],
      ],
      delays: [100, 100, 100, 100],
      width: 1100,
      height: 1000,
    });
    const overBudget = await upload('budget', big);
    expect(overBudget).toMatchObject({
      status: 400,
      body: { error: '动图太大，解码会超过内存上限' },
    });
    const huge = await solidPng(3200, 3200, [10, 20, 30]);
    expect(await upload('pixels', huge)).toMatchObject({
      status: 400,
      body: { error: '图片太大，超过像素上限' },
    });
    const header = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(56, 1),
    ]);
    expect(await upload('broken', header)).toMatchObject({
      status: 400,
      body: { error: '表情只支持 PNG、JPEG、GIF 或 WebP 图片' },
    });
    expect(h.handle.db.select().from(stickers).all()).toEqual([]);
  });

  it('compresses an oversize GIF sticker for sending and lists what a send uploads', async () => {
    const h = await loggedIn();
    const media = h.services.settings.get().media;
    h.services.settings.override({
      ...h.services.settings.get(),
      media: { ...media, inlineUploadMaxBytes: 100_000 },
    });
    const pack = await h.json<{ id: string }>('/api/sticker-packs', 'POST', {
      name: '大动图',
      description: '测试用',
    });
    const upload = async (shortCode: string, bytes: Buffer) =>
      h.json<StickerUploadResponse>(`/api/sticker-packs/${pack.body.id}/stickers`, 'POST', {
        shortCode,
        description: '大',
        uploadId: await h.uploadFile('sticker', bytes),
      });

    const gif = await animatedGif({ ...noiseFrames(4), width: 480, height: 480 });
    expect(gif.byteLength).toBeGreaterThan(100_000);
    const animated = await upload('big-gif', gif);
    expect(animated.status).toBe(201);
    expect(animated.body.send).toMatchObject({ ok: true, compressed: true });
    const sentBytes = animated.body.send.ok ? animated.body.send.bytes : 0;
    expect(sentBytes).toBeLessThanOrEqual(100_000);

    const still = await noiseImage(9, { width: 900, height: 700 });
    expect(still.byteLength).toBeGreaterThan(100_000);
    const stillUpload = await upload('big-png', still);
    expect(stillUpload.status).toBe(201);
    expect(stillUpload.body.send).toEqual({
      ok: false,
      reason: 'too_large',
      bytes: still.byteLength,
      animated: false,
    });
    // A still WebP is sent as it is, like a PNG.
    // Pixel noise, which no WebP encoding shrinks much.
    const grain = Buffer.alloc(300 * 200 * 3);
    let x = 1;
    for (let i = 0; i < grain.length; i++) {
      x = (Math.imul(x, 1103515245) + 12345) >>> 0;
      grain[i] = x >>> 24;
    }
    const stillWebp = await sharp(grain, { raw: { width: 300, height: 200, channels: 3 } })
      .webp({ lossless: true })
      .toBuffer();
    expect(stillWebp.byteLength).toBeGreaterThan(100_000);
    const webpUpload = await upload('big-webp', stillWebp);
    expect(webpUpload.body.send).toEqual({
      ok: false,
      reason: 'too_large',
      bytes: stillWebp.byteLength,
      animated: false,
    });

    const list = await h.json<{
      stickerPacks: Array<{
        stickers: Array<{
          shortCode: string;
          byteSize: number;
          sendBytes: number | null;
          sendable: boolean | null;
        }>;
      }>;
    }>('/api/sticker-packs');
    const byCode = new Map(list.body.stickerPacks[0]?.stickers.map((s) => [s.shortCode, s]));
    expect(byCode.get('big-gif')).toMatchObject({
      byteSize: gif.byteLength,
      sendBytes: sentBytes,
      sendable: true,
    });
    expect(byCode.get('big-png')).toMatchObject({
      byteSize: still.byteLength,
      sendBytes: null,
      sendable: false,
    });
  });

  it('lists an animated GIF over the limit that was never compressed as compressed by its next send', async () => {
    const h = await loggedIn();
    const pack = await h.json<{ id: string }>('/api/sticker-packs', 'POST', {
      name: '降上限',
      description: '测试用',
    });
    const upload = async (shortCode: string, bytes: Buffer) =>
      h.json<StickerUploadResponse>(`/api/sticker-packs/${pack.body.id}/stickers`, 'POST', {
        shortCode,
        description: '大',
        uploadId: await h.uploadFile('sticker', bytes),
      });
    const listed = async () => {
      const list = await h.json<{
        stickerPacks: Array<{
          stickers: Array<{
            shortCode: string;
            sendBytes: number | null;
            sendable: boolean | null;
          }>;
        }>;
      }>('/api/sticker-packs');
      return new Map(list.body.stickerPacks[0]?.stickers.map((s) => [s.shortCode, s]));
    };

    // Within the default limit every picture is sent as it is.
    const gif = await upload(
      'anim',
      await animatedGif({ ...noiseFrames(4), width: 480, height: 480 }),
    );
    const stillGif = await upload(
      'still-gif',
      await animatedGif({ frames: [{ seed: 5 }], delays: [100], width: 640, height: 640 }),
    );
    for (const res of [gif, stillGif]) {
      expect(res.status).toBe(201);
      expect(res.body.send).toMatchObject({ ok: true, compressed: false });
      expect(res.body.send.ok && res.body.send.bytes).toBeGreaterThan(100_000);
    }

    const media = h.services.settings.get().media;
    h.services.settings.override({
      ...h.services.settings.get(),
      media: { ...media, inlineUploadMaxBytes: 100_000 },
    });
    // Only an animation is compressed for sending, and this one has not been yet.
    let byCode = await listed();
    expect(byCode.get('anim')).toMatchObject({ sendBytes: null, sendable: null });
    expect(byCode.get('still-gif')).toMatchObject({ sendBytes: null, sendable: false });

    const sent = await h.services.sendPrep.prepare(gif.body.contentId);
    if (!sent.ok) throw new Error(`refused: ${sent.reason}`);
    sent.release();
    expect(sent.file.compressed).toBe(true);
    byCode = await listed();
    expect(byCode.get('anim')).toMatchObject({ sendBytes: sent.file.byteSize, sendable: true });
  });

  it('lists an animated GIF no rung fits as not sendable', async () => {
    const h = await loggedIn();
    const setMedia = (patch: Partial<RuntimeSettings['media']>) => {
      const current = h.services.settings.get();
      h.services.settings.override({ ...current, media: { ...current.media, ...patch } });
    };
    // The only rung keeps the full size, which is over the limit.
    setMedia({
      inlineUploadMaxBytes: 100_000,
      gifCompressMaxLongSide: 480,
      gifCompressMinLongSide: 480,
    });
    const pack = await h.json<{ id: string }>('/api/sticker-packs', 'POST', {
      name: '压不下',
      description: '测试用',
    });
    const gif = await animatedGif({ ...noiseFrames(4), width: 480, height: 480 });
    const res = await h.json<StickerUploadResponse>(
      `/api/sticker-packs/${pack.body.id}/stickers`,
      'POST',
      { shortCode: 'big', description: '大', uploadId: await h.uploadFile('sticker', gif) },
    );
    expect(res.status).toBe(201);
    expect(res.body.send).toEqual({
      ok: false,
      reason: 'too_large',
      bytes: gif.byteLength,
      animated: true,
    });
    const listed = async () => {
      const list = await h.json<{
        stickerPacks: Array<{
          stickers: Array<{ sendBytes: number | null; sendable: boolean | null }>;
        }>;
      }>('/api/sticker-packs');
      return list.body.stickerPacks[0]?.stickers[0];
    };
    expect(await listed()).toMatchObject({ sendBytes: null, sendable: false });
  });
});

describe('sticker pack and sticker editing', () => {
  it('updates pack metadata, edits sticker fields with invalidation, and exposes byteSize', async () => {
    const h = await loggedIn();
    const pack = await h.json<{ id: string }>('/api/sticker-packs', 'POST', {
      name: '默认包',
      description: '旧备注',
    });
    expect(pack.status).toBe(201);

    const img = await pngBytes();
    const stk = await h.json<{ id: string; contentId: string }>(
      `/api/sticker-packs/${pack.body.id}/stickers`,
      'POST',
      {
        shortCode: 'wave-01',
        description: '挥手',
        uploadId: await h.uploadFile('sticker', img),
      },
    );
    expect(stk.status).toBe(201);

    const patchPack = await h.request(`/api/sticker-packs/${pack.body.id}`, 'PATCH', {
      name: '常用包',
      description: '新备注',
    });
    expect(patchPack.status).toBe(200);

    const invalidate = vi.spyOn(h.services.sessionManager, 'invalidate');
    const patchSticker = await h.request(`/api/stickers/${stk.body.id}`, 'PATCH', {
      shortCode: 'wave-02',
      description: '开心挥手',
    });
    expect(patchSticker.status).toBe(200);
    expect(invalidate).toHaveBeenCalledWith({ kind: 'stickerPack', packId: pack.body.id });

    const list = await h.json<{
      stickerPacks: Array<{
        id: string;
        name: string;
        description: string;
        stickers: Array<{
          id: string;
          shortCode: string;
          description: string;
          byteSize: number;
          mimeType: string | null;
        }>;
      }>;
    }>('/api/sticker-packs', 'GET');
    expect(list.body.stickerPacks[0]).toMatchObject({
      id: pack.body.id,
      name: '常用包',
      description: '新备注',
    });
    expect(list.body.stickerPacks[0]?.stickers[0]).toMatchObject({
      id: stk.body.id,
      shortCode: 'wave-02',
      description: '开心挥手',
      byteSize: img.byteLength,
      mimeType: 'image/png',
      sendBytes: img.byteLength,
      sendable: true,
      sentCount: 0,
      lastSentAt: null,
    });
    // Saving a sticker with the code it has already is no clash.
    const same = await h.request(`/api/stickers/${stk.body.id}`, 'PATCH', { shortCode: 'wave-02' });
    expect(same.status).toBe(200);
  });

  it('requires a note for a pack', async () => {
    const h = await loggedIn();
    expect((await h.request('/api/sticker-packs', 'POST', { name: '包' })).status).toBe(400);
    const pack = await h.json<{ id: string }>('/api/sticker-packs', 'POST', {
      name: '包',
      description: '测试用',
    });
    expect(
      (await h.request(`/api/sticker-packs/${pack.body.id}`, 'PATCH', { description: '' })).status,
    ).toBe(400);
  });

  it('moves a sticker to another pack unless its picture or code is taken there', async () => {
    const h = await loggedIn();
    const pack = async (name: string) =>
      (await h.json<{ id: string }>('/api/sticker-packs', 'POST', { name, description: '测试用' }))
        .body.id;
    const upload = async (packId: string, shortCode: string, seed: number) =>
      (
        await h.json<{ id: string }>(`/api/sticker-packs/${packId}/stickers`, 'POST', {
          shortCode,
          description: `${shortCode} 的说明`,
          uploadId: await h.uploadFile('sticker', await pngBytes(seed)),
        })
      ).body.id;
    const move = (id: string, body: { packId: string; shortCode?: string }) =>
      h.json<{ ok?: true; error?: string }>(`/api/stickers/${id}`, 'PATCH', body);
    const packOf = (id: string) =>
      h.handle.db.select().from(stickers).where(eq(stickers.id, id)).get()?.packId;

    const a = await pack('甲');
    const b = await pack('乙');
    // One persona sends from both packs, where the sticker's own code is no clash.
    const persona = await h.request('/api/personas', 'POST', {
      name: '艾可',
      stickerPackIds: [a, b],
    });
    expect(persona.status).toBe(201);
    const wave = await upload(a, 'wave', 51);
    const invalidate = vi.spyOn(h.services.sessionManager, 'invalidate');
    expect((await move(wave, { packId: b })).status).toBe(200);
    expect(packOf(wave)).toBe(b);
    expect(h.handle.db.select().from(stickers).where(eq(stickers.id, wave)).get()).toMatchObject({
      shortCode: 'wave',
      description: 'wave 的说明',
    });
    expect(invalidate.mock.calls.map(([scope]) => scope)).toEqual([
      { kind: 'stickerPack', packId: a },
      { kind: 'stickerPack', packId: b },
    ]);

    const spare = await pack('丙');
    const sameCode = await upload(spare, 'wave', 52);
    const samePicture = await upload(spare, 'hello', 51);
    const code = await move(sameCode, { packId: b });
    expect(code.status).toBe(409);
    expect(code.body.error).toContain('已经有编号 wave');
    const picture = await move(samePicture, { packId: b });
    expect(picture.status).toBe(409);
    expect(picture.body.error).toContain('编号是 wave');
    expect((await move(sameCode, { packId: 'spk_missing' })).status).toBe(400);
    expect([packOf(sameCode), packOf(samePicture)]).toEqual([spare, spare]);
    // A new code given with the move is the one that has to be free.
    expect((await move(sameCode, { packId: b, shortCode: 'wave-2' })).status).toBe(200);
    expect(packOf(sameCode)).toBe(b);
  });

  it('keeps sticker codes unique across the packs one persona uses', async () => {
    const h = await loggedIn();
    const file = await pngBytes();
    const pack = async (name: string) =>
      (await h.json<{ id: string }>('/api/sticker-packs', 'POST', { name, description: '测试用' }))
        .body.id;
    const upload = async (packId: string, shortCode: string) =>
      h.json<{ id: string; error?: string }>(`/api/sticker-packs/${packId}/stickers`, 'POST', {
        shortCode,
        description: '打招呼',
        uploadId: await h.uploadFile('sticker', file),
      });
    const a = await pack('甲');
    const b = await pack('乙');
    expect((await upload(a, 'hi')).status).toBe(201);
    // No persona uses both packs yet.
    const inB = await upload(b, 'hi');
    expect(inB.status).toBe(201);

    const refused = await h.json<{ error: string }>('/api/personas', 'POST', {
      name: '小助手',
      stickerPackIds: [a, b],
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain('hi');

    const renamed = await h.request(`/api/stickers/${inB.body.id}`, 'PATCH', { shortCode: 'hi-2' });
    expect(renamed.status).toBe(200);
    const persona = await h.json<{ id: string }>('/api/personas', 'POST', {
      name: '小助手',
      stickerPackIds: [a, b],
    });
    expect(persona.status).toBe(201);

    expect((await upload(b, 'hi')).status).toBe(409);
    const back = await h.request(`/api/stickers/${inB.body.id}`, 'PATCH', { shortCode: 'hi' });
    expect(back.status).toBe(409);
    // A pack no persona shares with 甲 may reuse the code.
    expect((await upload(await pack('丙'), 'hi')).status).toBe(201);
  });

  it('rejects surrounding whitespace in pack and sticker text', async () => {
    const h = await loggedIn();
    expect(
      (await h.request('/api/sticker-packs', 'POST', { name: ' 包', description: '测试用' }))
        .status,
    ).toBe(400);
    const pack = await h.json<{ id: string }>('/api/sticker-packs', 'POST', {
      name: '包',
      description: '测试用',
    });
    expect(
      (await h.request(`/api/sticker-packs/${pack.body.id}`, 'PATCH', { description: '备注 ' }))
        .status,
    ).toBe(400);
    const sticker = await h.request(`/api/sticker-packs/${pack.body.id}/stickers`, 'POST', {
      shortCode: ' hi',
      description: '打招呼',
      uploadId: await h.uploadFile('sticker', await pngBytes()),
    });
    expect(sticker.status).toBe(400);
  });
});
