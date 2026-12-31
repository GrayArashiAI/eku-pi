import type { AddressInfo } from 'node:net';
import { buffer as readAll } from 'node:stream/consumers';
import type {
  FileAdded,
  FileFolder,
  FileSaved,
  FileSearch,
  FilesTransferred,
  FileUsage,
  TranscriptPage,
} from '@eku-pi/shared';
import { serve } from '@hono/node-server';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import yauzl from 'yauzl';
import { personas } from '../db/schema.js';
import { addGroupEntity, loggedIn, pngBytes, seedChat } from '../test-harness/api-fixture.js';
import { solidPng } from '../test-harness/media-fixtures.js';
import { type ServerHarness, TEST_ADMIN_PASSWORD } from '../test-harness/server-harness.js';

type Refused = { error: string };

/** The requests for the files of one place. */
function placeOf(h: ServerHarness, id: string) {
  const base = `/api/files/${id}`;
  const post = <T>(route: string, body: unknown) =>
    h.json<T & Refused>(`${base}/${route}`, 'POST', body);
  const list = (path = '') => h.json<FileFolder>(`${base}?${new URLSearchParams({ path })}`);
  const open = (path: string, headers: Record<string, string> = {}, more = '') =>
    h.request(`${base}/content?${new URLSearchParams({ path })}${more}`, 'GET', undefined, headers);
  return {
    base,
    post,
    list,
    open,
    add: async (
      name: string,
      content: Buffer | string,
      { folder = '', existing = 'refuse', uploadId = '' } = {},
    ) =>
      h.json<FileAdded & Refused>(base, 'POST', {
        uploadId: uploadId || (await h.uploadFile('workspace_file', Buffer.from(content))),
        folder,
        name,
        existing,
      }),
    names: async (path = '') => (await list(path)).body.entries.map((entry) => entry.name),
    text: async (path: string) => (await open(path)).text(),
    save: (body: unknown) => h.json<FileSaved & Refused>(`${base}/text`, 'PUT', body),
    transfer: (action: string, paths: string[], place: string, folder: string) =>
      post<FilesTransferred>('transfer', { action, paths, to: { place, folder } }),
    remove: (...paths: string[]) => h.request(`${base}/delete`, 'POST', { paths }),
    archive: (...paths: string[]) =>
      h.request(`${base}/archive?${new URLSearchParams(paths.map((path) => ['path', path]))}`),
  };
}

/** The shared files, and those in the workspace of one chat. */
async function setup(opts: Parameters<typeof loggedIn>[0] = {}) {
  const h = await loggedIn(opts);
  const chat = await seedChat(h);
  const { entityId } = await addGroupEntity(h, chat, 'G1');
  return {
    h,
    entityId,
    shared: placeOf(h, 'shared'),
    own: placeOf(h, entityId),
    letUseFiles: () =>
      h.handle.db
        .update(personas)
        .set({ capabilitiesJson: JSON.stringify({ workspace: 'files' }) })
        .where(eq(personas.id, chat.personaId))
        .run(),
  };
}

const refusal = async (answer: Response) => ({
  status: answer.status,
  body: (await answer.json()) as Refused,
});

/** Of an answer whose content the test leaves; the sandbox keeps the file open until then. */
async function headersOf(answer: Response): Promise<Headers> {
  await answer.body?.cancel();
  return answer.headers;
}

function savedName(answer: Response): string {
  const [, name = ''] = /UTF-8''(.+)$/.exec(answer.headers.get('content-disposition') ?? '') ?? [];
  return decodeURIComponent(name);
}

async function unzip(answer: Response): Promise<Record<string, string>> {
  const bytes = Buffer.from(await answer.arrayBuffer());
  const zip = await yauzl.fromBufferPromise(bytes, { lazyEntries: true, strictFileNames: true });
  const files: Record<string, string> = {};
  for await (const entry of zip.eachEntry()) {
    files[entry.fileName] = (await readAll(await zip.openReadStreamPromise(entry))).toString();
  }
  zip.close();
  return files;
}

