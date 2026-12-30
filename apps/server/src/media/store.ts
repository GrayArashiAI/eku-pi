import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { MediaKind } from '@eku-pi/shared';
import {
  type MediaStore,
  type PinnedMedia,
  type StoredMedia,
  UnsupportedMediaError,
} from './types.js';

/** The bytes exceeded the caller's size cap; nothing was stored. */
export class MediaTooLargeError extends Error {
  override name = 'MediaTooLargeError';
}

export function isMissingFile(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

// Enough for every signature below (silk needs 10 bytes, ftyp and RIFF forms 12).
export const SNIFF_BYTES = 16;

/** The brands of HEIC and AVIF pictures, which have the container of an MP4. */
const PICTURE_BRAND_RE = /^(?:hei[cxms]|hev[cxms]|avi[fs]|mif[12]|msf1)$/;

const SILK_MAGIC = Buffer.from('#!SILK_V3', 'ascii');

/** Mime type from magic bytes; file names and declared types are never trusted. */
export function detectMimeFromMagic(buf: Buffer): string | null {
  if (
    buf.length >= 8 &&
    buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 6) {
    const hdr = buf.subarray(0, 6).toString('ascii');
    if (hdr === 'GIF87a' || hdr === 'GIF89a') return 'image/gif';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF') {
    const form = buf.subarray(8, 12).toString('ascii');
    if (form === 'WEBP') return 'image/webp';
    if (form === 'WAVE') return 'audio/wav';
    if (form === 'AVI ') return 'video/avi';
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    // Nothing here handles these pictures, so one is a file like any other.
    return PICTURE_BRAND_RE.test(buf.subarray(8, 12).toString('ascii')) ? null : 'video/mp4';
  }
  // QQ voice is SILK v3, sometimes behind a 0x02 prefix byte.
  if (buf.length >= SILK_MAGIC.length && buf.subarray(0, SILK_MAGIC.length).equals(SILK_MAGIC)) {
    return 'audio/silk';
  }
  if (
    buf.length >= SILK_MAGIC.length + 1 &&
    buf[0] === 0x02 &&
    buf.subarray(1, SILK_MAGIC.length + 1).equals(SILK_MAGIC)
  ) {
    return 'audio/silk';
  }
  return null;
}

/** Bytes isAnimatedWebp needs: the RIFF header, the VP8X chunk header and its flags byte. */
export const WEBP_ANIMATION_HEAD_BYTES = 21;

/**
 * Whether the bytes start an animated WebP: an extended (VP8X) header with the animation flag.
 * QQ refuses animated WebP uploaded by a bot; static WebP is accepted.
 */
export function isAnimatedWebp(head: Buffer): boolean {
  return (
    head.length >= WEBP_ANIMATION_HEAD_BYTES &&
    head.subarray(0, 4).toString('ascii') === 'RIFF' &&
    head.subarray(8, 12).toString('ascii') === 'WEBP' &&
    head.subarray(12, 16).toString('ascii') === 'VP8X' &&
    ((head[20] ?? 0) & 0x02) !== 0
  );
}

/** The first `length` bytes of a file; fewer when the file is shorter. */
export async function readFileHead(filePath: string, length: number): Promise<Buffer> {
  const file = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await file.read(buf, 0, length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'video/mp4': '.mp4',
  'video/avi': '.avi',
  'audio/wav': '.wav',
  'audio/silk': '.silk',
};

export function extensionForMime(mime: string): string {
  return MIME_EXTENSIONS[mime] ?? '.bin';
}

/** Where the store keeps the object of this content and mime type. */
export function objectRelativePath(contentId: string, mimeType: string): string {
  return `objects/${contentId.slice(0, 2)}/${contentId}${extensionForMime(mimeType)}`;
}

/** MD5 for pictures, because QQ names images by their MD5 and stickers are matched on it. */
function hashTypeFor(kind: MediaKind): 'md5' | 'sha256' {
  return kind === 'image' || kind === 'gif' ? 'md5' : 'sha256';
}

/** Kind of media the bytes are, or null when they are not a media type this store knows. */
function kindOfMime(mime: string | null): MediaKind | null {
  if (mime === 'image/gif') return 'gif';
  if (mime?.startsWith('image/')) return 'image';
  if (mime === 'video/mp4' || mime === 'video/avi') return 'video';
  if (mime === 'audio/wav' || mime === 'audio/silk') return 'audio';
  return null;
}

/**
 * The stored kind follows the bytes. A picture may be declared as either image or gif (QQ's
 * content type and the bytes disagree at times); every other kind must match exactly, and a
 * file accepts any bytes.
 */
function resolveKind(mime: string | null, kindHint: MediaKind | undefined): MediaKind {
  if (kindHint === 'file') return 'file';
  const detected = kindOfMime(mime);
  if (detected === null) {
    throw new UnsupportedMediaError(
      `Unrecognised media bytes${kindHint ? ` for kind ${kindHint}` : ''}`,
    );
  }
  if (kindHint === undefined) return detected;
  const isPicture = (k: MediaKind) => k === 'image' || k === 'gif';
  if (detected === kindHint || (isPicture(detected) && isPicture(kindHint))) return detected;
  throw new UnsupportedMediaError(`Bytes are ${mime}, expected ${kindHint}`);
}

const TEMP_EXT_RE = /^\.[a-z0-9]{1,8}$/;

/**
 * Content-addressed files under <mediaDir>/objects/<id[0..2]>/<id><ext>. Writes go through
 * <mediaDir>/tmp, which this store owns: one store per media directory.
 *
 * Writes and deletes of one content id run under an in-process lock, and every write pins its
 * content inside that lock before it looks at the final path. A delete racing a write of the
 * same bytes therefore either runs first (the write then moves its file into place) or finds
 * the pin and keeps the file, so a row committed under the write's pin never names a missing
 * file.
 */
export class FileMediaStore implements MediaStore {
  private readonly root: string;
  private readonly tempDir: string;
  private tempDirCleared: Promise<void> | null = null;
  private readonly pins = new Map<string, number>();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly unpinListeners: Array<(contentId: string) => void> = [];

  constructor(mediaDir: string) {
    this.root = path.resolve(mediaDir);
    this.tempDir = path.join(this.root, 'tmp');
  }

  clearTempFiles(): Promise<void> {
    this.tempDirCleared ??= this.resetTempDir().catch((err: unknown) => {
      // The next call tries again.
      this.tempDirCleared = null;
      throw err;
    });
    return this.tempDirCleared;
  }

  async putBuffer(buf: Buffer, opts: { kindHint?: MediaKind }): Promise<PinnedMedia> {
    const mimeType = detectMimeFromMagic(buf);
    const mediaKind = resolveKind(mimeType, opts.kindHint);
    const hashType = hashTypeFor(mediaKind);
    const contentId = crypto.createHash(hashType).update(buf).digest('hex');
    const tmpPath = await this.createTempPath('.part');
    try {
      await fsp.writeFile(tmpPath, buf, { flag: 'wx' });
      return await this.commit(tmpPath, {
        contentId,
        hashType,
        mediaKind,
        mimeType: mimeType ?? 'application/octet-stream',
        byteSize: buf.byteLength,
      });
    } finally {
      await fsp.rm(tmpPath, { force: true });
    }
  }

  async putStream(
    body: ReadableStream<Uint8Array>,
    opts: { kindHint: MediaKind; maxBytes: number; signal: AbortSignal },
  ): Promise<PinnedMedia> {
    // The hash is chosen from the hint, before any byte arrives; image and gif share MD5.
    const hashType = hashTypeFor(opts.kindHint);
    const hash = crypto.createHash(hashType);
    const tmpPath = await this.createTempPath('.part');
    const reader = body.getReader();
    const onAbort = () => {
      void reader.cancel(opts.signal.reason).catch(() => {});
    };
    opts.signal.addEventListener('abort', onAbort, { once: true });
    let file: FileHandle | null = null;
    try {
      file = await fsp.open(tmpPath, 'wx');
      let head = Buffer.alloc(0);
      let mimeType: string | null = null;
      let mediaKind: MediaKind | null = null;
      let byteSize = 0;
      while (true) {
        opts.signal.throwIfAborted();
        const { done, value } = await reader.read();
        opts.signal.throwIfAborted();
        if (done) break;
        byteSize += value.byteLength;
        if (byteSize > opts.maxBytes) {
          throw new MediaTooLargeError(`Media exceeds ${opts.maxBytes} bytes`);
        }
        const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        if (mediaKind === null) {
          head = Buffer.concat([head, chunk]);
          if (head.length >= SNIFF_BYTES) {
            mimeType = detectMimeFromMagic(head);
            mediaKind = resolveKind(mimeType, opts.kindHint);
          }
        }
        hash.update(chunk);
        await file.write(chunk);
      }
      if (mediaKind === null) {
        mimeType = detectMimeFromMagic(head);
        mediaKind = resolveKind(mimeType, opts.kindHint);
      }
      await file.close();
      file = null;
      return await this.commit(tmpPath, {
        contentId: hash.digest('hex'),
        hashType,
        mediaKind,
        mimeType: mimeType ?? 'application/octet-stream',
        byteSize,
      });
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    } finally {
      opts.signal.removeEventListener('abort', onAbort);
      await file?.close().catch(() => {});
      await fsp.rm(tmpPath, { force: true });
    }
  }

  async adoptFile(tempPath: string, opts: { kindHint: MediaKind }): Promise<PinnedMedia> {
    const abs = path.resolve(tempPath);
    if (path.dirname(abs) !== this.tempDir) {
      throw new Error(
        `Only files under ${this.tempDir} can be adopted: ${JSON.stringify(tempPath)}`,
      );
    }
    try {
      const mimeType = detectMimeFromMagic(await readFileHead(abs, SNIFF_BYTES));
      const mediaKind = resolveKind(mimeType, opts.kindHint);
      const hashType = hashTypeFor(mediaKind);
      const hash = crypto.createHash(hashType);
      await pipeline(fs.createReadStream(abs), hash);
      const { size } = await fsp.stat(abs);
      return await this.commit(abs, {
        contentId: hash.digest('hex'),
        hashType,
        mediaKind,
        mimeType: mimeType ?? 'application/octet-stream',
        byteSize: size,
      });
    } finally {
      await fsp.rm(abs, { force: true });
    }
  }

  async createTempPath(ext: string): Promise<string> {
    if (!TEMP_EXT_RE.test(ext)) {
      throw new Error(`Invalid temp file extension: ${JSON.stringify(ext)}`);
    }
    await this.clearTempFiles();
    return path.join(this.tempDir, `${crypto.randomUUID()}${ext}`);
  }

  readObject(relativePath: string): Promise<Buffer> {
    return fsp.readFile(this.resolvePath(relativePath));
  }

  async readObjectRange(relativePath: string, start: number, length: number): Promise<Buffer> {
    const file = await fsp.open(this.resolvePath(relativePath), 'r');
    try {
      const buf = Buffer.alloc(length);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await file.read(buf, filled, length - filled, start + filled);
        if (bytesRead === 0) {
          throw new Error(`Media object ${relativePath} ends before byte ${start + length}`);
        }
        filled += bytesRead;
      }
      return buf;
    } finally {
      await file.close();
    }
  }

  resolvePath(relativePath: string): string {
    if (
      relativePath === '' ||
      path.isAbsolute(relativePath) ||
      path.win32.isAbsolute(relativePath)
    ) {
      throw new Error(`Media path must be relative: ${JSON.stringify(relativePath)}`);
    }
    const abs = path.resolve(this.root, relativePath);
    const rel = path.relative(this.root, abs);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Media path escapes the media directory: ${JSON.stringify(relativePath)}`);
    }
    return abs;
  }

  pin(contentId: string): () => void {
    this.pins.set(contentId, (this.pins.get(contentId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.pins.get(contentId) ?? 0) - 1;
      if (left > 0) {
        this.pins.set(contentId, left);
        return;
      }
      this.pins.delete(contentId);
      for (const listener of this.unpinListeners) listener(contentId);
    };
  }

  isPinned(contentId: string): boolean {
    return this.pins.has(contentId);
  }

  pinnedIds(): string[] {
    return [...this.pins.keys()];
  }

  onUnpinned(listener: (contentId: string) => void): void {
    this.unpinListeners.push(listener);
  }

  deleteObject(
    contentId: string,
    relativePath: string,
    canDelete: () => boolean,
  ): Promise<'deleted' | 'kept'> {
    const abs = this.resolvePath(relativePath);
    return this.withLock(contentId, async () => {
      if (this.isPinned(contentId) || !canDelete()) return 'kept';
      await fsp.rm(abs, { force: true });
      return 'deleted';
    });
  }

  async *listObjects(): AsyncIterable<string> {
    const objectsDir = path.join(this.root, 'objects');
    let shards: fs.Dirent[];
    try {
      shards = await fsp.readdir(objectsDir, { withFileTypes: true });
    } catch (err) {
      if (isMissingFile(err)) return;
      throw err;
    }
    for (const shard of shards) {
      if (!shard.isDirectory()) continue;
      for (const entry of await fsp.readdir(path.join(objectsDir, shard.name), {
        withFileTypes: true,
      })) {
        if (entry.isFile()) yield `objects/${shard.name}/${entry.name}`;
      }
    }
  }

  private async resetTempDir(): Promise<void> {
    await fsp.rm(this.tempDir, { recursive: true, force: true });
    await fsp.mkdir(this.tempDir, { recursive: true });
  }

  /** Runs `fn` after every earlier holder of this content id's lock has finished. */
  private async withLock<T>(contentId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(contentId) ?? Promise.resolve();
    const run = previous.then(fn);
    const tail = run.then(
      () => {},
      () => {},
    );
    this.locks.set(contentId, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(contentId) === tail) this.locks.delete(contentId);
    }
  }

  /**
   * Moves a finished temp file into place under the content's lock; identical content already
   * stored is reused, unless its size shows it was cut short, as by a power loss. The pin is
   * taken before that check, so a delete queued behind this commit keeps the file.
   */
  private commit(tmpPath: string, meta: Omit<StoredMedia, 'relativePath'>): Promise<PinnedMedia> {
    const relativePath = objectRelativePath(meta.contentId, meta.mimeType);
    const finalPath = this.resolvePath(relativePath);
    return this.withLock(meta.contentId, async () => {
      const release = this.pin(meta.contentId);
      try {
        if ((await sizeOf(finalPath)) !== meta.byteSize) {
          await fsp.mkdir(path.dirname(finalPath), { recursive: true });
          await fsp.rename(tmpPath, finalPath);
        }
      } catch (err) {
        release();
        throw err;
      }
      return { stored: { ...meta, relativePath }, release };
    });
  }
}

/** null when there is no such file. */
async function sizeOf(p: string): Promise<number | null> {
  try {
    return (await fsp.stat(p)).size;
  } catch (err) {
    if (isMissingFile(err)) return null;
    throw err;
  }
}
