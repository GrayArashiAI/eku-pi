import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VirtualClock } from '../util/virtual-clock.js';
import {
  UPLOAD_CHUNK_BYTES,
  UPLOAD_KEEP_MS,
  UPLOAD_WAIT_MS,
  type UploadedFileInfo,
  UploadStore,
} from './upload-store.js';

let root: string;
let dir: string;
let clock: VirtualClock;
let store: UploadStore;

const makeStore = () => new UploadStore({ dir, clock, logger: pino({ level: 'silent' }) });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-uploads-'));
  dir = path.join(root, 'uploads');
  clock = new VirtualClock();
  store = makeStore();
});

afterEach(async () => {
  await store.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

const SIZE = UPLOAD_CHUNK_BYTES * 2 + 5;
const BYTES = Buffer.from(Array.from({ length: SIZE }, (_, i) => (i * 7) % 251));
const FILE: UploadedFileInfo = {
  purpose: 'sticker_pack',
  name: 'a.zip',
  size: SIZE,
  lastModified: 1,
};
const piece = (index: number) =>
  BYTES.subarray(index * UPLOAD_CHUNK_BYTES, (index + 1) * UPLOAD_CHUNK_BYTES);
const read = async (file: string) => fs.readFileSync(file);
const files = () => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);

async function whole(info = FILE): Promise<string> {
  const { id } = await store.open(info);
  for (const index of [2, 0, 1]) await store.putChunk(id, index, piece(index));
  return id;
}

const refused = (status: number) => expect.objectContaining({ status });

describe('UploadStore', () => {
  it('puts pieces together whatever their order, and takes one twice', async () => {
    const { id } = await store.open(FILE);
    for (const index of [2, 0, 2, 1]) await store.putChunk(id, index, piece(index));
    const out = await store.use(id, 'sticker_pack', 'k', read);
    expect(out?.equals(BYTES)).toBe(true);
  });

  it('goes on with the same file, and starts another one afresh', async () => {
    const { id } = await store.open(FILE);
    await store.putChunk(id, 2, piece(2));
    await store.putChunk(id, 0, piece(0));
    expect(await store.open({ ...FILE })).toEqual({ id, received: [0, 2] });
    for (const other of [{ lastModified: 2 }, { size: SIZE - 1 }, { name: 'b.zip' }]) {
      const opened = await store.open({ ...FILE, ...other });
      expect(opened.id).not.toBe(id);
      expect(opened.received).toEqual([]);
    }
  });

  it('refuses pieces that are not the file’s, and a file with pieces missing', async () => {
    const { id } = await store.open(FILE);
    expect([0, 2].map((i) => store.chunkBytes(id, i))).toEqual([UPLOAD_CHUNK_BYTES, 5]);
    expect(() => store.chunkBytes(id, 3)).toThrow(refused(400));
    await expect(store.putChunk(id, 2, piece(0))).rejects.toEqual(refused(400));
    await store.putChunk(id, 0, piece(0));
    await expect(store.use(id, 'sticker_pack', 'k', read)).rejects.toEqual(refused(409));
    await expect(store.putChunk('upl_none', 0, piece(0))).rejects.toEqual(refused(410));
  });

  it('works on a file once, however often the same request comes', async () => {
    const id = await whole();
    let runs = 0;
    let finish!: (value: string) => void;
    const result = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const ask = (key = 'k') =>
      store.use(id, 'sticker_pack', key, () => {
        runs += 1;
        return result;
      });
    const first = ask();
    await expect(ask('other')).rejects.toEqual(refused(409));
    await expect(store.discard(id)).rejects.toEqual(refused(409));
    await clock.advanceBy(UPLOAD_WAIT_MS);
    expect(await first).toBeNull();
    const second = ask();
    finish('done');
    expect(await second).toBe('done');
    expect(await ask()).toBe('done');
    expect(runs).toBe(1);
    await expect.poll(files).toEqual([]);
    // The file is used up: the same one chosen again is a new upload.
    await expect(ask('other')).rejects.toEqual(refused(410));
    expect((await store.open(FILE)).received).toEqual([]);
  });

  it('keeps the file after a failure, and tells a failure nobody heard of', async () => {
    const id = await whole();
    await expect(
      store.use(id, 'sticker_pack', 'k', async () => {
        throw new Error('taken');
      }),
    ).rejects.toThrow('taken');
    expect((await store.open(FILE)).received).toEqual([0, 1, 2]);

    let fail!: (err: Error) => void;
    const slow = store.use(
      id,
      'sticker_pack',
      'k',
      () =>
        new Promise<never>((_, reject) => {
          fail = reject;
        }),
    );
    await clock.advanceBy(UPLOAD_WAIT_MS);
    expect(await slow).toBeNull();
    fail(new Error('broken'));
    await expect(store.use(id, 'sticker_pack', 'k', read)).rejects.toThrow('broken');
    expect(await store.use(id, 'sticker_pack', 'k', read)).not.toBeNull();
  });

  it('is for what it was sent for', async () => {
    const id = await whole();
    await expect(store.use(id, 'sticker', 'k', read)).rejects.toEqual(refused(400));
  });

  it('deletes what nobody touched for an hour, and what is given up', async () => {
    const old = await store.open(FILE);
    await clock.advanceBy(UPLOAD_KEEP_MS / 2);
    const newer = await store.open({ ...FILE, name: 'b.zip' });
    expect(files()).toHaveLength(2);
    await clock.advanceBy(UPLOAD_KEEP_MS / 2);
    await expect.poll(files).toEqual([newer.id]);
    expect(() => store.chunkBytes(old.id, 0)).toThrow(refused(410));
    await store.discard(newer.id);
    await store.discard(newer.id);
    expect(files()).toEqual([]);
  });

  it('starts with an empty directory', async () => {
    await whole();
    expect(files()).toHaveLength(1);
    store = makeStore();
    expect(files()).toEqual([]);
  });
});
