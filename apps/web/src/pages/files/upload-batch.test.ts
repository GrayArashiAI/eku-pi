import type { FileAdded } from '@eku-pi/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client.js';
import type { UploadRequest } from '../../api/upload.js';
import {
  addFiles,
  answerTaken,
  dismissTaken,
  forgetOutcome,
  outcomeNotice,
  stopUploads,
  uploadsNow,
} from './upload-batch.js';

const { upload } = vi.hoisted(() => ({
  upload: vi.fn<(request: UploadRequest) => Promise<FileAdded>>(),
}));
vi.mock('../../api/upload.js', () => ({ uploadFile: upload }));

const file = (name: string) => new File(['x'], name);
const to = { place: 'shared', way: ['图'] };
const batch = (names: string[], taken: string[] = []) => ({ files: names.map(file), to, taken });
const sent = () => upload.mock.calls.map(([r]) => [r.file.name, r.fields?.existing]);
const added = vi.fn();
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
    expect(uploadsNow()).toEqual({ running: null, asking: null, outcome: null });
  });

  it('go on after one that is refused', async () => {
    refuse({
      'empty.txt': refusal(400, '「empty.txt」是空文件'),
      'huge.bin': refusal(413, '文件不能超过 100 MB'),
    });
    await addFiles(batch(['a.txt', 'empty.txt', 'huge.bin', 'd.txt']), added);
    expect(sent().map(([name]) => name)).toEqual(['a.txt', 'empty.txt', 'huge.bin', 'd.txt']);
    const { outcome } = uploadsNow();
    expect(outcome && outcomeNotice(outcome)).toEqual({
      tone: 'destructive',
      title: '有 2 个文件没有传上去',
      detail: '「empty.txt」是空文件；「huge.bin」：文件不能超过 100 MB。',
    });
  });

  it('end where the place is full or the server is away', async () => {
    refuse({ 'b.txt': refusal(507, '共享区域满了，先删掉一些文件') });
    await addFiles(batch(['a.txt', 'b.txt', 'c.txt', 'd.txt']), added);
    expect(sent()).toHaveLength(2);
    const { outcome } = uploadsNow();
    expect(outcome && outcomeNotice(outcome)).toEqual({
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
    expect(uploadsNow().asking).toMatchObject({ files: [{ name: 'b.txt' }], taken: ['b.txt'] });

    upload.mockClear();
    refuse({});
    await answerTaken('replace', added);
    expect(sent()).toEqual([['b.txt', 'replace']]);
    expect(uploadsNow()).toMatchObject({
      asking: null,
      outcome: { failed: [{ name: 'empty.txt' }] },
    });
  });

  it('leave out the taken ones when the owner skips them', async () => {
    await addFiles(batch(['a.txt', 'b.txt'], ['a.txt']), added);
    expect(sent()).toEqual([]);
    await answerTaken('skip', added);
    expect(sent()).toEqual([['b.txt', 'refuse']]);
    await addFiles(batch(['a.txt'], ['a.txt']), added);
    await answerTaken('skip', added);
    expect(uploadsNow()).toEqual({ running: null, asking: null, outcome: null });
    expect(sent()).toHaveLength(1);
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
    uploadsNow().running?.state?.cancel();
    await vi.waitFor(() => expect(uploadsNow().running?.at).toBe(2));
    stopUploads();
    await done;
    expect(sent()).toHaveLength(2);
    expect(uploadsNow()).toEqual({ running: null, asking: null, outcome: null });
  });

  it('say which pictures are too large to be sent as one', async () => {
    const large = new File([new Uint8Array(10_000_001)], 'big.png');
    await addFiles({ files: [large], to, taken: [] }, added);
    const { outcome } = uploadsNow();
    expect(outcome && outcomeNotice(outcome)).toEqual({
      tone: 'warning',
      title: 'big.png 超过 10 MB，只能当文件发，不能当图片发',
    });
  });
});