describe('a folder of a place', () => {
  it('has the folders first, and says what the character may do', async () => {
    const { shared, own, letUseFiles } = await setup();
    expect(await shared.list()).toEqual({
      status: 200,
      body: { entries: [], more: 0, access: null },
    });
    await shared.add('b.txt', 'hi');
    // The answer has the path as the page writes it, without a leading slash.
    expect((await shared.add('n.md', '1', { folder: '/z/notes' })).body.path).toBe('z/notes/n.md');
    expect((await shared.list()).body.entries).toMatchObject([
      { name: 'z', isDirectory: true, byteLength: null },
      { name: 'b.txt', isDirectory: false, byteLength: 2 },
    ]);
    expect(await shared.names('z/notes/')).toEqual(['n.md']);

    expect((await own.list()).body).toEqual({ entries: [], more: 0, access: 'off' });
    letUseFiles();
    expect((await own.list()).body.access).toBe('files');
  });

  it('is searched by names, with the folders below', async () => {
    const { h, shared } = await setup();
    await shared.add('新年.png', 'x', { folder: '图/节日' });
    await shared.add('a.txt', '新年');
    const search = (q: string) =>
      h.json<FileSearch>(`${shared.base}/search?${new URLSearchParams({ q })}`);
    const { entries, more } = (await search(' 新年 ')).body;
    expect(entries.map((entry) => entry.path)).toEqual(['图/节日/新年.png']);
    expect(more).toBe(false);
    expect((await search(' ')).status).toBe(400);
  });

  it('tells how full its place is', async () => {
    const { h, shared } = await setup();
    await shared.add('a.txt', 'hello');
    const { body } = await h.json<FileUsage>(`${shared.base}/usage`);
    expect(body.byteLength).toBeGreaterThanOrEqual(5);
    expect(body.quotaBytes).toBeGreaterThan(5);
  });

  it('is only of a place that there is, and nothing leads out of it', async () => {
    const { h, own } = await setup();
    for (const id of ['none', 'ent_0123456789abcdef', '..%2Fshared']) {
      expect(await refusal(await h.request(`/api/files/${id}`)), id).toEqual({
        status: 404,
        body: { error: '对话接入不存在' },
      });
    }
    expect((await own.list('../shared')).status).toBe(403);
    expect((await own.open('../shared/a.txt')).status).toBe(403);
    expect((await own.add('a.txt', 'x', { folder: '..' })).status).toBe(403);
    expect((await own.remove('../shared')).status).toBe(403);
    expect((await own.remove('.')).status).toBe(400);
    expect(await own.list('没有')).toEqual({
      status: 404,
      body: { error: '工作区里已经没有它了' },
    });
  });
});

describe('an uploaded file', () => {
  it('replaces one of its name only when told to, and never a folder', async () => {
    const { h, own } = await setup();
    expect(await own.add('a.txt', 'one')).toEqual({
      status: 201,
      body: { path: 'a.txt', created: true },
    });
    await own.add('n.md', 'hi', { folder: 'notes' });
    const uploadId = await h.uploadFile('workspace_file', Buffer.from('two!'));
    const again = (existing: string) => own.add('a.txt', '', { uploadId, existing });
    expect(await again('refuse')).toEqual({ status: 409, body: { error: '已经有「a.txt」了' } });
    expect((await again('replace')).body).toEqual({ path: 'a.txt', created: false });
    expect(await own.text('a.txt')).toBe('two!');
    expect(await own.add('notes', 'x', { existing: 'replace' })).toEqual({
      status: 409,
      body: { error: '已经有叫「notes」的文件夹' },
    });
  });

  it('gets a number where its name is taken, unless the very same file is there', async () => {
    const { shared } = await setup();
    const add = async (name: string, content: string, folder = '') =>
      (await shared.add(name, content, { folder, existing: 'number' })).body;
    expect(await add('image.png', 'a')).toEqual({ path: 'image.png', created: true });
    expect(await add('image.png', 'b')).toEqual({ path: 'image (2).png', created: true });
    expect(await add('image.png', 'bc')).toEqual({ path: 'image (3).png', created: true });
    expect(await add('image.png', 'b')).toEqual({ path: 'image (2).png', created: false });
    expect(await add('.env', '1', 'a')).toEqual({ path: 'a/.env', created: true });
    expect(await add('.env', '2', 'a')).toEqual({ path: 'a/.env (2)', created: true });
    expect((await shared.names()).sort()).toEqual([
      'a',
      'image (2).png',
      'image (3).png',
      'image.png',
    ]);
  });

  it('gets a name of its own when several come at once', async () => {
    const { shared } = await setup();
    const added = await Promise.all(
      ['1', '2', '3', '3'].map((content) => shared.add('图.png', content, { existing: 'number' })),
    );
    expect(new Set(added.map(({ body }) => body.path)).size).toBe(3);
    expect(added.filter(({ body }) => body.created)).toHaveLength(3);
  });

  it('is refused when its name is no file name', async () => {
    const { own } = await setup();
    for (const name of ['', ' ', '..', 'a/b', 'a\\b', 'a\nb', '图'.repeat(86)]) {
      expect((await own.add(name, 'x')).status, name).toBe(400);
    }
    expect((await own.add(' か\u3099.txt ', 'x')).body.path).toBe('が.txt');
    expect((await own.add('empty', '')).body).toEqual({ path: 'empty', created: true });
  });
});

