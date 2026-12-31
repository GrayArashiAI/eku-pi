import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UploadRequest } from '../../api/upload.js';
import {
  attachFiles,
  attachFromWorkspace,
  detachFile,
  draftOf,
  sendDraft,
  stopSending,
  writeDraft,
} from './draft.js';

const { upload, fetched } = vi.hoisted(() => ({
  upload: vi.fn<(request: UploadRequest) => Promise<{ path: string }>>(),
  fetched: vi.fn(async (_url: string, _init?: RequestInit) => ({})),
}));
vi.mock('../../api/upload.js', () => ({ uploadFile: upload }));
vi.mock('../../api/client.js', () => ({ apiFetch: fetched }));

const file = (name: string) => new File(['x'], name);
const requests = () => fetched.mock.calls.map(([url, init]) => [init?.method, url, init?.body]);
let chat = '';
let chats = 0;

beforeEach(() => {
  chats += 1;
  chat = `ent_${chats}`;
  upload.mockReset().mockImplementation(async ({ file }) => ({ path: file.name }));
  fetched.mockClear();
});

describe('a background message with files', () => {
  it('puts them into the workspace first, then names them and is gone', async () => {
    writeDraft(chat, ' 发这张 ');
    attachFiles(chat, [file('a.png'), file('b.txt')]);
    expect(await sendDraft(chat)).toBe(true);
    expect(upload.mock.calls.map(([r]) => [r.file.name, r.url, r.fields])).toEqual(
      ['a.png', 'b.txt'].map((name) => [
        name,
        `/api/entities/${chat}/workspace/files`,
        { folder: '', name, existing: 'number' },
      ]),
    );
    expect(requests()).toEqual([
      [
        'POST',
        `/api/entities/${chat}/owner-messages`,
        JSON.stringify({ text: '发这张', files: ['a.png', 'b.txt'] }),
      ],
    ]);
    expect(draftOf(chat)).toEqual({ text: '', files: [], sending: false, error: null });
  });

  it('stays after a failure and goes on from there', async () => {
    writeDraft(chat, '发这张');
    attachFiles(chat, [file('a.png'), file('b.txt')]);
    upload.mockImplementation(async ({ file }) => {
      if (file.name === 'b.txt') throw new Error('工作区满了');
      return { path: 'a (2).png' };
    });
    expect(await sendDraft(chat)).toBe(false);
    expect(requests()).toEqual([]);
    expect(draftOf(chat)).toMatchObject({
      text: '发这张',
      sending: false,
      error: '「b.txt」没有传上去：工作区满了',
      files: [
        { path: 'a (2).png', failed: false },
        { path: null, failed: true },
      ],
    });

    upload.mockClear().mockResolvedValue({ path: 'b.txt' });
    expect(await sendDraft(chat)).toBe(true);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(requests()[0]?.[2]).toContain('["a (2).png","b.txt"]');
  });

  it('stays without an error when the owner stops it, and takes nothing in on the way', async () => {
    attachFiles(chat, [file('a.png')]);
    upload.mockImplementation(
      ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
        }),
    );
    const sent = sendDraft(chat);
    attachFiles(chat, [file('b.txt')]);
    expect(await sendDraft(chat)).toBe(false);
    stopSending(chat);
    expect(await sent).toBe(false);
    expect(draftOf(chat)).toMatchObject({ sending: false, error: null });
    expect(draftOf(chat).files.map((f) => [f.name, f.failed])).toEqual([['a.png', false]]);
  });

  it('takes a file out of the workspace again when it is taken off the message', async () => {
    attachFiles(chat, [file('a.png'), file('b.txt')]);
    fetched.mockRejectedValueOnce(new Error('机器人账号没有连接'));
    expect(await sendDraft(chat)).toBe(false);
    fetched.mockClear();
    const [first] = draftOf(chat).files;
    detachFile(chat, first?.id ?? 0);
    expect(requests()).toEqual([
      ['DELETE', `/api/entities/${chat}/workspace?path=a.png`, undefined],
    ]);
    expect(draftOf(chat).files.map((f) => f.path)).toEqual(['b.txt']);
  });

  it('names the ones chosen in the workspace without an upload, and leaves them there', async () => {
    const stored = (path: string) => ({ path, byteLength: 3 });
    attachFromWorkspace(chat, [stored('图/新年.gif'), stored('a.txt')]);
    attachFromWorkspace(chat, [stored('图/新年.gif'), stored('b.txt')]);
    expect(draftOf(chat).files.map((f) => f.name)).toEqual(['新年.gif', 'a.txt', 'b.txt']);
    detachFile(chat, draftOf(chat).files[1]?.id ?? 0);
    expect(requests()).toEqual([]);

    attachFiles(chat, [file('c.png')]);
    expect(await sendDraft(chat)).toBe(true);
    expect(upload.mock.calls.map(([r]) => r.file.name)).toEqual(['c.png']);
    expect(requests()).toEqual([
      [
        'POST',
        `/api/entities/${chat}/owner-messages`,
        JSON.stringify({ text: '', files: ['图/新年.gif', 'b.txt', 'c.png'] }),
      ],
    ]);
  });
});
