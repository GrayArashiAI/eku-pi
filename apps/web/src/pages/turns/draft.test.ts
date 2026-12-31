import type { FileAdded } from '@eku-pi/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UploadRequest } from '../../api/upload.js';
import {
  attachExisting,
  attachFiles,
  detachFile,
  draftOf,
  sendDraft,
  stopSending,
  writeDraft,
} from './draft.js';

const { upload, fetched } = vi.hoisted(() => ({
  upload: vi.fn<(request: UploadRequest) => Promise<FileAdded>>(),
  fetched: vi.fn(async (_url: string, _init?: RequestInit) => ({})),
}));
vi.mock('../../api/upload.js', () => ({ uploadFile: upload }));
vi.mock('../../api/client.js', () => ({ apiFetch: fetched }));

const file = (name: string) => new File(['x'], name);
const stored = (place: string, path: string) => ({ place, path, byteLength: 3, modifiedAt: 1 });
const requests = () => fetched.mock.calls.map(([url, init]) => [init?.method, url, init?.body]);
let chat = '';
let chats = 0;

beforeEach(() => {
  chats += 1;
  chat = `ent_${chats}`;
  upload.mockReset().mockImplementation(async ({ file }) => ({
    path: file.name,
    created: true,
  }));
  fetched.mockClear();
});

describe('a background message with files', () => {
  it('puts them into the shared area first, then names them and is gone', async () => {
    writeDraft(chat, ' 发这张 ');
    attachFiles(chat, [file('a.png'), file('b.txt')]);
    expect(await sendDraft(chat)).toBe(true);
    expect(upload.mock.calls.map(([r]) => [r.file.name, r.url, r.fields])).toEqual(
      ['a.png', 'b.txt'].map((name) => [
        name,
        '/api/files/shared',
        { folder: '', name, existing: 'number' },
      ]),
    );
    expect(requests()).toEqual([
      [
        'POST',
        `/api/entities/${chat}/owner-messages`,
        JSON.stringify({ text: '发这张', files: ['/shared/a.png', '/shared/b.txt'] }),
      ],
    ]);
    expect(draftOf(chat)).toEqual({ text: '', files: [], sending: false, error: null });
  });

  it('stays after a failure and goes on from there', async () => {
    writeDraft(chat, '发这张');
    attachFiles(chat, [file('a.png'), file('b.txt')]);
    upload.mockImplementation(async ({ file }) => {
      if (file.name === 'b.txt') throw new Error('共享区域满了');
      return { path: 'a (2).png', created: true };
    });
    expect(await sendDraft(chat)).toBe(false);
    expect(requests()).toEqual([]);
    expect(draftOf(chat)).toMatchObject({
      text: '发这张',
      sending: false,
      error: '「b.txt」没有传上去：共享区域满了',
      files: [
        { stored: { place: 'shared', path: 'a (2).png' }, failed: false },
        { stored: null, failed: true },
      ],
    });

    upload.mockClear().mockResolvedValue({ path: 'b.txt', created: true });
    expect(await sendDraft(chat)).toBe(true);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(requests()[0]?.[2]).toContain('["/shared/a (2).png","/shared/b.txt"]');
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
    expect(attachExisting(chat, [stored('shared', '新年.gif')])).toBe(false);
    expect(await sendDraft(chat)).toBe(false);
    stopSending(chat);
    expect(await sent).toBe(false);
    expect(draftOf(chat)).toMatchObject({ sending: false, error: null });
    expect(draftOf(chat).files.map((f) => [f.name, f.failed])).toEqual([['a.png', false]]);
  });

  it('names files chosen in either place without an upload, each once', async () => {
    attachExisting(chat, [stored('shared', '图/新年.gif'), stored(chat, 'a.txt')]);
    // The same path in the other place is another file.
    attachExisting(chat, [stored('shared', '图/新年.gif'), stored('shared', 'a.txt')]);
    expect(draftOf(chat).files.map((f) => [f.name, f.stored?.place])).toEqual([
      ['新年.gif', 'shared'],
      ['a.txt', chat],
      ['a.txt', 'shared'],
    ]);

    attachFiles(chat, [file('c.png')]);
    expect(await sendDraft(chat)).toBe(true);
    expect(upload.mock.calls.map(([r]) => r.file.name)).toEqual(['c.png']);
    expect(requests()).toEqual([
      [
        'POST',
        `/api/entities/${chat}/owner-messages`,
        JSON.stringify({
          text: '',
          files: ['/shared/图/新年.gif', 'a.txt', '/shared/a.txt', '/shared/c.png'],
        }),
      ],
    ]);
  });

  it('names a file once that was attached twice', async () => {
    attachFiles(chat, [file('a.png'), file('a.png')]);
    upload.mockResolvedValueOnce({ path: 'a.png', created: true });
    upload.mockResolvedValueOnce({ path: 'a.png', created: false });
    expect(await sendDraft(chat)).toBe(true);
    expect(requests()[0]?.[2]).toContain('"files":["/shared/a.png"]');
  });
});

describe('a file taken off a message', () => {
  it('stays in the shared area, also when it went up for one that failed', async () => {
    attachFiles(chat, [file('a.png'), file('b.txt')]);
    fetched.mockRejectedValueOnce(new Error('机器人账号没有连接'));
    expect(await sendDraft(chat)).toBe(false);
    fetched.mockClear();
    detachFile(chat, draftOf(chat).files[0]?.id ?? 0);
    expect(draftOf(chat).files.map((f) => f.stored?.path)).toEqual(['b.txt']);
    expect(requests()).toEqual([]);
  });
});