describe('the content of a file', () => {
  it('is shown where a browser can, and only saved otherwise', async () => {
    const { shared } = await setup();
    const picture = await pngBytes();
    await shared.add('新年.PNG', picture);
    const shown = await shared.open('新年.PNG');
    expect(Object.fromEntries(shown.headers)).toMatchObject({
      'content-type': 'image/png',
      'content-length': String(picture.length),
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-cache',
      'accept-ranges': 'bytes',
    });
    expect(savedName(shown)).toBe('新年.PNG');
    expect(Buffer.from(await shown.arrayBuffer())).toEqual(picture);

    const shownAs = async (name: string, more = '') => {
      await shared.add(name, '<b>hi</b>');
      const headers = await headersOf(await shared.open(name, {}, more));
      return [
        headers.get('content-type'),
        headers.get('content-disposition')?.split(';')[0],
        headers.get('content-security-policy'),
      ];
    };
    // Without `sandbox`, an SVG opened by itself runs its scripts as the console.
    const strict =
      "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox";
    expect(await shownAs('a.svg')).toEqual(['image/svg+xml', 'inline', strict]);
    expect(await shownAs('a.mp4')).toEqual(['video/mp4', 'inline', strict]);
    expect(await shownAs('a.pdf')).toEqual(['application/pdf', 'inline', "frame-ancestors 'self'"]);
    const saved = ['application/octet-stream', 'attachment', strict];
    for (const name of ['page.html', 'none', 'a.md']) expect(await shownAs(name)).toEqual(saved);
    expect(await shownAs('b.pdf', '&download=1')).toEqual(saved);
  });

  it('comes in the parts that a player asks for', async () => {
    const { h, shared } = await setup();
    await shared.add('a.mp4', '0123456789');
    const part = async (range: string, more: Record<string, string> = {}) => {
      const answer = await shared.open('a.mp4', { range, ...more });
      return [answer.status, answer.headers.get('content-range'), await answer.text()];
    };
    expect(await part('bytes=2-4')).toEqual([206, 'bytes 2-4/10', '234']);
    expect(await part('bytes=7-')).toEqual([206, 'bytes 7-9/10', '789']);
    expect(await part('bytes=-2')).toEqual([206, 'bytes 8-9/10', '89']);
    expect(await part('bytes=10-')).toEqual([416, 'bytes */10', '']);
    const etag = (await headersOf(await shared.open('a.mp4'))).get('etag') ?? '';
    expect(await part('bytes=2-4', { 'if-range': etag })).toEqual([206, 'bytes 2-4/10', '234']);
    expect(await part('bytes=2-4', { 'if-range': '"other"' })).toEqual([200, null, '0123456789']);

    const head = await h.request(`${shared.base}/content?path=a.mp4`, 'HEAD');
    expect([head.status, head.headers.get('content-length')]).toEqual([200, '10']);
    expect(await head.text()).toBe('');
  });

  it('is not sent again while it stays the same', async () => {
    const { shared } = await setup();
    await shared.add('a.txt', 'one');
    const etag = (await headersOf(await shared.open('a.txt'))).get('etag') ?? '';
    for (const known of [etag, `"other", W/${etag}`]) {
      const answer = await shared.open('a.txt', { 'if-none-match': known });
      expect([answer.status, answer.headers.get('etag')]).toEqual([304, etag]);
      expect(await answer.text()).toBe('');
    }
    await shared.add('a.txt', 'three', { existing: 'replace' });
    const other = await shared.open('a.txt', { 'if-none-match': etag });
    expect([other.status, await other.text()]).toEqual([200, 'three']);
  });

  it('is there for any file, also an empty one, and for no folder', async () => {
    const { shared } = await setup();
    await shared.save({ path: 'notes/empty.txt', text: '', modifiedAt: null });
    const empty = await shared.open('notes/empty.txt');
    expect([empty.status, empty.headers.get('content-length')]).toEqual([200, '0']);
    expect(await empty.text()).toBe('');
    expect(await refusal(await shared.open('notes'))).toEqual({
      status: 400,
      body: { error: '这是文件夹，不能打开' },
    });
    expect(await refusal(await shared.open('gone.txt'))).toEqual({
      status: 404,
      body: { error: '共享区域里已经没有它了' },
    });
  });

  it('is not read on when the browser has gone', async () => {
    let end = () => {};
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    const endless = () =>
      new ReadableStream({
        pull: (controller) => controller.enqueue(new Uint8Array(65_536)),
        cancel: () => end(),
      });
    const { h, shared } = await setup({
      sandboxAnswer: (route) =>
        route === '/rpc/file'
          ? new Response(endless(), {
              headers: { 'x-eku-file-size': '1000000000', 'x-eku-file-modified': '1' },
            })
          : undefined,
    });
    await shared.add('film.mp4', 'x');
    const login = await h.request('/api/auth/login', 'POST', { password: TEST_ADMIN_PASSWORD });
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
    const server = serve({ fetch: h.app.fetch, port: 0, hostname: '127.0.0.1' });
    try {
      await new Promise((resolve) => server.once('listening', resolve));
      const { port } = server.address() as AddressInfo;
      const browser = new AbortController();
      const answer = await fetch(`http://127.0.0.1:${port}${shared.base}/content?path=film.mp4`, {
        headers: { cookie },
        signal: browser.signal,
      });
      expect(answer.status).toBe(200);
      await answer.body?.getReader().read();
      browser.abort();
      await ended;
    } finally {
      server.close();
    }
  });
});

