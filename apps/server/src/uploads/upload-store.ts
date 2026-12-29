import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from 'pino';
import { newId } from '../db/ids.js';
import type { Clock, TimerHandle } from '../util/clock.js';
import { HttpError } from '../util/http-error.js';

/** One request each: under the 1 MiB that nginx takes unless it is told otherwise. */
export const UPLOAD_CHUNK_BYTES = 1_000_000;
/** An upload nobody touched for this long is deleted; until then the page can go on with it. */
export const UPLOAD_KEEP_MS = 60 * 60_000;
/** How long a request waits for the work on a file, well under the limits of usual proxies. */
export const UPLOAD_WAIT_MS = 20_000;

/** What the file is for; it also says how large one may be. */
export type UploadPurpose = 'sticker' | 'sticker_pack' | 'workspace_file';

/** The file as the browser describes it. The same description goes on with the same upload. */
export interface UploadedFileInfo {
  purpose: UploadPurpose;
  name: string;
  size: number;
  lastModified: number;
}

interface UploadJob {
  /** What was asked for: the same request again waits for the same work. */
  key: string;
  state: 'running' | 'done' | 'failed';
  result: Promise<unknown>;
}

interface Upload {
  id: string;
  info: UploadedFileInfo;
  path: string;
  received: Set<number>;
  usedAt: number;
  job: UploadJob | null;
}

const gone = () => new HttpError(410, '上传的文件已经不在了，请重新上传');

function sameFile(a: UploadedFileInfo, b: UploadedFileInfo): boolean {
  return (
    a.purpose === b.purpose &&
    a.name === b.name &&
    a.size === b.size &&
    a.lastModified === b.lastModified
  );
}

function chunkCount(size: number): number {
  return Math.ceil(size / UPLOAD_CHUNK_BYTES);
}

/**
 * Files on their way in, in pieces that arrive in any order and more than once. What is known of
 * them lives in memory, so a restart forgets them and empties the directory.
 */
export class UploadStore {
  private readonly uploads = new Map<string, Upload>();
  private sweepTimer: TimerHandle | null = null;

  constructor(private readonly opts: { dir: string; clock: Clock; logger: Logger }) {
    fs.rmSync(opts.dir, { recursive: true, force: true });
  }

  /** A new upload, or the unfinished one of the same file with the pieces it has. */
  async open(info: UploadedFileInfo): Promise<{ id: string; received: number[] }> {
    for (const upload of this.uploads.values()) {
      if (upload.job?.state === 'done' || !sameFile(upload.info, info)) continue;
      upload.usedAt = this.opts.clock.now();
      return { id: upload.id, received: [...upload.received].sort((a, b) => a - b) };
    }
    const id = newId('upl');
    const file = path.join(this.opts.dir, id);
    await fsp.mkdir(this.opts.dir, { recursive: true });
    await fsp.writeFile(file, '');
    this.uploads.set(id, {
      id,
      info,
      path: file,
      received: new Set(),
      usedAt: this.opts.clock.now(),
      job: null,
    });
    this.scheduleSweep();
    return { id, received: [] };
  }

  /** How many bytes the piece has; an unknown one is refused before its body is read. */
  chunkBytes(id: string, index: number): number {
    const { size } = this.require(id).info;
    if (!Number.isSafeInteger(index) || index < 0 || index >= chunkCount(size)) {
      throw new HttpError(400, '没有这个分片');
    }
    return Math.min(UPLOAD_CHUNK_BYTES, size - index * UPLOAD_CHUNK_BYTES);
  }

  async putChunk(id: string, index: number, bytes: Buffer): Promise<void> {
    if (bytes.length !== this.chunkBytes(id, index)) throw new HttpError(400, '分片大小不对');
    const upload = this.require(id);
    // The work on the file may be reading this very piece, which has arrived before.
    if (upload.received.has(index)) return;
    const file = await fsp.open(upload.path, 'r+');
    try {
      const start = index * UPLOAD_CHUNK_BYTES;
      for (let at = 0; at < bytes.length; ) {
        at += (await file.write(bytes, at, bytes.length - at, start + at)).bytesWritten;
      }
    } finally {
      await file.close();
    }
    upload.received.add(index);
  }

  /**
   * Runs `work` on the whole file, once however often the same `key` asks: a request that got no
   * answer can be made again. null while the work goes on, and the page asks again. The file is
   * deleted once the work is done; after a failure it stays for another try.
   */
  async use<T>(
    id: string,
    purpose: UploadPurpose,
    key: string,
    work: (file: string) => Promise<T>,
  ): Promise<T | null> {
    const upload = this.require(id);
    if (upload.info.purpose !== purpose) throw new HttpError(400, '这个文件不是为这里上传的');
    let job = upload.job;
    if (job !== null && job.key !== key) {
      if (job.state === 'done') throw gone();
      if (job.state === 'running') throw new HttpError(409, '这个文件正在处理');
      job = null;
    }
    if (job === null) {
      if (upload.received.size < chunkCount(upload.info.size)) {
        throw new HttpError(409, '文件还没有传完');
      }
      job = this.start(upload, key, work);
    }

    const { clock } = this.opts;
    let timer: TimerHandle | undefined;
    const waited = new Promise<null>((resolve) => {
      timer = clock.setTimeout(() => resolve(null), UPLOAD_WAIT_MS);
    });
    try {
      return (await Promise.race([job.result, waited])) as T | null;
    } catch (err) {
      // Told, so asking once more is a new try.
      if (upload.job === job) upload.job = null;
      throw err;
    } finally {
      timer?.cancel();
      upload.usedAt = clock.now();
    }
  }

  async discard(id: string): Promise<void> {
    const upload = this.uploads.get(id);
    if (upload === undefined) return;
    if (upload.job?.state === 'running') throw new HttpError(409, '这个文件正在处理');
    this.uploads.delete(id);
    await this.deleteFile(upload);
  }

  /** Waits for work that has begun, which writes to the database. */
  async stop(): Promise<void> {
    this.sweepTimer?.cancel();
    this.sweepTimer = null;
    const running = [...this.uploads.values()].flatMap((u) => (u.job ? [u.job.result] : []));
    this.uploads.clear();
    await Promise.allSettled(running);
    await fsp.rm(this.opts.dir, { recursive: true, force: true });
  }

  private require(id: string): Upload {
    const upload = this.uploads.get(id);
    if (upload === undefined) throw gone();
    upload.usedAt = this.opts.clock.now();
    return upload;
  }

  private start(upload: Upload, key: string, work: (file: string) => Promise<unknown>): UploadJob {
    const job: UploadJob = { key, state: 'running', result: work(upload.path) };
    upload.job = job;
    job.result.then(
      () => {
        job.state = 'done';
        return this.deleteFile(upload);
      },
      () => {
        job.state = 'failed';
      },
    );
    return job;
  }

  private async deleteFile(upload: Upload): Promise<void> {
    try {
      await fsp.rm(upload.path, { force: true });
    } catch (err) {
      this.opts.logger.warn({ err, file: upload.path }, 'An uploaded file could not be deleted');
    }
  }

  private scheduleSweep(): void {
    this.sweepTimer ??= this.opts.clock.setTimeout(() => {
      this.sweepTimer = null;
      const before = this.opts.clock.now() - UPLOAD_KEEP_MS;
      for (const upload of this.uploads.values()) {
        if (upload.usedAt > before || upload.job?.state === 'running') continue;
        this.uploads.delete(upload.id);
        void this.deleteFile(upload);
      }
      if (this.uploads.size > 0) this.scheduleSweep();
    }, UPLOAD_KEEP_MS);
  }
}
