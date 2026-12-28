import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import pino from 'pino';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { mediaItems, mediaLinks } from '../db/schema.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { DEFAULT_SETTINGS } from '../settings/runtime-settings.js';
import { FakeVideoTool } from '../test-harness/fake-video-tool.js';
import {
  animatedGif,
  gradientPng,
  noiseFrames,
  noiseImage,
} from '../test-harness/media-fixtures.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { MediaAnalyzer } from './analyzer.js';
import { MediaFiles } from './media-files.js';
import { MediaItemRepository } from './repository.js';
import { FileMediaStore } from './store.js';
import type { StoredMedia } from './types.js';

let tmpDir: string;
let handle: DatabaseHandle;
let clock: VirtualClock;
let settings: AppSettingsService;
let store: FileMediaStore;
let files: MediaFiles;
let analyzer: MediaAnalyzer;
let items: MediaItemRepository;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-files-'));
  handle = openDatabase(':memory:');
  clock = new VirtualClock();
  settings = new AppSettingsService(handle, clock);
  store = new FileMediaStore(tmpDir);
  const logger = pino({ level: 'silent' });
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
    media.upsertMediaItem({ ...prepared.stored, mediaKind: prepared.mediaKind, now: clock.now() });
    media.recordAnalysis(prepared.stored.contentId, prepared.analysis, clock.now());
    prepared.release();
    return prepared.stored;
  } finally {
    pinned.release();
  }
}

const exists = (stored: { relativePath: string }) =>
  fs.existsSync(store.resolvePath(stored.relativePath));

describe('MediaFiles deletes', () => {
  it('drops a file at once in the row and deletes it after the last release', async () => {
    const item = await storeItem(await noiseImage(1));
    const release = files.pin(item.contentId);
    await files.dropFile(item.contentId);
    expect(items.get(item.contentId)).toMatchObject({ filePath: null, evictedAt: clock.now() });
    expect(exists(item)).toBe(true);
    release();
    await files.idle();
    expect(exists(item)).toBe(false);
    // The row and its analysis stay.
    expect(items.get(item.contentId)?.dhashHex).toMatch(/^[0-9a-f]{16}$/);
  });

  it('keeps the file when the same bytes arrive again before the pin is released', async () => {
    const bytes = await noiseImage(2);
    const item = await storeItem(bytes);
    const release = files.pin(item.contentId);
    await files.dropFile(item.contentId);
    // The re-arrival's upsert restores file_path, so the retried delete no longer wants the file.
    const again = await store.putBuffer(bytes, { kindHint: 'image' });
    new MediaItemRepository(handle).upsertMediaItem({ ...again.stored, now: clock.now() + 1 });
    again.release();
    release();
    await files.idle();
    expect(exists(item)).toBe(true);
    expect(items.get(item.contentId)).toMatchObject({
      filePath: item.relativePath,
      evictedAt: null,
    });
  });

  it('treats a rendition as pinned while its source is', async () => {
    const source = await storeItem(await noiseImage(3));
    const jpeg = await sharp(await gradientPng(40, 30))
      .jpeg()
      .toBuffer();
    const sheet = await files.storeRendition(source.contentId, 'frame_sheet', jpeg, 'image', {
      frames: 1,
      across: 1,
    });
    expect(items.get(sheet.contentId)).toMatchObject({ origin: 'rendition', mediaKind: 'image' });
    expect(files.linked(source.contentId, 'frame_sheet')).toEqual(sheet);
    expect(files.isPinned(sheet.contentId)).toBe(false);

    const release = files.pin(source.contentId);
    expect(files.isPinned(sheet.contentId)).toBe(true);
    await files.dropFile(sheet.contentId);
    expect(fs.existsSync(sheet.absPath)).toBe(true);
    release();
    await files.idle();
    expect(fs.existsSync(sheet.absPath)).toBe(false);
    expect(files.linked(source.contentId, 'frame_sheet')).toBeNull();
  });

  it('stores a rendition whose bytes are already a source without changing its origin', async () => {
    const bytes = await noiseImage(4);
    const source = await storeItem(bytes);
    const other = await storeItem(await noiseImage(5));
    await files.storeRendition(other.contentId, 'send_variant', bytes, 'image', {});
    expect(items.get(source.contentId)?.origin).toBe('source');
    expect(files.linked(other.contentId, 'send_variant')?.contentId).toBe(source.contentId);
  });

  it('deletes an object without a row once nothing pins it, and never one with a row', async () => {
    const loose = await store.putBuffer(await noiseImage(6), { kindHint: 'image' });
    await files.deleteIfUnreferenced(loose.stored.contentId, loose.stored.relativePath);
    expect(exists(loose.stored)).toBe(true);
    loose.release();
    await files.idle();
    expect(exists(loose.stored)).toBe(false);

    const kept = await storeItem(await noiseImage(7));
    await files.deleteIfUnreferenced(kept.contentId, kept.relativePath);
    expect(exists(kept)).toBe(true);
  });
});