describe('a thumbnail', () => {
  it('is a small still of a picture', async () => {
    const { h, shared } = await setup();
    await shared.add('大.png', await solidPng(900, 600, [20, 90, 200]));
    await shared.add('broken.png', 'no picture');
    await shared.add('a.txt', 'x');
    const thumb = (path: string, size = '96') =>
      h.request(`${shared.base}/thumb?${new URLSearchParams({ path, size, v: '1' })}`);
    const small = await thumb('大.png');
    expect(small.headers.get('content-type')).toBe('image/jpeg');
    expect(small.headers.get('cache-control')).toBe('private, max-age=604800, immutable');
    expect(await sharp(Buffer.from(await small.arrayBuffer())).metadata()).toMatchObject({
      width: 96,
      height: 64,
    });
    expect((await thumb('大.png', '100')).status).toBe(400);
    expect((await thumb('broken.png')).status).toBe(422);
    expect((await thumb('a.txt')).status).toBe(400);
    expect((await thumb('gone.png')).status).toBe(404);
  });
});

describe('an archive', () => {
  it('has a folder with everything in it', async () => {
    const { shared } = await setup();
    await shared.add('a.txt', '1', { folder: '图' });
    await shared.add('猫.txt', '2', { folder: '图/动物' });
    await shared.post('folders', { path: '图/空' });
    const zip = await shared.archive('图');
    expect(zip.headers.get('content-type')).toBe('application/zip');
    expect(savedName(zip)).toBe('图.zip');
    expect(await unzip(zip)).toEqual({
      '图/': '',
      '图/a.txt': '1',
      '图/动物/': '',
      '图/动物/猫.txt': '2',
      '图/空/': '',
    });
  });

  it('has several files and folders, each once and under a name of its own', async () => {
    const { h, shared, own } = await setup();
    await shared.add('a.txt', '1');
    await shared.add('A.txt', '2', { folder: '图' });
    await shared.add('猫.txt', '3', { folder: '图/动物' });
    const zip = await shared.archive('a.txt', '图/A.txt', '图/动物', '图/动物/猫.txt');
    expect(savedName(zip)).toBe('共享区域.zip');
    expect(await unzip(zip)).toEqual({
      'a.txt': '1',
      'A (2).txt': '2',
      '动物/': '',
      '动物/猫.txt': '3',
    });

    await own.add('1.txt', '1');
    await own.add('2.txt', '2');
    const { chats } = (await h.json<{ chats: Array<{ name: string }> }>('/api/chats')).body;
    expect(savedName(await own.archive('1.txt', '2.txt'))).toBe(`${chats[0]?.name}.zip`);
    expect(await refusal(await own.archive('1.txt', 'gone'))).toEqual({
      status: 404,
      body: { error: '找不到「gone」' },
    });
    expect((await own.archive()).status).toBe(400);
  });

  it('does not end as a whole one when a file cannot be read', async () => {
    const { shared } = await setup({
      sandboxAnswer: (route) =>
        route === '/rpc/file' ? Response.json({ error: 'broken' }, { status: 500 }) : undefined,
    });
    await shared.add('a.txt', '1');
    await expect((await shared.archive('a.txt')).arrayBuffer()).rejects.toThrow();
  });
});

