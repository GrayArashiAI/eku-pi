import type { WorkspaceFolder } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { personas } from '../db/schema.js';
import { addGroupEntity, loggedIn, pngBytes, seedChat } from '../test-harness/api-fixture.js';

async function workspace(opts: Parameters<typeof loggedIn>[0] = {}) {
  const h = await loggedIn(opts);
  const chat = await seedChat(h);
  const { entityId } = await addGroupEntity(h, chat, 'G1');
  const base = `/api/entities/${entityId}/workspace`;
  const at = (path: string) => `${base}?path=${encodeURIComponent(path)}`;
  const add = async (
    name: string,
    bytes: Buffer,
    { folder = '', existing = 'refuse', uploadId = '' } = {},
  ) =>
    h.json(`${base}/files`, 'POST', {
      uploadId: uploadId || (await h.uploadFile('workspace_file', bytes)),
      folder,
      name,
      existing,
    });
  return {
    h,
    entityId,
    personaId: chat.personaId,
    add,
    list: async (path = '') => h.json<WorkspaceFolder>(at(path)),
    open: (path: string) => h.request(`${base}/file?path=${encodeURIComponent(path)}`),
    remove: async (path: string) => (await h.request(at(path), 'DELETE')).status,
  };
}

describe("a chat's workspace", () => {
  it('takes files, shows them with the folders first and gives them back', async () => {
    const w = await workspace();
    expect(await w.list()).toEqual({
      status: 200,
      body: { entries: [], more: 0, access: 'off' },
    });

    const picture = await pngBytes();
    expect(await w.add('新年.png', picture)).toEqual({
      status: 201,
      body: { path: '新年.png' },
    });
    await w.add('page.html', Buffer.from('<b>hi</b>'));
    // As she writes it: a leading slash would be the root of the sandbox for her.
    expect((await w.add('n.md', Buffer.from('hi'), { folder: '/z/notes' })).body.path).toBe(
      'z/notes/n.md',
    );
    const { entries } = (await w.list()).body;
    expect(entries.map((e) => [e.name, e.byteLength])).toEqual([
      ['z', null],
      ['page.html', 9],
      ['新年.png', picture.length],
    ]);
    expect((await w.list('z/notes')).body.entries.map((e) => e.name)).toEqual(['n.md']);

    const shown = await w.open('新年.png');
    expect(shown.headers.get('content-type')).toBe('image/png');
    expect(shown.headers.get('content-disposition')).toBeNull();
    expect(Buffer.from(await shown.arrayBuffer())).toEqual(picture);
    const page = await w.open('page.html');
    expect(page.headers.get('content-type')).toBe('application/octet-stream');
    expect(page.headers.get('content-disposition')).toContain('page.html');
    expect(page.headers.get('content-security-policy')).toBe("default-src 'none'");
  });

  it('replaces a file only when told to, and never a folder', async () => {
    const w = await workspace();
    await w.add('a.txt', Buffer.from('one'));
    await w.add('n.md', Buffer.from('hi'), { folder: 'notes' });
    const uploadId = await w.h.uploadFile('workspace_file', Buffer.from('two!'));
    const again = (existing: string) => w.add('a.txt', Buffer.alloc(0), { uploadId, existing });
    expect(await again('refuse')).toEqual({ status: 409, body: { error: '已经有「a.txt」了' } });
    expect((await again('replace')).status).toBe(201);
    expect(await (await w.open('a.txt')).text()).toBe('two!');
    expect((await w.add('notes', Buffer.from('x'), { existing: 'replace' })).status).toBe(409);
  });

  it('gives a file whose name is taken a number', async () => {
    const w = await workspace();
    const add = async (name: string, folder = '') =>
      (await w.add(name, Buffer.from('x'), { folder, existing: 'number' })).body.path;
    expect(await add('image.png')).toBe('image.png');
    expect(await add('image.png')).toBe('image (2).png');
    expect(await add('image.png')).toBe('image (3).png');
    expect(await add('.env', 'a')).toBe('a/.env');
    expect(await add('.env', 'a')).toBe('a/.env (2)');
  });

  it('refuses names that are no file names, and empty files', async () => {
    const w = await workspace();
    for (const name of ['', ' ', '..', 'a/b', 'a\\b', 'a\nb', '图'.repeat(86)]) {
      expect((await w.add(name, Buffer.from('x'))).status, name).toBe(400);
    }
    expect((await w.add(' か\u3099.txt ', Buffer.from('x'))).body.path).toBe('が.txt');
    expect((await w.add('empty', Buffer.alloc(0))).status).toBe(400);
  });

  it('deletes, and stays inside', async () => {
    const w = await workspace();
    await w.add('a.txt', Buffer.from('one'));
    expect(await w.remove('a.txt')).toBe(204);
    expect(await w.remove('a.txt')).toBe(404);
    expect(await w.remove('.')).toBe(400);
    expect(await w.remove('../other')).toBe(403);
    expect((await w.list('../other')).status).toBe(403);
    expect((await w.open('gone.txt')).status).toBe(404);
    expect((await w.h.request('/api/entities/none/workspace')).status).toBe(404);
  });

  it("says whether the chat's character may use it", async () => {
    const w = await workspace();
    w.h.handle.db
      .update(personas)
      .set({
        capabilitiesJson: JSON.stringify({ workspace: 'files' }),
      })
      .where(eq(personas.id, w.personaId))
      .run();
    expect((await w.list()).body.access).toBe('files');
  });

  it("goes with the owner's messages only where the character may use it", async () => {
    const w = await workspace();
    const say = (body: unknown) =>
      w.h.json<{ text: string; error: string }>(
        `/api/entities/${w.entityId}/owner-messages`,
        'POST',
        body,
      );
    expect((await say({ text: '发这张', files: ['新年.png'] })).status).toBe(409);
    w.h.handle.db
      .update(personas)
      .set({ capabilitiesJson: JSON.stringify({ workspace: 'files' }) })
      .where(eq(personas.id, w.personaId))
      .run();
    expect((await say({ text: '发这张', files: ['新年.png', 'a/b.txt'] })).body.text).toBe(
      '发这张\n\n附件，在工作区里：\n新年.png\na/b.txt',
    );
    expect((await say({ text: '', files: ['新年.png'] })).status).toBe(201);
    expect((await say({ text: ' ', files: [] })).status).toBe(400);
    expect((await say({ text: '看', files: ['a\nb'] })).status).toBe(400);
  });

  it('says so when the sandbox does not answer', async () => {
    const w = await workspace({ sandboxDown: true });
    expect(await w.list()).toEqual({
      status: 500,
      body: { error: '连不上沙盒，工作区暂时不能用' },
    });
  });
});
