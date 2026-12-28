import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { DEFAULT_SETTINGS, type RuntimeSettings } from '../settings/runtime-settings.js';
import { FakeVideoTool, fakeVideoBytes } from '../test-harness/fake-video-tool.js';
import {
  type AnimationSpec,
  animatedGif,
  animatedWebp,
  noiseFrames,
  noiseImage,
} from '../test-harness/media-fixtures.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { MediaAnalyzer } from './analyzer.js';
import {
  compressGif,
  DecodeBudgetError,
  type GifLadder,
  gifLadderSides,
  type ImageLimits,
  imageLimits,
  probePicture,
  sampleFrames,
} from './image-ops.js';
import { MediaFiles } from './media-files.js';
import { MediaItemRepository } from './repository.js';
import { SendPreparer, sendLimitBytes } from './send-prep.js';
import { FileMediaStore } from './store.js';
import type { StoredMedia } from './types.js';

const LIMITS: ImageLimits = imageLimits(DEFAULT_SETTINGS.media);

/** 12 noise frames of 160×120 at 50 fps: 15 fps keeps every fourth, 80 ms each. */
const FAST: AnimationSpec = {
  ...noiseFrames(12),
  delays: Array.from({ length: 12 }, () => 20),
  width: 160,
  height: 120,
  loop: 3,
};

function ladder(overrides: Partial<GifLadder> = {}): GifLadder {
  return {
    maxBytes: 10_000_000,
    maxFps: 15,
    startLongSide: 160,
    minLongSide: 60,
    stepRatio: 0.8,
    deadline: Number.POSITIVE_INFINITY,
    ...overrides,
  };
}

const fixedClock = { now: () => 0 };

const probeOf = (gif: Buffer | null) => probePicture(gif ?? Buffer.alloc(0), LIMITS);

describe('gifLadderSides', () => {
  it('steps down by the ratio, rounding down, and ends at the minimum', () => {
    expect(gifLadderSides({ startLongSide: 480, minLongSide: 200, stepRatio: 0.8 })).toEqual([
      480, 384, 307, 245, 200,
    ]);
    expect(gifLadderSides({ startLongSide: 150, minLongSide: 200, stepRatio: 0.8 })).toEqual([150]);
    expect(gifLadderSides({ startLongSide: 2, minLongSide: 1, stepRatio: 0.95 })).toEqual([2, 1]);
    expect(() => gifLadderSides({ startLongSide: 480, minLongSide: 200, stepRatio: 1 })).toThrow();
    expect(() => gifLadderSides({ startLongSide: 0, minLongSide: 200, stepRatio: 0.8 })).toThrow();
  });
});