describe('a new folder', () => {
  it('is made where nothing has its name', async () => {
    const { shared } = await setup();
    const make = (path: string) => shared.post('folders', { path });
    expect(await make('图/ 节日 ')).toEqual({ status: 201, body: { path: '图/节日' } });
    expect(await make('图/节日')).toEqual({ status: 409, body: { error: '已经有「节日」了' } });
    expect((await make('')).status).toBe(400);
    expect((await make('图/a\\b')).status).toBe(400);
    expect(await shared.names('图')).toEqual(['节日']);
  });
});

describe('text', () => {
  it('is saved over the version that was opened, and over no other', async () => {
    const { shared } = await setup();
    const path = 'notes/a.md';
    const made = await shared.save({ path, text: '一', modifiedAt: null });
    const { modifiedAt } = made.body;
    expect(made).toEqual({ status: 200, body: { byteLength: 3, modifiedAt } });
    expect((await shared.list('notes')).body.entries[0]?.modifiedAt).toBe(modifiedAt);

    expect(await shared.save({ path, text: '二', modifiedAt: null })).toEqual({
      status: 409,
      body: { error: '已经有「a.md」了' },
    });
    expect(await shared.save({ path, text: '二', modifiedAt: 1 })).toEqual({
      status: 409,
      body: { error: '这个文件在你打开之后改过了' },
    });
    expect(await shared.text(path)).toBe('一');
    expect((await shared.save({ path, text: '二', modifiedAt })).status).toBe(200);
    expect(await shared.text(path)).toBe('二');
    expect((await shared.save({ path: 'gone.md', text: '二', modifiedAt })).status).toBe(404);
  });

  it('has at most 1 MB, and only characters that a file can hold', async () => {
    const { shared } = await setup();
    const save = async (text: string, path = 'a.md') =>
      (await shared.save({ path, text, modifiedAt: null })).status;
    expect(await save('图'.repeat(333_334))).toBe(413);
    expect(await save('\ud83d')).toBe(400);
    expect(await save('a\0b')).toBe(400);
    expect(await save('x', 'a\\b.md')).toBe(400);
    expect(await save('图'.repeat(333_333))).toBe(200);
  });
});

