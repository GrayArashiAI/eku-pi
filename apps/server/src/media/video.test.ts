import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mediaLinks } from '../db/schema.js';
import type { DEFAULT_SETTINGS } from '../settings/runtime-settings.js';
import {
  type FakeVideoSpec,
  FakeVideoTool,
  fakeVideoBytes,
  readFakeVideoSpec,
} from '../test-harness/fake-video-tool.js';
import {
  bytesResponse,
  createIngestFixture,
  type IngestFixture,
} from '../test-harness/ingest-fixture.js';
import { animatedGif, noiseFrames } from '../test-harness/media-fixtures.js';
import { createProcessRunner } from '../util/child-process.js';
import { RealClock } from '../util/clock.js';
import { objectRelativePath } from './store.js';
import { VideoTranscoder } from './transcoder.js';
import { FfmpegVideoTool, type VideoTool } from './video-tool.js';

const sha256 = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

let tmpDir: string;
let fx: IngestFixture;
let video: FakeVideoTool;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-video-flow-'));
});

afterEach(async () => {
  await fx.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function setup(tool?: VideoTool): IngestFixture {
  video = new FakeVideoTool();
  fx = createIngestFixture({ mediaDir: tmpDir, video: tool ?? video });
  return fx;
}

function setMedia(patch: Partial<typeof DEFAULT_SETTINGS.media>): void {
  fx.settings.override({
    ...fx.settings.get(),
    media: { ...fx.settings.get().media, ...patch },
  });
}

function clip(spec: Partial<FakeVideoSpec> = {}): Buffer {
  return fakeVideoBytes({
    durationMs: 12_000,
    width: 640,
    height: 360,
    codec: 'hevc',
    tag: crypto.randomUUID(),
    ...spec,
  });
}

/** Receives the bytes as a video and waits for its download, not for what follows it. */
async function deliver(bytes: Buffer): Promise<string> {
  fx.respond.next = async () => bytesResponse(bytes, 'video/mp4');
  const messageId = fx.addMessage([{ kind: 'video' }]);
  fx.service.enqueueMessage(messageId);
  await fx.service.waitForMessages([messageId], 60_000);
  return messageId;
}

/** deliver, then waits for the transcode, file work and cache sweep it started. */
async function receive(bytes: Buffer): Promise<string> {
  const messageId = await deliver(bytes);
  await settle();
  return messageId;
}

async function settle(): Promise<void> {
  await fx.transcoder.idle();
  await fx.files.idle();
  await fx.cache.idle();
}

const item = (contentId: string) => fx.files.item(contentId);

function row(contentId: string) {
  const found = item(contentId);
  if (!found) throw new Error(`no item ${contentId}`);
  return found;
}

/** MP4 bytes the store accepts and ffprobe cannot read. */
const corruptMp4 = () =>
  Buffer.concat([Buffer.from([0, 0, 0, 12]), Buffer.from('ftypisom'), Buffer.alloc(64, 1)]);

function cacheLink(from: string) {
  return fx.handle.db
    .select()
    .from(mediaLinks)
    .where(and(eq(mediaLinks.fromContentId, from), eq(mediaLinks.relation, 'video_cache')))
    .get();
}

function exists(relativePath: string): boolean {
  return fs.existsSync(fx.store.resolvePath(relativePath));
}

function newTranscoder(): VideoTranscoder {
  return new VideoTranscoder({
    handle: fx.handle,
    store: fx.store,
    files: fx.files,
    video,
    cache: fx.cache,
    keepsOriginal: () => false,
    settings: fx.settings,
    clock: fx.clock,
    logger: pino({ level: 'silent' }),
  });
}

describe('video analysis', () => {
  it('records the size, duration and codec, and leaves an H.264 MP4 within the limit as it is', async () => {
    setup();
    const bytes = clip({ codec: 'h264', durationMs: 21_500, width: 1280, height: 720 });
    const messageId = await receive(bytes);
    const id = sha256(bytes);

    expect(fx.mediaRows(messageId)[0]).toMatchObject({
      status: 'ok',
      kind: 'video',
      contentId: id,
    });
    expect(item(id)).toMatchObject({
      mediaKind: 'video',
      mimeType: 'video/mp4',
      width: 1280,
      height: 720,
      durationMs: 21_500,
      videoCodec: 'h264',
      frameCount: null,
      analyzedAt: fx.clock.now(),
      analysisError: null,
      describeStatus: 'none',
    });
    expect(video.probes).toEqual([fx.store.resolvePath(objectRelativePath(id, 'video/mp4'))]);
    expect(video.transcodes).toHaveLength(0);
    expect(cacheLink(id)).toBeUndefined();
  });

  it('refuses a video longer than videoMaxDurationSec, and one ffprobe cannot read', async () => {
    setup();
    const atLimit = clip({ durationMs: 180_000 });
    const tooLong = clip({ durationMs: 180_001 });
    const unreadable = corruptMp4();
    await receive(atLimit);
    await receive(tooLong);
    await receive(unreadable);

    expect(item(sha256(atLimit))).toMatchObject({ analysisError: null, describeStatus: 'none' });
    expect(item(sha256(tooLong))).toMatchObject({
      durationMs: 180_001,
      analysisError: 'too_long',
      describeStatus: 'unsupported',
    });
    expect(item(sha256(unreadable))).toMatchObject({
      analysisError: 'unreadable',
      describeStatus: 'unsupported',
      videoCodec: null,
    });
    // Only the supported one that needs it is transcoded.
    expect(video.transcodes).toHaveLength(1);
    expect(video.transcodes[0]?.input).toBe(
      fx.store.resolvePath(objectRelativePath(sha256(atLimit), 'video/mp4')),
    );
  });

  it('defers the analysis while ffmpeg is missing, and a later start analyses and transcodes', async () => {
    setup();
    video.isAvailable = false;
    const bytes = clip();
    const id = sha256(bytes);
    const messageId = await receive(bytes);
    expect(fx.mediaRows(messageId)[0]).toMatchObject({ status: 'ok', kind: 'video' });
    expect(item(id)).toMatchObject({
      analysisError: 'ffmpeg_missing',
      analyzedAt: null,
      describeStatus: 'none',
      videoCodec: null,
    });
    expect(video.probes).toHaveLength(0);
    expect(fx.transcoder.recover()).toBe(0);

    video.isAvailable = true;
    expect(await fx.analyzer.recoverVideos()).toBe(1);
    expect(item(id)).toMatchObject({
      analysisError: null,
      analyzedAt: fx.clock.now(),
      videoCodec: 'hevc',
      durationMs: 12_000,
    });
    expect(fx.transcoder.recover()).toBe(1);
    await settle();
    expect(cacheLink(id)).toBeDefined();
  });

  it('leaves a video whose file went missing unanalysed', async () => {
    setup();
    video.isAvailable = false;
    const bytes = clip();
    const id = sha256(bytes);
    await receive(bytes);
    fs.rmSync(fx.store.resolvePath(objectRelativePath(id, 'video/mp4')));

    video.isAvailable = true;
    expect(await fx.analyzer.recoverVideos()).toBe(0);
    expect(row(id)).toMatchObject({ analyzedAt: null });
    expect(video.probes).toHaveLength(0);
  });

  it('keeps the analysis of a video that arrives again while ffmpeg is missing', async () => {
    setup();
    const bytes = clip({ codec: 'h264' });
    const id = sha256(bytes);
    await receive(bytes);
    const analyzedAt = fx.clock.now();
    expect(fx.files.locate(id, 'describe')).not.toBeNull();

    video.isAvailable = false;
    fx.clock.setNow(analyzedAt + 60_000);
    const messageId = await receive(bytes);
    expect(fx.mediaRows(messageId)[0]).toMatchObject({ status: 'ok', contentId: id });
    expect(item(id)).toMatchObject({
      videoCodec: 'h264',
      durationMs: 12_000,
      analysisError: null,
      analyzedAt,
      describeStatus: 'none',
      lastSeenAt: fx.clock.now(),
    });
    expect(fx.files.locate(id, 'describe')).not.toBeNull();
  });
});

describe('transcoding', () => {
  it('links a 360p cache, drops the original once its pin is released, and keeps the rows', async () => {
    setup();
    const release = video.hold();
    const bytes = clip({ width: 1920, height: 1080, durationMs: 30_000 });
    const id = sha256(bytes);
    const messageId = await deliver(bytes);
    expect(video.transcodes).toHaveLength(1);
    // A reader holds the original while the transcode finishes.
    const reader = fx.files.pin(id);
    release();
    await settle();

    expect(video.transcodes[0]?.opts).toEqual({
      shortSide: 360,
      crf: 30,
      audioKbps: 48,
      timeoutSec: 300,
    });
    const link = cacheLink(id);
    const cacheId = link?.toContentId ?? '';
    const cache = item(cacheId);
    expect(cache).toMatchObject({
      origin: 'rendition',
      mediaKind: 'video',
      mimeType: 'video/mp4',
      hashType: 'sha256',
    });
    const cached = readFakeVideoSpec(
      fs.readFileSync(fx.store.resolvePath(row(cacheId).filePath ?? 'missing')),
    );
    expect(cached).toMatchObject({ codec: 'h264', width: 640, height: 360 });

    const originalPath = objectRelativePath(id, 'video/mp4');
    expect(item(id)).toMatchObject({
      filePath: null,
      evictedAt: fx.clock.now(),
      describeStatus: 'none',
    });
    expect(exists(originalPath)).toBe(true);
    reader();
    await fx.files.idle();
    expect(exists(originalPath)).toBe(false);
    expect(fx.mediaRows(messageId)[0]).toMatchObject({ status: 'ok', contentId: id });
    // Reads and sends follow the cache.
    expect(fx.files.locate(id, 'original')?.contentId).toBe(cacheId);
    // Neither the cache nor the original needs another transcode.
    expect(fx.transcoder.needsTranscode(row(id))).toBe(false);
    expect(fx.transcoder.needsTranscode(row(cacheId))).toBe(false);
    expect(await fx.transcoder.ensure(id)).toMatchObject({ contentId: cacheId });
    expect(video.transcodes).toHaveLength(1);
  });

  it('rounds an odd source height down to even and keeps a smaller source height', async () => {
    setup();
    const odd = clip({ width: 640, height: 359 });
    const small = clip({ width: 320, height: 240 });
    await receive(odd);
    await receive(small);
    const spec = (id: string) =>
      readFakeVideoSpec(
        fs.readFileSync(fx.store.resolvePath(fx.files.locate(id, 'original')?.relativePath ?? '')),
      );
    expect(spec(sha256(odd))).toMatchObject({ width: 638, height: 358 });
    expect(spec(sha256(small))).toMatchObject({ width: 320, height: 240 });
  });

  it('caps the short side, so a portrait video keeps its width of videoCacheShortSide', async () => {
    setup();
    const portrait = clip({ width: 1080, height: 1920 });
    await receive(portrait);
    expect(video.transcodes[0]?.opts.shortSide).toBe(360);
    const cached = fx.files.locate(sha256(portrait), 'original');
    expect(
      readFakeVideoSpec(fs.readFileSync(fx.store.resolvePath(cached?.relativePath ?? ''))),
    ).toMatchObject({ width: 360, height: 640 });
  });

  it('never transcodes or analyses a video_cache or an anim_video again', async () => {
    setup();
    const bytes = clip();
    await receive(bytes);
    const cacheId = cacheLink(sha256(bytes))?.toContentId ?? '';
    fx.respond.next = async () => bytesResponse(await animatedGif(noiseFrames(4, 50)), 'image/gif');
    const gifMessage = fx.addMessage([{ kind: 'gif' }]);
    fx.service.enqueueMessage(gifMessage);
    await fx.service.waitForMessages([gifMessage], 60_000);
    await settle();
    const gifId = fx.mediaRows(gifMessage)[0]?.contentId ?? '';
    const avi = fx.handle.db
      .select()
      .from(mediaLinks)
      .where(and(eq(mediaLinks.fromContentId, gifId), eq(mediaLinks.relation, 'anim_video')))
      .get();
    expect(item(avi?.toContentId ?? '')).toMatchObject({
      origin: 'rendition',
      mediaKind: 'video',
      mimeType: 'video/avi',
    });
    const probes = video.probes.length;

    expect(await fx.analyzer.recoverVideos()).toBe(0);
    expect(fx.transcoder.recover()).toBe(0);
    for (const rendition of [cacheId, avi?.toContentId ?? '']) {
      expect(row(rendition)).toMatchObject({ analyzedAt: null });
      expect(fx.transcoder.needsTranscode(row(rendition))).toBe(false);
      expect(await fx.transcoder.ensure(rendition)).toBeNull();
    }
    expect(video.probes).toHaveLength(probes);
    expect(video.transcodes).toHaveLength(1);
  });

  it('marks a failure, keeps the original, and tries again only after the retry interval', async () => {
    setup();
    video.transcodeError = new Error('Conversion failed!');
    const bytes = clip();
    const id = sha256(bytes);
    await receive(bytes);
    const failedAt = fx.clock.now();
    expect(item(id)).toMatchObject({
      describeStatus: 'failed',
      describeError: 'transcode_failed: Conversion failed!',
      describeFailedAt: failedAt,
      filePath: objectRelativePath(id, 'video/mp4'),
    });
    expect(exists(objectRelativePath(id, 'video/mp4'))).toBe(true);
    expect(cacheLink(id)).toBeUndefined();
    // A start does not retry a failed video.
    expect(newTranscoder().recover()).toBe(0);

    video.transcodeError = null;
    const retrySec = fx.settings.get().media.describeFailedRetrySec;
    await fx.clock.advanceBy(retrySec * 1000 - 1);
    await receive(bytes);
    expect(video.transcodes).toHaveLength(1);

    await fx.clock.advanceBy(1);
    await receive(bytes);
    expect(video.transcodes).toHaveLength(2);
    expect(cacheLink(id)).toBeDefined();
    expect(item(id)?.filePath).toBeNull();
  });

  it('marks the video unsupported when even its cache is too large to describe, and keeps the cache', async () => {
    setup();
    setMedia({ describeInlineMaxBytes: 1_000_000 });
    video.outputPadBytes = 1_000_001;
    const bytes = clip();
    const id = sha256(bytes);
    await receive(bytes);
    const cacheId = cacheLink(id)?.toContentId ?? '';
    expect(item(id)).toMatchObject({
      describeStatus: 'unsupported',
      describeError: 'too_large',
      filePath: null,
    });
    expect(exists(row(cacheId).filePath ?? 'missing')).toBe(true);
    expect(await fx.transcoder.ensure(id)).toBeNull();

    // Analysing it again on arrival does not lift a refusal that came from describing.
    await receive(bytes);
    expect(item(id)).toMatchObject({ describeStatus: 'unsupported', describeError: 'too_large' });
    expect(video.transcodes).toHaveLength(1);
  });

  it('runs videoTranscodeConcurrency transcodes at a time and joins calls for one content', async () => {
    setup();
    const release = video.hold();
    const a = clip();
    const b = clip();
    const c = clip();
    for (const bytes of [a, b, c]) await deliver(bytes);
    expect(video.transcodes).toHaveLength(1);
    expect(fx.transcoder.ensure(sha256(a))).toBe(fx.transcoder.ensure(sha256(a)));
    setMedia({ videoTranscodeConcurrency: 2 });
    release();
    await settle();
    expect(video.transcodes.map((t) => path.basename(t.input))).toEqual(
      [a, b, c].map((bytes) => `${sha256(bytes)}.mp4`),
    );
    for (const bytes of [a, b, c]) expect(cacheLink(sha256(bytes))).toBeDefined();
  });

  it('takes frames for models that see still pictures only, and gives none when it cannot', async () => {
    setup();
    const bytes = clip({ codec: 'h264', tag: 'cook' });
    await receive(bytes);
    const file = fx.files.locate(sha256(bytes), 'describe');
    if (!file) throw new Error('no file');
    const sheet = (signal = new AbortController().signal) =>
      fx.transcoder.frameSheet(file, 6000, signal);
    expect(await sheet()).toEqual({ data: Buffer.from('EKU-FAKE-SHEET cook'), frames: 12 });
    video.frameSheetError = new Error('ffmpeg exited with 1');
    expect(await sheet()).toBeNull();
    const reason = new Error('stopped');
    await expect(sheet(AbortSignal.abort(reason))).rejects.toBe(reason);
  });

  it('stops by killing the transcode and leaves the item for the next start', async () => {
    setup();
    video.hold();
    const bytes = clip();
    const id = sha256(bytes);
    await deliver(bytes);
    const pending = fx.transcoder.ensure(id);
    await fx.transcoder.stop();
    expect(await pending).toBeNull();
    expect(item(id)).toMatchObject({
      describeStatus: 'none',
      describeError: null,
      filePath: objectRelativePath(id, 'video/mp4'),
    });
    expect(cacheLink(id)).toBeUndefined();
    expect(await fx.transcoder.ensure(id)).toBeNull();
    const restarted = newTranscoder();
    expect(restarted.recover()).toBe(1);
    await restarted.stop();
  });
});

// ffmpeg with libx264, as in the server image.
const FFMPEG = process.env.FFMPEG_PATH ?? 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH ?? 'ffprobe';
const hasFfmpeg =
  spawnSync(FFPROBE, ['-version'], { stdio: 'ignore' }).status === 0 &&
  (spawnSync(FFMPEG, ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout ?? '').includes(
    'libx264',
  );

describe.runIf(hasFfmpeg)('with ffmpeg', () => {
  function realClip(size: string): Buffer {
    const file = path.join(tmpDir, `src-${size}.mp4`);
    const made = spawnSync(
      FFMPEG,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        `testsrc=duration=3:size=${size}:rate=10`,
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=3',
        '-c:v',
        'mpeg4',
        '-c:a',
        'aac',
        '-shortest',
        file,
      ],
      { encoding: 'utf8' },
    );
    expect(made.status, made.stderr).toBe(0);
    return fs.readFileSync(file);
  }

  it('probes a received clip and transcodes it, an odd height to an even one', async () => {
    setup(
      new FfmpegVideoTool({
        ffmpegPath: FFMPEG,
        ffprobePath: FFPROBE,
        logger: pino({ level: 'silent' }),
        run: createProcessRunner(new RealClock()),
      }),
    );
    for (const [size, height] of [
      ['320x240', 240],
      ['640x359', 358],
    ] as const) {
      const bytes = realClip(size);
      const id = sha256(bytes);
      await receive(bytes);
      expect(item(id)).toMatchObject({ videoCodec: 'mpeg4', analysisError: null });
      expect(Math.abs((item(id)?.durationMs ?? 0) - 3000)).toBeLessThan(200);
      const cache = fx.files.locate(id, 'original');
      expect(cache?.contentId).not.toBe(id);
      expect(cache?.mimeType).toBe('video/mp4');
      const probe = spawnSync(
        FFPROBE,
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=codec_name,height',
          '-of',
          'csv=p=0',
          cache?.absPath ?? '',
        ],
        { encoding: 'utf8' },
      );
      expect(probe.stdout.trim()).toBe(`h264,${height}`);
      expect(fs.existsSync(fx.store.resolvePath(objectRelativePath(id, 'video/mp4')))).toBe(false);
    }
  });
});