describe('compressGif', () => {
  it('takes the first rung within maxBytes, at most maxFps, keeping the loop', async () => {
    const gif = await animatedGif(FAST);
    const probe = await probePicture(gif, LIMITS);
    const first = await compressGif(gif, probe, ladder(), LIMITS, fixedClock);
    expect(await probeOf(first)).toMatchObject({ width: 160, frames: 3, delaysMs: [80, 80, 80] });

    const smaller = await compressGif(
      gif,
      probe,
      ladder({ maxBytes: (first?.byteLength ?? 0) - 1 }),
      LIMITS,
      fixedClock,
    );
    expect(smaller?.byteLength).toBeLessThan(first?.byteLength ?? 0);
    expect(await probeOf(smaller)).toMatchObject({
      format: 'gif',
      width: 128,
      frameHeight: 96,
      frames: 3,
      delaysMs: [80, 80, 80],
      loop: 3,
    });
  });

  it('keeps the length players show for frames of 0 ms', async () => {
    // Players show each of these frames for 100 ms: 1.2 s in all, 10 fps.
    const gif = await animatedGif({ ...FAST, delays: Array.from({ length: 12 }, () => 0) });
    const probe = await probePicture(gif, LIMITS);
    expect(probe.delaysMs).toEqual(Array.from({ length: 12 }, () => 0));
    const result = await compressGif(gif, probe, ladder(), LIMITS, fixedClock);
    expect(await probeOf(result)).toMatchObject({
      width: 160,
      frames: 12,
      delaysMs: Array.from({ length: 12 }, () => 100),
    });
  });

  it('returns null when even the smallest rung is too large', async () => {
    const gif = await animatedGif(FAST);
    const probe = await probePicture(gif, LIMITS);
    expect(await compressGif(gif, probe, ladder({ maxBytes: 100 }), LIMITS, fixedClock)).toBeNull();
  });

  it('starts nothing after the deadline', async () => {
    const gif = await animatedGif(FAST);
    const probe = await probePicture(gif, LIMITS);
    // Every look at the clock is a second later; the deadline allows three of them.
    let now = 0;
    const clock = {
      now: () => {
        now += 1000;
        return now;
      },
    };
    const result = await compressGif(
      gif,
      probe,
      ladder({ maxBytes: 100, deadline: 3500 }),
      LIMITS,
      clock,
    );
    expect(result).toBeNull();
    // One look before the only decode window and one before each rung: two rungs were encoded,
    // the third look found the deadline passed.
    expect(now).toBe(4000);
  });

  it('decodes a GIF over the decode budget in windows of pages, and skips rungs over it', async () => {
    const gif = await animatedGif(FAST);
    const probe = await probePicture(gif, LIMITS);
    // Two 160×120 frames fit (153 600 bytes), the whole GIF does not.
    const tight: ImageLimits = { ...LIMITS, decodeBudgetBytes: 200_000 };
    await expect(
      sampleFrames(gif, probe, { count: 12, longSide: 160, jpegQuality: 85 }, tight),
    ).rejects.toBeInstanceOf(DecodeBudgetError);

    const result = await compressGif(gif, probe, ladder(), tight, fixedClock);
    // Three kept frames at 160×120 take 230 400 bytes, so the first rung is skipped.
    expect(await probeOf(result)).toMatchObject({ width: 128, frames: 3 });
    // The windows hold the same frames a whole decode does.
    const whole = await compressGif(
      gif,
      probe,
      ladder({ maxBytes: result?.byteLength ?? 0 }),
      LIMITS,
      fixedClock,
    );
    expect(result?.equals(whole ?? Buffer.alloc(0))).toBe(true);
  });
});