describe('a new name', () => {
  it('is given to a file or folder, unless another has it', async () => {
    const { shared } = await setup();
    await shared.add('a.txt', '1', { folder: 'notes' });
    await shared.add('b.txt', '2', { folder: 'notes' });
    const rename = (path: string, name: string) => shared.post('rename', { path, name });
    expect(await rename('notes/a.txt', '新.txt')).toEqual({
      status: 200,
      body: { path: 'notes/新.txt' },
    });
    expect(await rename('notes/新.txt', 'b.txt')).toEqual({
      status: 409,
      body: { error: '已经有同名的文件或文件夹了' },
    });
    expect((await rename('notes', 'n')).body).toEqual({ path: 'n' });
    expect((await rename('n/b.txt', '../b.txt')).status).toBe(400);
    expect((await rename('gone', 'x')).status).toBe(404);
    expect(await shared.names('n')).toEqual(['b.txt', '新.txt']);
  });
});

describe('moving and copying', () => {
  it('goes between places, with a number where a name is taken', async () => {
    const { entityId, shared, own } = await setup();
    await shared.add('a.txt', 'shared');
    await shared.add('b.txt', 'b', { folder: '图' });
    await own.add('a.txt', 'own', { folder: 'in' });
    // One inside a chosen folder goes with it.
    expect(await shared.transfer('copy', ['图', 'a.txt', '图/b.txt'], entityId, 'in')).toEqual({
      status: 200,
      body: { paths: ['in/图', 'in/a (2).txt', 'in/图/b.txt'], skipped: 0 },
    });
    expect(await own.text('in/a (2).txt')).toBe('shared');
    expect(await own.text('in/a.txt')).toBe('own');
    expect(await own.text('in/图/b.txt')).toBe('b');

    expect((await own.transfer('move', ['in/图'], 'shared', '')).body.paths).toEqual(['图 (2)']);
    expect((await own.list('in/图')).status).toBe(404);
    expect(await shared.text('图 (2)/b.txt')).toBe('b');
  });

  it('leaves what is there already, and puts no folder into itself', async () => {
    const { shared } = await setup();
    await shared.add('b.txt', 'b', { folder: '图/旧' });
    const go = async (action: string, path: string, folder: string) =>
      (await shared.transfer(action, [path], 'shared', folder)).body;
    expect(await go('move', '图/旧', '图')).toEqual({ paths: ['图/旧'], skipped: 0 });
    expect(await go('copy', '图/旧/b.txt', '图/旧')).toEqual({
      paths: ['图/旧/b (2).txt'],
      skipped: 0,
    });
    expect(await go('move', '图', '图/旧')).toEqual({
      error: '「图」没有移动：不能放进它自己里面',
    });
    expect(await go('copy', '图', '图')).toEqual({ error: '「图」没有复制：不能放进它自己里面' });
  });

  it('tells which one failed, and that those before it are done', async () => {
    const { entityId, shared, own } = await setup();
    await shared.add('a.txt', '1');
    await shared.add('c.txt', '3');
    const paths = ['a.txt', 'b.txt', 'c.txt'];
    expect(await shared.transfer('move', paths, entityId, '')).toEqual({
      status: 404,
      body: { error: '「b.txt」没有移动：共享区域里已经没有它了。前面 1 项已经移动了' },
    });
    expect(await shared.names()).toEqual(['c.txt']);
    expect(await own.names()).toEqual(['a.txt']);
    expect((await shared.transfer('copy', ['c.txt'], 'ent_none', '')).status).toBe(404);
  });
});

describe('deleting', () => {
  it('takes a folder with everything in it, and tells which one failed', async () => {
    const { own } = await setup();
    await own.add('a.txt', '1', { folder: 'notes' });
    await own.add('b.txt', '2');
    await own.add('c.txt', '3');
    expect((await own.remove('notes', 'notes/a.txt', 'b.txt')).status).toBe(204);
    expect(await own.names()).toEqual(['c.txt']);
    expect(await refusal(await own.remove('c.txt', 'b.txt'))).toEqual({
      status: 404,
      body: { error: '「b.txt」没有删除：工作区里已经没有它了。前面 1 项已经删除了' },
    });
    expect((await own.remove()).status).toBe(400);
  });
});

