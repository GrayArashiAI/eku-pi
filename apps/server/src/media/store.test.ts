import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  animatedGif,
  animatedWebp,
  noiseFrames,
  noiseImage,
  solidPng,
} from '../test-harness/media-fixtures.js';
import { buildMjpegAvi } from './avi.js';
import {
  detectMimeFromMagic,
  FileMediaStore,
  isAnimatedWebp,
  objectRelativePath,
  readFileHead,
} from './store.js';
import { UnsupportedMediaError } from './types.js';

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngBytes(size = 64, seed = 1): Buffer {
  const buf = Buffer.alloc(size, seed);
  PNG_HEADER.copy(buf, 0);
  return buf;
}

function mp4Bytes(size = 64, brand = 'isom'): Buffer {
  const buf = Buffer.alloc(size, 7);
  buf.writeUInt32BE(24, 0);
  buf.write(`ftyp${brand}`, 4, 'ascii');
  return buf;
}

/** A WebP header whose first chunk is `chunk`; for VP8X, `flags` is its flags byte. */
function webpBytes(chunk: 'VP8 ' | 'VP8X', flags = 0): Buffer {
  const buf = Buffer.alloc(32);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(24, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write(chunk, 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  buf[20] = flags;
  return buf;
}

const md5 = (b: Buffer) => crypto.createHash('md5').update(b).digest('hex');
const sha256 = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

function streamOf(chunks: readonly Buffer[]): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks[i++];
      if (next) controller.enqueue(new Uint8Array(next));
      else controller.close();
    },
  });
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-store-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('magic bytes', () => {
  it('detects png, jpeg, gif, static and animated webp, avi and mp4 from real files', async () => {
    const png = await solidPng(8, 8, [10, 20, 30]);
    const jpeg = await sharp(png).jpeg().toBuffer();
    const gif = await animatedGif(noiseFrames(3));
    const stillWebp = await sharp(png).webp().toBuffer();
    const animWebp = await animatedWebp(noiseFrames(3));
    const avi = buildMjpegAvi([jpeg], { width: 8, height: 8, fps: 1 });
    expect(detectMimeFromMagic(png)).toBe('image/png');
    expect(detectMimeFromMagic(jpeg)).toBe('image/jpeg');
    expect(detectMimeFromMagic(gif)).toBe('image/gif');
    expect(detectMimeFromMagic(stillWebp)).toBe('image/webp');
    expect(detectMimeFromMagic(animWebp)).toBe('image/webp');
    expect(isAnimatedWebp(stillWebp)).toBe(false);
    expect(isAnimatedWebp(animWebp)).toBe(true);
    expect(detectMimeFromMagic(avi)).toBe('video/avi');
    for (const brand of ['isom', 'mp42', 'qt  ', '3gp5']) {
      expect(detectMimeFromMagic(mp4Bytes(64, brand)), brand).toBe('video/mp4');
    }
    // HEIC and AVIF pictures share the container.
    for (const brand of ['heic', 'heix', 'hevc', 'mif1', 'msf1', 'avif', 'avis']) {
      expect(detectMimeFromMagic(mp4Bytes(64, brand)), brand).toBeNull();
    }
    const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt ')]);
    expect(detectMimeFromMagic(wav)).toBe('audio/wav');
    expect(detectMimeFromMagic(Buffer.from('\x02#!SILK_V3abc', 'latin1'))).toBe('audio/silk');
    expect(detectMimeFromMagic(Buffer.from('plain text here'))).toBeNull();
  });

  it('tells an animated WebP from a static one by the VP8X animation flag', async () => {
    expect(detectMimeFromMagic(webpBytes('VP8X', 0x02))).toBe('image/webp');
    expect(isAnimatedWebp(webpBytes('VP8X', 0x02))).toBe(true);
    expect(isAnimatedWebp(webpBytes('VP8X', 0x12))).toBe(true);
    // Alpha alone, or the simple format, is a static picture.
    expect(isAnimatedWebp(webpBytes('VP8X', 0x10))).toBe(false);
    expect(isAnimatedWebp(webpBytes('VP8 '))).toBe(false);
    expect(isAnimatedWebp(webpBytes('VP8X', 0x02).subarray(0, 20))).toBe(false);
    expect(isAnimatedWebp(pngBytes())).toBe(false);

    const file = path.join(tmpDir, 'animated.webp');
    fs.writeFileSync(file, webpBytes('VP8X', 0x02));
    expect(isAnimatedWebp(await readFileHead(file, 21))).toBe(true);
    expect((await readFileHead(file, 1000)).length).toBe(32);
  });

  it('stores an AVI as a video and refuses bytes that do not match the declared kind', async () => {
    const store = new FileMediaStore(tmpDir);
    const jpeg = await sharp(await solidPng(8, 8, [1, 2, 3]))
      .jpeg()
      .toBuffer();
    const avi = buildMjpegAvi([jpeg, jpeg], { width: 8, height: 8, fps: 1 });
    const stored = await store.putBuffer(avi, { kindHint: 'video' });
    stored.release();
    expect(stored.stored).toMatchObject({
      contentId: sha256(avi),
      hashType: 'sha256',
      mediaKind: 'video',
      mimeType: 'video/avi',
      relativePath: objectRelativePath(sha256(avi), 'video/avi'),
    });
    expect(stored.stored.relativePath.endsWith('.avi')).toBe(true);
    await expect(store.putBuffer(avi, { kindHint: 'image' })).rejects.toBeInstanceOf(
      UnsupportedMediaError,
    );
    await expect(store.putBuffer(jpeg, { kindHint: 'video' })).rejects.toBeInstanceOf(
      UnsupportedMediaError,
    );
    await expect(store.putBuffer(mp4Bytes(), { kindHint: 'image' })).rejects.toBeInstanceOf(
      UnsupportedMediaError,
    );
    await expect(store.putBuffer(Buffer.from('hello'), {})).rejects.toBeInstanceOf(
      UnsupportedMediaError,
    );
    // A GIF declared as an image is still a picture; the bytes decide the stored kind.
    const gif = await animatedGif(noiseFrames(2));
    const asImage = await store.putBuffer(gif, { kindHint: 'image' });
    asImage.release();
    expect(asImage.stored).toMatchObject({ mediaKind: 'gif', hashType: 'md5' });
  });
});