describe('SendPreparer', () => {
  let tmpDir: string;
  let handle: DatabaseHandle;
  let clock: VirtualClock;
  let settings: AppSettingsService;
  let store: FileMediaStore;
  let files: MediaFiles;
  let analyzer: MediaAnalyzer;
  let items: MediaItemRepository;
  let sendPrep: SendPreparer;

  /** 5 noise frames of 480×480: about 125 KB as a GIF at 240 and 80 KB at 192. */
  let bigGif: Promise<Buffer> | null = null;
  const bigGifBytes = () => {
    bigGif ??= animatedGif({ ...noiseFrames(5), width: 480, height: 480 });
    return bigGif;
  };

  const setMedia = (patch: Partial<RuntimeSettings['media']>) => {
    const current = settings.get();
    settings.override({ ...current, media: { ...current.media, ...patch } });
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-send-'));
    handle = openDatabase(':memory:');
    clock = new VirtualClock();
    settings = new AppSettingsService(handle, clock);
    const logger = pino({ level: 'silent' });
    store = new FileMediaStore(tmpDir);
    files = new MediaFiles({ handle, store, settings, clock, logger });
    analyzer = new MediaAnalyzer({
      handle,
      store,
      files,
      video: new FakeVideoTool(),
      settings,
      clock,
      logger,
    });
    items = new MediaItemRepository(handle);
    sendPrep = new SendPreparer({ files, store, settings, clock, logger });
    setMedia({
      inlineUploadMaxBytes: 150_000,
      gifCompressMaxLongSide: 240,
      gifCompressMinLongSide: 100,
    });
  });

  afterEach(async () => {
    await files.stop();
    handle.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Stores bytes as a received item with its analysis, as a download commits them. */
  async function storeItem(bytes: Buffer): Promise<StoredMedia> {
    const pinned = await store.putBuffer(bytes, { kindHint: 'image' });
    try {
      const prepared = await analyzer.prepare(pinned.stored);
      const media = new MediaItemRepository(handle);
      media.upsertMediaItem({
        ...prepared.stored,
        mediaKind: prepared.mediaKind,
        now: clock.now(),
      });
      media.recordAnalysis(prepared.stored.contentId, prepared.analysis, clock.now());
      prepared.release();
      return prepared.stored;
    } finally {
      pinned.release();
    }
  }

  it('sends a file within the limit as it is, pinned until released', async () => {
    const png = await storeItem(await noiseImage(1));
    clock.setNow(clock.now() + 60_000);
    const prepared = await sendPrep.prepare(png.contentId);
    expect(prepared).toMatchObject({
      ok: true,
      file: {
        contentId: png.contentId,
        relativePath: png.relativePath,
        mimeType: 'image/png',
        mediaKind: 'image',
        fileType: 1,
        fileName: `${png.contentId}.png`,
        byteSize: png.byteSize,
        compressed: false,
      },
    });
    expect(items.get(png.contentId)?.lastSeenAt).toBe(clock.now());
    expect(files.isPinned(png.contentId)).toBe(true);
    if (prepared.ok) prepared.release();
    expect(files.isPinned(png.contentId)).toBe(false);
  });

  it('compresses a GIF over the limit once and sends the variant from then on', async () => {
    const gif = await storeItem(await bigGifBytes());
    expect(gif.byteSize).toBeGreaterThan(150_000);
    const storeRendition = vi.spyOn(files, 'storeRendition');

    const first = await sendPrep.prepare(gif.contentId);
    if (!first.ok) throw new Error(`refused: ${first.reason}`);
    expect(first.file).toMatchObject({ mediaKind: 'gif', fileType: 1, compressed: true });
    expect(first.file.contentId).not.toBe(gif.contentId);
    expect(first.file.byteSize).toBeLessThanOrEqual(150_000);
    expect(first.file.fileName).toBe(`${first.file.contentId}.gif`);
    // The variant stays for the upload while its source is pinned.
    expect(files.isPinned(first.file.contentId)).toBe(true);
    first.release();
    expect(files.isPinned(first.file.contentId)).toBe(false);

    const link = items.getLink(gif.contentId, 'send_variant');
    expect(link?.item).toMatchObject({ origin: 'rendition', mimeType: 'image/gif' });
    expect(await probePicture(fs.readFileSync(first.file.absPath), LIMITS)).toMatchObject({
      width: 240,
      frames: 5,
    });

    const again = await sendPrep.prepare(gif.contentId);
    expect(again.ok && again.file.contentId).toBe(first.file.contentId);
    if (again.ok) again.release();
    expect(storeRendition).toHaveBeenCalledTimes(1);
  });

  it('compresses once for two sends at the same time', async () => {
    const gif = await storeItem(await bigGifBytes());
    const storeRendition = vi.spyOn(files, 'storeRendition');
    const [a, b] = await Promise.all([
      sendPrep.prepare(gif.contentId),
      sendPrep.prepare(gif.contentId),
    ]);
    if (!a.ok || !b.ok) throw new Error('refused');
    expect(a.file.contentId).toBe(b.file.contentId);
    expect(storeRendition).toHaveBeenCalledTimes(1);
    a.release();
    expect(files.isPinned(a.file.contentId)).toBe(true);
    b.release();
    expect(files.isPinned(a.file.contentId)).toBe(false);
  });

  it('refuses a GIF that does not fit even at the smallest rung', async () => {
    setMedia({ inlineUploadMaxBytes: 100_000, gifCompressMinLongSide: 240 });
    const gif = await storeItem(await bigGifBytes());
    expect(await sendPrep.prepare(gif.contentId)).toEqual({ ok: false, reason: 'too_large' });
    expect(files.linked(gif.contentId, 'send_variant')).toBeNull();
    expect(files.isPinned(gif.contentId)).toBe(false);
  });

  it('compresses a GIF no rung fitted only once, and refuses it at once from then on', async () => {
    setMedia({ inlineUploadMaxBytes: 100_000, gifCompressMinLongSide: 240 });
    const gif = await storeItem(await bigGifBytes());
    // Only a compression reads the GIF's bytes.
    const reads = vi.spyOn(store, 'readObject');
    expect(sendPrep.compressionFailed(gif.contentId)).toBe(false);
    expect(await sendPrep.prepare(gif.contentId)).toEqual({ ok: false, reason: 'too_large' });
    expect(reads).toHaveBeenCalledTimes(1);
    expect(sendPrep.compressionFailed(gif.contentId)).toBe(true);

    expect(await sendPrep.prepare(gif.contentId)).toEqual({ ok: false, reason: 'too_large' });
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('lets a video or a file be larger than a picture, and sends either as it is', async () => {
    setMedia({ inlineUploadMaxBytes: 100_000, uploadMaxBytes: 1_000_000 });
    const still = await storeItem(await noiseImage(2, { width: 900, height: 700 }));
    expect(still.byteSize).toBeGreaterThan(100_000);
    const video = await store.putBuffer(
      fakeVideoBytes({
        durationMs: 1000,
        width: 640,
        height: 480,
        codec: 'h264',
        padBytes: 200_000,
      }),
      { kindHint: 'video' },
    );
    new MediaItemRepository(handle).upsertMediaItem({ ...video.stored, now: clock.now() });
    video.release();
    const fileType = async (id: string, asFile: boolean) => {
      const prepared = await sendPrep.prepare(id, { asFile });
      if (!prepared.ok) return prepared.reason;
      prepared.release();
      expect(prepared.file).toMatchObject({ contentId: id, compressed: false });
      return prepared.file.fileType;
    };
    expect(await fileType(video.stored.contentId, false)).toBe(2);
    expect(await fileType(video.stored.contentId, true)).toBe(4);
    expect(await fileType(still.contentId, false)).toBe('too_large');
    expect(await fileType(still.contentId, true)).toBe(4);
    const gif = await storeItem(await bigGifBytes());
    expect(await fileType(gif.contentId, true)).toBe(4);
    setMedia({ uploadMaxBytes: 1_000_000, inlineUploadMaxBytes: 2_000_000 });
    expect(sendLimitBytes(1, settings.get().media)).toBe(2_000_000);
    expect(sendLimitBytes(4, settings.get().media)).toBe(1_000_000);
  });

  it('refuses a still over the limit, an animated WebP and a missing file', async () => {
    setMedia({ inlineUploadMaxBytes: 100_000 });
    const still = await storeItem(await noiseImage(2, { width: 900, height: 700 }));
    expect(still.byteSize).toBeGreaterThan(100_000);
    expect(await sendPrep.prepare(still.contentId)).toEqual({ ok: false, reason: 'too_large' });

    // A WebP row whose conversion never happened, stored as it was received.
    const webp = await store.putBuffer(await animatedWebp(noiseFrames(3)), { kindHint: 'image' });
    new MediaItemRepository(handle).upsertMediaItem({
      ...webp.stored,
      mediaKind: 'image',
      now: clock.now(),
    });
    webp.release();
    expect(await sendPrep.prepare(webp.stored.contentId)).toEqual({
      ok: false,
      reason: 'webp_unconvertible',
    });

    const gone = await storeItem(await noiseImage(3));
    await files.dropFile(gone.contentId);
    expect(await sendPrep.prepare(gone.contentId)).toEqual({ ok: false, reason: 'unavailable' });
    expect(await sendPrep.prepare('f'.repeat(32))).toEqual({ ok: false, reason: 'unavailable' });
    for (const id of [still.contentId, webp.stored.contentId, gone.contentId]) {
      expect(files.isPinned(id)).toBe(false);
    }
  });
});