describe('a sandbox that cannot do it', () => {
  it('does not answer, or is of another version', async () => {
    const down = await setup({ sandboxDown: true });
    expect(await down.own.list()).toEqual({
      status: 500,
      body: { error: '连不上沙盒，工作区暂时不能用' },
    });
    expect(await refusal(await down.shared.remove('a.txt'))).toEqual({
      status: 500,
      body: { error: '「a.txt」没有删除：连不上沙盒，共享区域暂时不能用' },
    });

    const old = await setup({
      sandboxAnswer: (route) =>
        route === '/rpc/stat'
          ? new Response('404 Not Found', { status: 404 })
          : Response.json({ error: 'invalid request: entityId' }, { status: 400 }),
    });
    const outdated = { error: '沙盒的版本和程序不一样，更新沙盒以后才能管理文件' };
    expect(await old.shared.list()).toEqual({ status: 500, body: outdated });
    expect(await old.shared.add('a.txt', 'x')).toEqual({ status: 500, body: outdated });
  });

  it('has no room left in the place the files go to', async () => {
    const { entityId, shared } = await setup({
      sandboxAnswer: (route) =>
        route === '/rpc/transfer' ? Response.json({ error: 'full' }, { status: 507 }) : undefined,
    });
    await shared.add('a.txt', '1');
    expect(await shared.transfer('copy', ['a.txt'], entityId, '')).toEqual({
      status: 507,
      body: { error: '「a.txt」没有复制：工作区满了，先删掉一些文件' },
    });
  });
});

describe("files with the owner's messages", () => {
  it('go only where the character can use them', async () => {
    const { h, entityId, letUseFiles } = await setup();
    const say = (text: string, files: string[]) =>
      h.json<{ text: string }>(`/api/entities/${entityId}/owner-messages`, 'POST', { text, files });
    expect((await say('发这张', ['/shared/新年.png'])).status).toBe(409);
    letUseFiles();
    expect((await say('发这张', ['/shared/新年.png', 'a/b.txt'])).body.text).toBe(
      '发这张\n\n附件，路径如下：\n/shared/新年.png\na/b.txt',
    );
    expect((await say('', ['新年.png'])).status).toBe(201);
    expect((await say(' ', [])).status).toBe(400);
    expect((await say('看', ['a\nb'])).status).toBe(400);
  });

  it('are shown as they were sent, also after they are changed or gone', async () => {
    const { h, entityId, shared, own, letUseFiles } = await setup();
    letUseFiles();
    const picture = await solidPng(8, 8, [1, 2, 3]);
    await shared.add('新年.png', picture);
    await own.add('说明.txt', '元旦发', { folder: 'a' });
    await own.add('空.txt', '');
    await h.json(`/api/entities/${entityId}/owner-messages`, 'POST', {
      text: '发这些',
      files: ['/shared/新年.png', 'a/说明.txt', '空.txt', '没有.png'],
    });
    const sent = async () => {
      const { body } = await h.json<TranscriptPage>(`/api/transcript?entityId=${entityId}`);
      const steps = body.items.flatMap((item) => item.steps);
      return steps.find((step) => step.kind === 'input')?.files ?? {};
    };
    await expect
      .poll(async () => Object.keys(await sent()))
      .toEqual(['/shared/新年.png', 'a/说明.txt']);

    await shared.add('新年.png', await solidPng(8, 8, [200, 30, 30]), { existing: 'replace' });
    await own.remove('a');
    const bytesOf = async (path: string) => {
      const file = (await sent())[path];
      expect(file).toMatchObject({ available: true, url: null });
      const answer = await h.request(`/api/media/${file?.contentId}/file`);
      return Buffer.from(await answer.arrayBuffer());
    };
    expect(await bytesOf('/shared/新年.png')).toEqual(picture);
    expect((await bytesOf('a/说明.txt')).toString()).toBe('元旦发');
  });
});
