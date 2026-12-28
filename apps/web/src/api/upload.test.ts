import { describe, expect, it } from 'vitest';
import { ApiError } from './client.js';
import { type UploadProgress, type UploadTransport, uploadFile } from './upload.js';

const PIECE = 10;
const url = '/api/sticker-packs/import';

/** A server in memory, whose time passes only while the upload waits. */
class FakeServer implements UploadTransport {
  opened: unknown[] = [];
  asked: unknown[] = [];
  deleted: string[] = [];
  sent: number[] = [];
  waits: number[] = [];
  received: number[] = [];
  mostAtOnce = 0;
  time = 0;

  private atOnce = 0;

  /** What happens to the request before it gets through; throwing fails it. */
  onPiece: (index: number, signal: AbortSignal) => void | Promise<void> = () => {};
  onOpen: () => void = () => {};
  answer: () => { status: number; body: unknown } = () => ({ status: 201, body: { id: 'made' } });

  async send(to: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
    if (init.method === 'DELETE') {
      this.deleted.push(to);
      return { status: 204, body: undefined };
    }
    const body: unknown = JSON.parse(String(init.body));
    if (to === '/api/uploads') {
      this.onOpen();
      this.opened.push(body);
      const id = `up${this.opened.length}`;
      return { status: 200, body: { id, chunkBytes: PIECE, received: this.received } };
    }
    expect(to).toBe(url);
    this.asked.push(body);
    return this.answer();
  }

  async putPiece(
    to: string,
    piece: Blob,
    { signal, onSent }: { signal: AbortSignal; onSent: (bytes: number) => void },
  ): Promise<void> {
    const index = Number(to.split('/').at(-1));
    this.atOnce += 1;
    this.mostAtOnce = Math.max(this.mostAtOnce, this.atOnce);
    try {
      onSent(Math.ceil(piece.size / 2));
      await Promise.resolve();
      await this.onPiece(index, signal);
      this.sent.push(index);
    } finally {
      this.atOnce -= 1;
    }
  }

  async sleep(ms: number, signal: AbortSignal): Promise<void> {
    this.waits.push(ms);
    this.time += ms;
    await Promise.resolve();
    signal.throwIfAborted();
  }

  now(): number {
    return this.time;
  }
}

function start(server: FakeServer, size = 45) {
  const seen: UploadProgress[] = [];
  const controller = new AbortController();
  const file = new File([new Uint8Array(size)], '表情.zip', { lastModified: 7 });
  const result = uploadFile<{ id: string }>(
    {
      file,
      purpose: 'sticker_pack',
      url,
      fields: { note: '备注' },
      signal: controller.signal,
      onProgress: (p) => seen.push(p),
    },
    server,
  );
  return { result, seen, controller };
}

const lost = () => {
  throw new TypeError('Failed to fetch');
};

