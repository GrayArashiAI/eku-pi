import type { FileAdded, FileFolder } from '@eku-pi/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client.js';
import type { UploadRequest } from '../../api/upload.js';
import { pathOf } from './incoming.js';
import {
  addFiles,
  answerTaken,
  dismissTaken,
  forgetOutcome,
  outcomeNotice,
  stopUploads,
  uploadsNow,
} from './upload-batch.js';

const { upload, list, makeFolder } = vi.hoisted(() => ({
  upload: vi.fn<(request: UploadRequest) => Promise<FileAdded>>(),
  list: vi.fn<(place: string, folder: string) => Promise<FileFolder>>(),
  makeFolder: vi.fn(async (_place: string, path: string) => ({ path })),
}));
vi.mock('../../api/upload.js', () => ({ uploadFile: upload }));
vi.mock('../../api/files.js', async (original) => ({
  ...(await original<typeof import('../../api/files.js')>()),
  listFolder: list,
  makeFolder,
}));

const to = { place: 'shared', way: ['图'] };
/** Files by their paths from the folder they go to. */
const batch = (paths: string[], folders: string[][] = []) => ({
  files: paths.map((path) => {
    const way = path.split('/');
    return { file: new File(['x'], way.pop() ?? ''), way };
  }),
  folders,
  to,
});
const sent = () => upload.mock.calls.map(([r]) => [r.file.name, r.fields?.existing]);
/** What is there already, by folder; a name without an ending is a folder. */
function has(folders: Record<string, string[]>): void {
  list.mockImplementation(async (_, folder) => ({
    entries: (folders[folder] ?? []).map((name) => ({
      name,
      isDirectory: !name.includes('.') && !name.endsWith('!'),
      byteLength: null,
      modifiedAt: null,
    })),
    more: 0,
    access: null,
  }));
}
const added = vi.fn();
const told = (elsewhere: string | null = null) => {
  const { outcome } = uploadsNow();
  return outcome && outcomeNotice(outcome, elsewhere);
};
const refusal = (status: number, text: string) => new ApiError(status, text, []);

/** Refuses the files named here, and takes the others. */
function refuse(errors: Record<string, Error>): void {
  upload.mockImplementation(async (request) => {
    const error = errors[request.file.name];
    if (error) throw error;
    return { path: request.file.name, created: true };
  });
}

beforeEach(() => {
  dismissTaken();
  forgetOutcome();
  upload.mockReset();
  added.mockReset();
  makeFolder.mockClear();
  has({});
  refuse({});
});