describe('MediaFiles flights', () => {
  it('runs one flight per key and lets later callers join it', async () => {
    let runs = 0;
    let finish: (v: string) => void = () => {};
    const run = () => {
      runs += 1;
      return new Promise<string>((resolve) => {
        finish = resolve;
      });
    };
    const a = files.singleFlight('k', run);
    const b = files.singleFlight('k', run);
    await Promise.resolve();
    finish('done');
    expect(await Promise.all([a, b])).toEqual(['done', 'done']);
    expect(runs).toBe(1);
    await expect(files.singleFlight('k', async () => 'next')).resolves.toBe('next');
    expect(runs).toBe(1);
  });

  it('gives each caller of a pinned flight its own pin, taken before the run releases its own', async () => {
    const written = await store.putBuffer(await noiseImage(8), { kindHint: 'image' });
    const id = written.stored.contentId;
    let runs = 0;
    const run = async () => {
      runs += 1;
      await new Promise((resolve) => setImmediate(resolve));
      return { value: id, held: { contentId: id, release: written.release } };
    };
    const [a, b] = await Promise.all([
      files.singleFlightPinned('w', run),
      files.singleFlightPinned('w', run),
    ]);
    expect(runs).toBe(1);
    expect(store.isPinned(id)).toBe(true);
    a.release();
    expect(store.isPinned(id)).toBe(true);
    b.release();
    expect(store.isPinned(id)).toBe(false);
  });
});

describe('animation renditions and model images', () => {
  it('builds an AVI and a contact sheet once and reuses them', async () => {
    const gif = await storeItem(await animatedGif({ ...noiseFrames(20), width: 90, height: 60 }));
    expect(items.get(gif.contentId)).toMatchObject({ mediaKind: 'gif', frameCount: 20 });
    expect(await files.animationRenditions(gif.contentId, { create: false })).toBeNull();

    const built = await files.animationRenditions(gif.contentId, { create: true });
    expect(built?.frames).toBe(12);
    const video = items.get(built?.video.contentId ?? '');
    expect(video).toMatchObject({ origin: 'rendition', mediaKind: 'video', mimeType: 'video/avi' });
    const links = handle.db
      .select()
      .from(mediaLinks)
      .where(eq(mediaLinks.fromContentId, gif.contentId))
      .all();
    expect(links.map((l) => [l.relation, JSON.parse(l.paramsJson)])).toEqual(
      expect.arrayContaining([
        ['anim_video', {}],
        ['frame_sheet', { frames: 12 }],
      ]),
    );
    expect(await sharp(built?.sheet.absPath).metadata()).toMatchObject({
      format: 'jpeg',
      width: 4 * 90 + 3 * 4,
      height: 3 * 60 + 2 * 4,
    });

    clock.setNow(clock.now() + 1000);
    expect(await files.animationRenditions(gif.contentId, { create: true })).toEqual(built);
    expect(
      handle.db
        .select()
        .from(mediaLinks)
        .where(
          and(eq(mediaLinks.fromContentId, gif.contentId), eq(mediaLinks.relation, 'anim_video')),
        )
        .get()?.createdAt,
    ).toBe(links[0]?.createdAt);
  });

  it('shows a still as a JPEG view and an animation as its contact sheet', async () => {
    const still = await storeItem(await gradientPng(3000, 1500));
    const view = await files.readForModel(still.contentId, { create: true });
    expect(view?.frames).toBeNull();
    expect(await sharp(view?.data).metadata()).toMatchObject({
      format: 'jpeg',
      width: DEFAULT_SETTINGS.media.viewImageLongSide,
      height: DEFAULT_SETTINGS.media.viewImageLongSide / 2,
    });

    const gif = await storeItem(await animatedGif(noiseFrames(5)));
    expect(await files.readForModel(gif.contentId, { create: false })).toBeNull();
    const sheet = await files.readForModel(gif.contentId, { create: true });
    expect(sheet).toMatchObject({ mimeType: 'image/jpeg', frames: 5 });
    expect(await files.readForModel(gif.contentId, { create: false })).toEqual(sheet);
    expect(store.isPinned(gif.contentId)).toBe(false);

    // Fewer frames than animMinFrames: seen as a still.
    const short = await storeItem(await animatedGif(noiseFrames(2)));
    expect(items.get(short.contentId)?.mediaKind).toBe('gif');
    const shortView = await files.readForModel(short.contentId, { create: true });
    expect(shortView?.frames).toBeNull();
    expect(await sharp(shortView?.data).metadata()).toMatchObject({ width: 60, height: 40 });
    expect(files.linked(short.contentId, 'frame_sheet')).toBeNull();
  });

  it('reads nothing for an evicted picture', async () => {
    const still = await storeItem(await noiseImage(9));
    await files.dropFile(still.contentId);
    await files.idle();
    expect(await files.readForModel(still.contentId, { create: true })).toBeNull();
    handle.db.delete(mediaItems).where(eq(mediaItems.contentId, still.contentId)).run();
    expect(await files.readForModel(still.contentId, { create: true })).toBeNull();
  });
});
