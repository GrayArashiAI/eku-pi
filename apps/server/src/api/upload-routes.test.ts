import { describe, expect, it } from 'vitest';
import { harness, loggedIn, pngBytes } from '../test-harness/api-fixture.js';
import { UPLOAD_CHUNK_BYTES } from '../uploads/upload-store.js';

const FILE = { purpose: 'sticker', name: 'a.png', size: 10, lastModified: 0 };

describe('uploads', () => {
  it('fit a proxy that takes 1 MiB', () => {
    expect(UPLOAD_CHUNK_BYTES).toBeLessThan(1024 * 1024);
  });

  it('need a login', async () => {
    const h = await harness();
    expect((await h.request('/api/uploads', 'POST', FILE)).status).toBe(401);
  });

  it('are refused by size before any of the file is sent', async () => {
    const h = await loggedIn();
    const open = (purpose: string, size: number) =>
      h.json('/api/uploads', 'POST', { ...FILE, purpose, size });
    expect(await open('sticker', 20_000_001)).toEqual({
      status: 413,
      body: { error: '文件不能超过 20 MB' },
    });
    expect((await open('sticker_pack', 20_000_001)).status).toBe(200);
  });

  it('take no more than the size of a piece, and say when a file is gone', async () => {
    const h = await loggedIn();
    const { body } = await h.json<{ id: string }>('/api/uploads', 'POST', FILE);
    const put = (id: string, index: string, length: number) =>
      h.request(`/api/uploads/${id}/chunks/${index}`, 'PUT', undefined, {
        'content-length': String(length),
      });
    expect((await put(body.id, '0', 11)).status).toBe(413);
    expect((await put(body.id, '1', 10)).status).toBe(400);
    expect((await put(body.id, 'x', 10)).status).toBe(404);
    expect((await h.request(`/api/uploads/${body.id}`, 'DELETE')).status).toBe(204);
    expect((await put(body.id, '0', 10)).status).toBe(410);
  });

  it('give the same sticker to a request made twice, and stay for another code', async () => {
    const h = await loggedIn();
    const pack = await h.json<{ id: string }>('/api/sticker-packs', 'POST', {
      name: '常用',
      description: '测试用',
    });
    const add = (uploadId: string, shortCode: string) =>
      h.json<{ id: string }>(`/api/sticker-packs/${pack.body.id}/stickers`, 'POST', {
        shortCode,
        description: '挥手',
        uploadId,
      });
    const first = await h.uploadFile('sticker', await pngBytes(1));
    const added = await add(first, 'wave');
    expect(added.status).toBe(201);
    expect(await add(first, 'wave')).toEqual(added);

    const second = await h.uploadFile('sticker', await pngBytes(2));
    expect((await add(second, 'wave')).status).toBe(409);
    expect((await add(second, 'wave-2')).status).toBe(201);
    expect((await add(second, 'wave-3')).status).toBe(410);
  });
});