describe('files on their way into a folder', () => {
  it('go up one after another', async () => {
    const done = addFiles(batch(['a.txt', 'b.txt']), added);
    expect(uploadsNow().running).toMatchObject({ at: 1, state: null });
    // One batch at a time.
    await addFiles(batch(['c.txt']), added);
    await done;
    expect(upload.mock.calls.map(([r]) => [r.url, r.fields])).toEqual(
      ['a.txt', 'b.txt'].map((name) => [
        '/api/files/shared',
        { folder: '图', name, existing: 'refuse' },
      ]),
    );
    expect(added).toHaveBeenCalledTimes(2);
    expect(uploadsNow()).toMatchObject({ running: null, asking: null, outcome: { added: 2 } });
    // In the open folder they are in sight.
    expect(told()).toBeNull();
    expect(told('共享区域 / 图')).toEqual({
      tone: 'success',
      title: '已上传 2 个文件到「共享区域 / 图」',
      to,
    });
  });

  it('go on after one that is refused', async () => {
    refuse({
      'empty.txt': refusal(400, '「empty.txt」是空文件'),
      'huge.bin': refusal(413, '文件不能超过 100 MB'),
    });
    await addFiles(batch(['a.txt', 'empty.txt', 'huge.bin', 'd.txt']), added);
    expect(sent().map(([name]) => name)).toEqual(['a.txt', 'empty.txt', 'huge.bin', 'd.txt']);
    expect(told()).toEqual({
      tone: 'destructive',
      title: '有 2 个文件没有传上去',
      detail: '「empty.txt」是空文件；「huge.bin」：文件不能超过 100 MB。',
    });
  });

  it('end where the place is full or the server is away', async () => {
    refuse({ 'b.txt': refusal(507, '共享区域满了，先删掉一些文件') });
    await addFiles(batch(['a.txt', 'b.txt', 'c.txt', 'd.txt']), added);
    expect(sent()).toHaveLength(2);
    expect(told()).toEqual({
      tone: 'destructive',
      title: '「b.txt」没有传上去',
      detail: '共享区域满了，先删掉一些文件。它后面的 2 个也没有上传。',
    });
  });

  it('ask once about the names that are taken, and keep what went wrong before', async () => {
    refuse({
      'empty.txt': refusal(400, '「empty.txt」是空文件'),
      'b.txt': refusal(409, '已经有「b.txt」了'),
    });
    await addFiles(batch(['empty.txt', 'b.txt', 'c.txt']), added);
    expect(uploadsNow().asking).toMatchObject({ taken: ['b.txt'] });
    expect(uploadsNow().asking?.files.map(pathOf)).toEqual(['b.txt']);

    upload.mockClear();
    refuse({});
    await answerTaken('replace', added);
    expect(sent()).toEqual([['b.txt', 'replace']]);
    expect(uploadsNow()).toMatchObject({
      asking: null,
      outcome: { added: 2, failed: [{ name: 'empty.txt' }] },
    });
  });

  it('leave out the taken ones when the owner skips them', async () => {
    has({ 图: ['a.txt', 'c.txt'] });
    await addFiles(batch(['a.txt', 'b.txt']), added);
    expect(sent()).toEqual([]);
    await answerTaken('skip', added);
    expect(sent()).toEqual([['b.txt', 'refuse']]);
    await addFiles(batch(['a.txt']), added);
    await answerTaken('skip', added);
    expect(uploadsNow()).toEqual({ running: null, asking: null, outcome: null });
    expect(sent()).toHaveLength(1);
  });

  it('bring their folders along, into those that are there too', async () => {
    has({ 图: ['旧'], '图/旧': ['a.txt', '更旧'], '图/旧/更旧': [] });
    await addFiles(batch(['旧/a.txt', '旧/更旧/a.txt', '新/a.txt', 'a.txt'], [['空']]), added);
    // Only the folders that are there are looked at.
    expect(list.mock.calls.map(([, folder]) => folder)).toEqual(['图', '图/旧', '图/旧/更旧']);
    expect(uploadsNow().asking?.taken).toEqual(['旧/a.txt']);
    expect(makeFolder).not.toHaveBeenCalled();
    await answerTaken('replace', added);
    expect(makeFolder.mock.calls).toEqual([['shared', '图/空']]);
    expect(upload.mock.calls.map(([r]) => [r.fields?.folder, r.fields?.existing])).toEqual([
      ['图/旧', 'replace'],
      ['图/旧/更旧', 'refuse'],
      ['图/新', 'refuse'],
      ['图', 'refuse'],
    ]);
  });

  it('leave out a folder whose name a file has', async () => {
    has({ 图: ['说明!'] });
    await addFiles(batch(['说明!/a.txt', '说明!/b/c.txt', '说明/a.txt']), added);
    expect(upload.mock.calls.map(([r]) => r.fields?.folder)).toEqual(['图/说明']);
    expect(told()).toEqual({
      tone: 'destructive',
      title: '「说明!」没有传上去',
      detail: '那里已经有叫「说明!」的文件。',
    });
  });

  it('are named in a short list when many are refused', async () => {
    const names = Array.from({ length: 8 }, (_, i) => `a/${i}.txt`);
    refuse(Object.fromEntries(names.map((_, i) => [`${i}.txt`, refusal(413, '太大')])));
    await addFiles(batch(names), added);
    expect(told()).toEqual({
      tone: 'destructive',
      title: '有 8 个文件没有传上去',
      detail: `${[0, 1, 2, 3, 4].map((i) => `「a/${i}.txt」：太大`).join('；')}；还有 3 个。`,
    });
  });

  it('can be left out one by one or stopped all at once', async () => {
    upload.mockImplementation(
      ({ signal, onProgress }) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
          onProgress({ phase: 'sending', sent: 0, total: 1 });
        }),
    );
    const done = addFiles(batch(['a.txt', 'b.txt', 'c.txt']), added);
    await vi.waitFor(() => expect(uploadsNow().running?.state).toBeTruthy());
    uploadsNow().running?.state?.cancel();
    await vi.waitFor(() => expect(uploadsNow().running?.at).toBe(2));
    stopUploads();
    await done;
    expect(sent()).toHaveLength(2);
    expect(uploadsNow()).toEqual({ running: null, asking: null, outcome: null });
  });

  it('say which pictures are too large to be sent as one', async () => {
    const large = new File([new Uint8Array(10_000_001)], 'big.png');
    await addFiles({ files: [{ file: large, way: [] }], folders: [], to }, added);
    expect(told()).toEqual({
      tone: 'warning',
      title: 'big.png 超过 10 MB，只能当文件发，不能当图片发',
    });
  });
});