describe('FileMediaStore', () => {
  it('names an image by its MD5 and a video by its SHA-256, under objects/<id[0..2]>/', async () => {
    const store = new FileMediaStore(tmpDir);
    const png = pngBytes();
    const image = await store.putBuffer(png, { kindHint: 'image' });
    image.release();
    expect(image.stored).toMatchObject({
      contentId: md5(png),
      hashType: 'md5',
      mediaKind: 'image',
      mimeType: 'image/png',
      byteSize: png.byteLength,
      relativePath: `objects/${md5(png).slice(0, 2)}/${md5(png)}.png`,
    });
    expect(fs.readFileSync(store.resolvePath(image.stored.relativePath))).toEqual(png);
    expect(await store.readObject(image.stored.relativePath)).toEqual(png);

    const mp4 = mp4Bytes();
    const video = await store.putBuffer(mp4, { kindHint: 'video' });
    video.release();
    expect(video.stored).toMatchObject({
      contentId: sha256(mp4),
      hashType: 'sha256',
      mediaKind: 'video',
    });
    expect(video.stored.relativePath).toBe(`objects/${sha256(mp4).slice(0, 2)}/${sha256(mp4)}.mp4`);

    // Streaming gives the same identity as a buffer.
    const streamed = await store.putStream(streamOf([png.subarray(0, 5), png.subarray(5)]), {
      kindHint: 'image',
      maxBytes: 1_000_000,
      signal: new AbortController().signal,
    });
    streamed.release();
    expect(streamed.stored).toEqual(image.stored);
    expect(fs.readdirSync(path.join(tmpDir, 'tmp'))).toEqual([]);
  });

  it('rejects paths that leave the media directory', () => {
    const store = new FileMediaStore(tmpDir);
    expect(() => store.resolvePath('../outside.png')).toThrow();
    expect(() => store.resolvePath(path.resolve(tmpDir, 'objects/a.png'))).toThrow();
    expect(store.resolvePath('objects/ab/x.png')).toBe(path.resolve(tmpDir, 'objects/ab/x.png'));
  });

  it('deletes partial files a crashed run left in tmp/ before its first write', async () => {
    const tmp = path.join(tmpDir, 'tmp');
    fs.mkdirSync(tmp, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'orphan-download'), Buffer.alloc(1024, 1));
    const store = new FileMediaStore(tmpDir);
    const stored = await store.putBuffer(pngBytes(), { kindHint: 'image' });
    stored.release();
    expect(fs.readdirSync(tmp)).toEqual([]);
    expect(fs.existsSync(store.resolvePath(stored.stored.relativePath))).toBe(true);

    // Only the first write clears the directory; a file another write has in flight stays.
    fs.writeFileSync(path.join(tmp, 'in-flight'), Buffer.alloc(16, 2));
    (await store.putBuffer(pngBytes(64, 2), { kindHint: 'image' })).release();
    expect(fs.readdirSync(tmp)).toEqual(['in-flight']);
  });

  it('replaces a stored file that was cut short when the same content arrives again', async () => {
    const store = new FileMediaStore(tmpDir);
    const png = pngBytes();
    const { stored, release } = await store.putBuffer(png, { kindHint: 'image' });
    release();
    const file = store.resolvePath(stored.relativePath);
    fs.truncateSync(file, 20);
    (await store.putBuffer(png, { kindHint: 'image' })).release();
    expect(fs.readFileSync(file).equals(png)).toBe(true);
  });

  it('returns every write pinned and tells listeners after the last release only', async () => {
    const store = new FileMediaStore(tmpDir);
    const unpinned: string[] = [];
    store.onUnpinned((id) => unpinned.push(id));
    const png = pngBytes();
    const first = await store.putBuffer(png, { kindHint: 'image' });
    const second = await store.putStream(streamOf([png]), {
      kindHint: 'image',
      maxBytes: 1000,
      signal: new AbortController().signal,
    });
    const id = first.stored.contentId;
    const extra = store.pin(id);
    expect(store.isPinned(id)).toBe(true);
    first.release();
    first.release(); // a second release of the same pin does nothing
    second.release();
    expect(store.isPinned(id)).toBe(true);
    expect(unpinned).toEqual([]);
    extra();
    expect(store.isPinned(id)).toBe(false);
    expect(unpinned).toEqual([id]);

    // A write that fails holds no pin.
    await expect(store.putBuffer(mp4Bytes(), { kindHint: 'image' })).rejects.toThrow();
    expect(store.isPinned(md5(mp4Bytes()))).toBe(false);
  });

  it('keeps a pinned object or one canDelete refuses, and deletes it otherwise', async () => {
    const store = new FileMediaStore(tmpDir);
    const { stored, release } = await store.putBuffer(pngBytes(), { kindHint: 'image' });
    const abs = store.resolvePath(stored.relativePath);
    expect(await store.deleteObject(stored.contentId, stored.relativePath, () => true)).toBe(
      'kept',
    );
    release();
    expect(await store.deleteObject(stored.contentId, stored.relativePath, () => false)).toBe(
      'kept',
    );
    expect(fs.existsSync(abs)).toBe(true);
    expect(await store.deleteObject(stored.contentId, stored.relativePath, () => true)).toBe(
      'deleted',
    );
    expect(fs.existsSync(abs)).toBe(false);
    // A missing file is not an error.
    expect(await store.deleteObject(stored.contentId, stored.relativePath, () => true)).toBe(
      'deleted',
    );
  });

  describe('a write and a delete of the same content', () => {
    const png = pngBytes();
    const id = md5(png);
    const relativePath = objectRelativePath(id, 'image/png');
    const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
    const restores: Array<() => void> = [];

    afterEach(() => {
      for (const restore of restores.splice(0)) restore();
    });

    /**
     * Wraps `fsp[method]`. A call with `hold` among its path arguments (any call when null) is
     * suspended until `release()`; `done` resolves when the first such call has finished.
     */
    function intercept(method: 'rm' | 'rename' | 'writeFile', hold: string | null) {
      const entered = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      const done = Promise.withResolvers<void>();
      const real = fsp[method] as (...args: unknown[]) => Promise<void>;
      const spy = vi.spyOn(fsp, method).mockImplementation((async (...args: unknown[]) => {
        if (hold !== null && !args.includes(hold)) return real.apply(fsp, args);
        entered.resolve();
        await released.promise;
        await real.apply(fsp, args);
        done.resolve();
      }) as never);
      restores.push(() => spy.mockRestore());
      return {
        entered: entered.promise,
        done: done.promise,
        release: () => released.resolve(),
      };
    }

    it('commits a write only after a delete holding the lock ends, so the file is back', async () => {
      const store = new FileMediaStore(tmpDir);
      (await store.putBuffer(png, { kindHint: 'image' })).release();
      const abs = store.resolvePath(relativePath);
      const rm = intercept('rm', abs);

      const deleting = store.deleteObject(id, relativePath, () => true);
      await rm.entered;
      const tempWrite = intercept('writeFile', null);
      tempWrite.release();
      const writing = store.putBuffer(png, { kindHint: 'image' });
      await tempWrite.done;
      await settle();
      // The temp file is written; the commit, which pins first, waits for the delete.
      expect(store.isPinned(id)).toBe(false);

      rm.release();
      expect(await deleting).toBe('deleted');
      const written = await writing;
      expect(fs.existsSync(abs)).toBe(true);
      expect(store.isPinned(id)).toBe(true);
      written.release();
    });

    it('runs a delete only after a write holding the lock commits, so the file is kept', async () => {
      const store = new FileMediaStore(tmpDir);
      const abs = store.resolvePath(relativePath);
      const rename = intercept('rename', abs);

      const writing = store.putBuffer(png, { kindHint: 'image' });
      await rename.entered;
      const order: string[] = [];
      void rename.done.then(() => order.push('committed'));
      const deleting = store
        .deleteObject(id, relativePath, () => true)
        .then((outcome) => {
          order.push(`delete ${outcome}`);
          return outcome;
        });
      await settle();
      expect(order).toEqual([]);

      rename.release();
      expect(await deleting).toBe('kept');
      expect(order).toEqual(['committed', 'delete kept']);
      expect(fs.existsSync(abs)).toBe(true);
      (await writing).release();
    });
  });

  it('adopts a finished temp file, reusing an object that exists', async () => {
    const store = new FileMediaStore(tmpDir);
    const mp4 = mp4Bytes(128);
    const temp = await store.createTempPath('.mp4');
    expect(path.dirname(temp)).toBe(path.join(path.resolve(tmpDir), 'tmp'));
    fs.writeFileSync(temp, mp4);
    const adopted = await store.adoptFile(temp, { kindHint: 'video' });
    expect(adopted.stored).toEqual({
      contentId: sha256(mp4),
      hashType: 'sha256',
      mediaKind: 'video',
      mimeType: 'video/mp4',
      relativePath: objectRelativePath(sha256(mp4), 'video/mp4'),
      byteSize: 128,
    });
    expect(store.isPinned(sha256(mp4))).toBe(true);
    adopted.release();
    expect(fs.existsSync(temp)).toBe(false);

    const again = await store.createTempPath('.mp4');
    fs.writeFileSync(again, mp4);
    (await store.adoptFile(again, { kindHint: 'video' })).release();
    expect(fs.existsSync(again)).toBe(false);
    expect(await store.readObject(adopted.stored.relativePath)).toEqual(mp4);

    const wrong = await store.createTempPath('.mp4');
    fs.writeFileSync(wrong, mp4);
    await expect(store.adoptFile(wrong, { kindHint: 'image' })).rejects.toBeInstanceOf(
      UnsupportedMediaError,
    );
    expect(fs.existsSync(wrong)).toBe(false);

    const outside = path.join(tmpDir, 'outside.mp4');
    fs.writeFileSync(outside, mp4);
    await expect(store.adoptFile(outside, { kindHint: 'video' })).rejects.toThrow(/tmp/);
    await expect(store.createTempPath('mp4')).rejects.toThrow(/extension/);
    await expect(store.createTempPath('.a/b')).rejects.toThrow(/extension/);
  });

  it('lists every stored object', async () => {
    const store = new FileMediaStore(tmpDir);
    const listed = async () => {
      const out: string[] = [];
      for await (const p of store.listObjects()) out.push(p);
      return out.sort();
    };
    expect(await listed()).toEqual([]);
    const a = await store.putBuffer(await noiseImage(1), { kindHint: 'image' });
    const b = await store.putBuffer(mp4Bytes(), { kindHint: 'video' });
    a.release();
    b.release();
    expect(await listed()).toEqual([a.stored.relativePath, b.stored.relativePath].sort());
  });
});