describe('uploadFile', () => {
  it('sends every piece, a few at a time, then asks for the work', async () => {
    const server = new FakeServer();
    const { result, seen } = start(server);
    expect(await result).toEqual({ id: 'made' });
    expect(server.opened).toEqual([
      { purpose: 'sticker_pack', name: '表情.zip', size: 45, lastModified: 7 },
    ]);
    expect(server.sent.toSorted()).toEqual([0, 1, 2, 3, 4]);
    expect(server.mostAtOnce).toBe(3);
    expect(server.asked).toEqual([{ note: '备注', uploadId: 'up1' }]);
    expect(server.waits).toEqual([]);
    expect(server.deleted).toEqual([]);
    expect(seen[0]).toEqual({ phase: 'sending', sent: 0, total: 45 });
    expect(seen.at(-1)).toEqual({ phase: 'working', sent: 45, total: 45 });
  });

  it('leaves out what the server has already', async () => {
    const server = new FakeServer();
    server.received = [0, 1, 4];
    const { result, seen } = start(server);
    await result;
    expect(server.sent.toSorted()).toEqual([2, 3]);
    expect(seen[0]).toEqual({ phase: 'sending', sent: 25, total: 45 });
  });

  it('sends a lost piece again, waiting longer each time, and never takes the bar back', async () => {
    const server = new FakeServer();
    let failures = 0;
    server.onPiece = (index) => {
      if (index === 1 && failures < 6) {
        failures += 1;
        lost();
      }
    };
    const { result, seen } = start(server);
    await result;
    expect(server.waits).toEqual([1000, 2000, 4000, 8000, 15_000, 15_000]);
    expect(server.sent.toSorted()).toEqual([0, 1, 2, 3, 4]);
    expect(seen.some((p) => p.phase === 'retrying')).toBe(true);
    expect(seen.map((p) => p.sent)).toEqual(seen.map((p) => p.sent).toSorted((a, b) => a - b));
  });

  it('waits out a proxy that cannot reach the server', async () => {
    const server = new FakeServer();
    let first = true;
    server.onOpen = () => {
      if (!first) return;
      first = false;
      throw new ApiError(502, '请求失败 (502)', []);
    };
    const { result } = start(server);
    await result;
    expect(server.waits).toEqual([1000]);
  });

  it('gives up when the connection stays away', async () => {
    const server = new FakeServer();
    server.onPiece = lost;
    const { result } = start(server);
    await expect(result).rejects.toThrow('一直连不上服务器');
    expect(server.time).toBeGreaterThanOrEqual(600_000);
    // The pieces stay on the server for the next try.
    expect(server.deleted).toEqual([]);
  });

  it('stops at once when the server refuses a piece', async () => {
    const server = new FakeServer();
    server.onPiece = (index) => {
      if (index === 0) throw new ApiError(413, '请求太大', []);
    };
    const { result } = start(server, 1000);
    await expect(result).rejects.toThrow('请求太大');
    expect(server.waits).toEqual([]);
    await Promise.resolve();
    expect(server.sent.length).toBeLessThan(10);
  });

  it('starts over once when the server has forgotten the upload', async () => {
    const server = new FakeServer();
    server.answer = () => {
      if (server.asked.length === 1) throw new ApiError(410, '上传的文件已经不在了', []);
      return { status: 201, body: { id: 'second' } };
    };
    expect(await start(server).result).toEqual({ id: 'second' });
    expect(server.asked).toEqual([
      { note: '备注', uploadId: 'up1' },
      { note: '备注', uploadId: 'up2' },
    ]);

    const forgetful = new FakeServer();
    forgetful.answer = () => {
      throw new ApiError(410, '上传的文件已经不在了', []);
    };
    await expect(start(forgetful).result).rejects.toThrow('上传的文件已经不在了');
    expect(forgetful.opened).toHaveLength(2);
  });

  it('asks again while the server is still at work, and after a lost answer', async () => {
    const server = new FakeServer();
    server.answer = () => {
      if (server.asked.length === 1) return { status: 202, body: { pending: true } };
      if (server.asked.length === 2) return lost();
      return { status: 201, body: { id: 'made' } };
    };
    const { result, seen } = start(server);
    expect(await result).toEqual({ id: 'made' });
    expect(server.asked).toHaveLength(3);
    expect(new Set(server.asked.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(seen.slice(-3).map((p) => p.phase)).toEqual(['working', 'working', 'retrying']);
  });

  it('keeps the file when the work fails', async () => {
    const server = new FakeServer();
    server.answer = () => {
      throw new ApiError(400, '压缩包里没有 pack.json', []);
    };
    await expect(start(server).result).rejects.toThrow('压缩包里没有 pack.json');
    expect(server.asked).toHaveLength(1);
    expect(server.deleted).toEqual([]);
  });

  it('removes the pieces of a cancelled upload', async () => {
    const server = new FakeServer();
    const { result, controller } = start(server);
    server.onPiece = (_index, signal) => {
      controller.abort();
      signal.throwIfAborted();
    };
    await expect(result).rejects.toThrow();
    expect(server.asked).toEqual([]);
    expect(server.deleted).toEqual(['/api/uploads/up1']);
  });
});
