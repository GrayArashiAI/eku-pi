import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  SANDBOX_VERSION_HEADER,
  type SandboxBashResponse,
  type SandboxFindResponse,
  type SandboxListResponse,
} from '@eku-pi/shared';
import { type ServerType, serve } from '@hono/node-server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadSandboxConfig, readMemoryLimit } from './config.js';
import { isInsideDir } from './fs-ops.js';
import {
  type BashRunner,
  type BashRunRequest,
  BrowserError,
  createSandboxApp,
  createUnavailableRunner,
  type IsolationStatus,
  type PageBrowser,
  WorkspaceUsage,
} from './server.js';

const ENT_A = 'ent_aaaaaaaaaaaaaaaa';
const ENT_B = 'ent_bbbbbbbbbbbbbbbb';
const TOKEN = 'test-sandbox-secret';
const AVAILABLE: IsolationStatus = {
  available: true,
  reason: null,
  landlockAbi: 6,
  tcpPorts: true,
  signalScope: true,
};
const OK_RESPONSE: SandboxBashResponse = {
  exitCode: 0,
  signal: null,
  output: 'ok\n',
  timedOut: false,
  truncated: false,
  killedReason: null,
};

class FakeRunner implements BashRunner {
  readonly isolation = AVAILABLE;
  readonly calls: { req: BashRunRequest; signal: AbortSignal }[] = [];
  impl: (req: BashRunRequest) => Promise<SandboxBashResponse> = async () => OK_RESPONSE;

  run(req: BashRunRequest, signal: AbortSignal): Promise<SandboxBashResponse> {
    this.calls.push({ req, signal });
    return this.impl(req);
  }
}

/** Disk space the quota charges for one entry, mirroring entryCharge in fs-ops. */
function charge(file: string): number {
  const stat = fs.lstatSync(file);
  return Math.max(stat.isFile() ? stat.size : 0, stat.blocks * 512);
}

/** Root bypasses file modes, so checks that rely on an unreadable directory cannot run as root. */
const modesApply = process.platform !== 'win32' && process.getuid?.() !== 0;

function canSymlink(dir: string): boolean {
  const probe = path.join(dir, '.symlink-probe');
  try {
    fs.symlinkSync(dir, probe, 'dir');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

describe('sandbox daemon', () => {
  let root: string;
  let runner: FakeRunner;
  let usage: WorkspaceUsage;
  let app: ReturnType<typeof createSandboxApp>;

  const bashBody = (extra: Record<string, unknown> = {}) => ({
    entityId: ENT_A,
    command: 'echo ok',
    timeoutMs: 5000,
    maxOutputBytes: 65_536,
    ...extra,
  });

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'eku-sandbox-')));
    runner = new FakeRunner();
    usage = new WorkspaceUsage({ quotaBytes: 100_000, maxEntries: 50 });
    app = createSandboxApp({
      workspacesRoot: root,
      authToken: TOKEN,
      runner,
      maxReadBytes: 64,
      workspaceUsage: usage,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const rpc = (endpoint: string, body: unknown, auth = `Bearer ${TOKEN}`) =>
    app.request(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: auth },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  it('rejects unauthenticated requests', async () => {
    const res = await rpc(
      '/rpc/read',
      { entityId: ENT_A, path: 'a.txt', encoding: 'utf8' },
      'Bearer wrong',
    );
    expect(res.status).toBe(401);
  });

  it('reports isolation on /health', async () => {
    const res = await app.request('/health');
    // Servers up to 0.1.6 refuse a body with anything else in it.
    expect(await res.json()).toEqual({ ok: true, isolation: AVAILABLE });
    expect(res.headers.get(SANDBOX_VERSION_HEADER)).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('reads and writes inside the entity workspace and keeps entities apart', async () => {
    const w = await rpc('/rpc/write', {
      entityId: ENT_A,
      path: 'notes/hello.txt',
      data: '你好，测试消息',
      encoding: 'utf8',
    });
    expect(w.status).toBe(200);

    for (const p of [
      `/workspaces/${ENT_A}/notes/hello.txt`,
      `D:\\workspaces\\${ENT_A}\\notes\\hello.txt`,
    ]) {
      const r = await rpc('/rpc/read', { entityId: ENT_A, path: p, encoding: 'utf8' });
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({
        data: '你好，测试消息',
        byteLength: Buffer.byteLength('你好，测试消息'),
        mimeType: null,
      });
    }

    const other = await rpc('/rpc/read', {
      entityId: ENT_B,
      path: 'notes/hello.txt',
      encoding: 'utf8',
    });
    expect(other.status).toBe(404);
  });

  it.each([
    ['../../etc/passwd'],
    [`../${ENT_B}/x`],
    ['/etc/passwd'],
    [`/workspaces/${ENT_B}/x`],
    ['/workspaces'],
    ['C:relative'],
  ])('rejects %s', async (p) => {
    const read = await rpc('/rpc/read', { entityId: ENT_A, path: p, encoding: 'utf8' });
    expect(read.status).toBe(403);
    expect((await rpc('/rpc/list', { entityId: ENT_A, path: p })).status).toBe(403);
  });

  it('rejects reads and listings through symlinks that leave the workspace', async () => {
    fs.mkdirSync(path.join(root, ENT_A));
    if (!canSymlink(path.join(root, ENT_A))) return;
    fs.mkdirSync(path.join(root, ENT_B));
    fs.writeFileSync(path.join(root, ENT_B, 'secret'), 'TOP_SECRET');
    fs.symlinkSync(path.join(root, ENT_B, 'secret'), path.join(root, ENT_A, 'leaf'), 'file');
    fs.symlinkSync(path.join(root, ENT_B), path.join(root, ENT_A, 'dir'), 'dir');
    for (const p of ['leaf', 'dir/secret']) {
      const res = await rpc('/rpc/read', { entityId: ENT_A, path: p, encoding: 'utf8' });
      expect(res.status).toBe(403);
    }
    fs.mkdirSync(path.join(root, ENT_B, 'inner'));
    for (const p of ['dir', 'dir/inner']) {
      expect((await rpc('/rpc/list', { entityId: ENT_A, path: p })).status).toBe(403);
    }
  });

  it('rejects a write through a dangling symlink', async () => {
    fs.mkdirSync(path.join(root, ENT_A));
    if (!canSymlink(path.join(root, ENT_A))) return;
    fs.mkdirSync(path.join(root, ENT_B));
    const planted = path.join(root, ENT_B, 'planted.txt');
    fs.symlinkSync(planted, path.join(root, ENT_A, 'link'), 'file');
    const res = await rpc('/rpc/write', {
      entityId: ENT_A,
      path: 'link',
      data: 'x',
      encoding: 'utf8',
    });
    expect(res.status).toBe(403);
    expect(fs.existsSync(planted)).toBe(false);
  });

  it('follows a symlinked directory that stays inside the workspace', async () => {
    const ws = path.join(root, ENT_A);
    fs.mkdirSync(path.join(ws, 'real'), { recursive: true });
    if (!canSymlink(ws)) return;
    fs.writeFileSync(path.join(ws, 'real', 'f.txt'), 'inside');
    fs.symlinkSync(path.join(ws, 'real'), path.join(ws, 'alias'), 'dir');
    const res = await rpc('/rpc/read', { entityId: ENT_A, path: 'alias/f.txt', encoding: 'utf8' });
    expect(res.status).toBe(200);
  });

  it('caps reads and sniffs the mime type from the header', async () => {
    const ws = path.join(root, ENT_A);
    fs.mkdirSync(ws);
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(32),
    ]);
    fs.writeFileSync(path.join(ws, 'img.bin'), png);
    fs.writeFileSync(path.join(ws, 'big.txt'), 'x'.repeat(65));
    const img = await rpc('/rpc/read', { entityId: ENT_A, path: 'img.bin', encoding: 'base64' });
    expect(await img.json()).toMatchObject({ mimeType: 'image/png', byteLength: 40 });
    const big = await rpc('/rpc/read', { entityId: ENT_A, path: 'big.txt', encoding: 'utf8' });
    expect(big.status).toBe(413);
    const dir = await rpc('/rpc/read', { entityId: ENT_A, path: '.', encoding: 'utf8' });
    expect(dir.status).toBe(400);
  });

  it('lists a directory by name, hidden entries included', async () => {
    const list = async (p: string) => {
      const res = await rpc('/rpc/list', { entityId: ENT_A, path: p });
      return { status: res.status, body: (await res.json()) as SandboxListResponse };
    };
    expect(await list('.')).toEqual({ status: 200, body: { entries: [], more: 0 } });

    const ws = path.join(root, ENT_A);
    fs.mkdirSync(path.join(ws, 'notes', 'deep'), { recursive: true });
    for (const name of ['b.txt', 'a.txt', '.hidden', '故事.md']) {
      fs.writeFileSync(path.join(ws, name), name);
    }
    fs.writeFileSync(path.join(ws, 'notes', 'n.md'), '');
    const at = new Date('2026-01-02T03:04:05Z');
    for (const name of fs.readdirSync(ws)) fs.utimesSync(path.join(ws, name), at, at);
    const file = (name: string, byteLength: number) => ({
      name,
      isDirectory: false,
      byteLength,
      modifiedAt: at.getTime(),
    });
    const listed = {
      status: 200,
      body: {
        entries: [
          file('.hidden', 7),
          file('a.txt', 5),
          file('b.txt', 5),
          { name: 'notes', isDirectory: true, byteLength: null, modifiedAt: at.getTime() },
          file('故事.md', 9),
        ],
        more: 0,
      },
    };
    for (const p of ['.', `/workspaces/${ENT_A}`, `D:\\workspaces\\${ENT_A}`]) {
      expect(await list(p)).toEqual(listed);
    }
    expect((await list('notes/')).body.entries.map((e) => e.name)).toEqual(['deep', 'n.md']);
    expect((await list('a.txt')).status).toBe(400);
    expect((await list('missing')).status).toBe(404);
  });

  it('cuts a long listing and counts the rest', async () => {
    const ws = path.join(root, ENT_A);
    fs.mkdirSync(ws);
    for (let i = 0; i < 503; i++) fs.mkdirSync(path.join(ws, `d${1000 + i}`));
    const res = await rpc('/rpc/list', { entityId: ENT_A, path: '.' });
    const { entries, more } = (await res.json()) as SandboxListResponse;
    expect(entries).toHaveLength(500);
    expect(entries.at(-1)).toMatchObject({ name: 'd1499', isDirectory: true });
    expect(more).toBe(3);
  });

  it('deletes a file or a whole directory, but nothing outside and not the workspace', async () => {
    const remove = async (p: string) =>
      (await rpc('/rpc/remove', { entityId: ENT_A, path: p })).status;
    const ws = path.join(root, ENT_A);
    fs.mkdirSync(path.join(ws, 'notes', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'notes', 'n.md'), '');
    fs.writeFileSync(path.join(ws, 'a.txt'), '');
    fs.mkdirSync(path.join(root, ENT_B));
    fs.writeFileSync(path.join(root, ENT_B, 'b.txt'), '');

    expect(await remove('a.txt')).toBe(200);
    expect(await remove('a.txt')).toBe(404);
    expect(await remove(`/workspaces/${ENT_A}/notes/`)).toBe(200);
    expect(fs.readdirSync(ws)).toEqual([]);
    for (const p of ['.', './', 'x/..', `/workspaces/${ENT_A}`]) expect(await remove(p)).toBe(400);
    expect(await remove(`../${ENT_B}/b.txt`)).toBe(403);
    expect(await remove(`/workspaces/${ENT_B}/b.txt`)).toBe(403);
    expect(fs.existsSync(ws)).toBe(true);
    expect(fs.existsSync(path.join(root, ENT_B, 'b.txt'))).toBe(true);
  });

  it('deletes a symlink itself and never through one that leaves the workspace', async (ctx) => {
    if (!canSymlink(root)) return ctx.skip();
    const ws = path.join(root, ENT_A);
    const other = path.join(root, ENT_B);
    fs.mkdirSync(ws);
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'b.txt'), '');
    fs.symlinkSync(other, path.join(ws, 'link'), 'dir');
    const remove = async (p: string) =>
      (await rpc('/rpc/remove', { entityId: ENT_A, path: p })).status;
    expect(await remove('link/b.txt')).toBe(403);
    expect(await remove('link')).toBe(200);
    expect(fs.readdirSync(ws)).toEqual([]);
    expect(fs.readdirSync(other)).toEqual(['b.txt']);
  });

  it('creates workspace directories with mode 0700', async () => {
    const res = await rpc('/rpc/mkdir', { entityId: ENT_A, path: 'a/b' });
    expect(res.status).toBe(200);
    expect(fs.statSync(path.join(root, ENT_A, 'a', 'b')).isDirectory()).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(root, ENT_A)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(root, ENT_A, 'a', 'b')).mode & 0o777).toBe(0o700);
    }
  });

  it('reports access without following a symlink leaf', async () => {
    await rpc('/rpc/write', { entityId: ENT_A, path: 'f.txt', data: 'abc', encoding: 'utf8' });
    const ok = await rpc('/rpc/access', { entityId: ENT_A, path: 'f.txt', mode: 'read' });
    expect(await ok.json()).toEqual({ ok: true, isDirectory: false, byteLength: 3 });
    const missing = await rpc('/rpc/access', { entityId: ENT_A, path: 'nope', mode: 'exists' });
    expect(await missing.json()).toEqual({ ok: false });
  });

  it('refuses writes over the workspace quota', async () => {
    const first = await rpc('/rpc/write', {
      entityId: ENT_A,
      path: 'a.bin',
      data: 'x'.repeat(90_000),
      encoding: 'utf8',
    });
    expect(first.status).toBe(200);
    const second = await rpc('/rpc/write', {
      entityId: ENT_A,
      path: 'b.bin',
      data: 'x'.repeat(20_000),
      encoding: 'utf8',
    });
    expect(second.status).toBe(507);
    // Replacing a file counts only the difference.
    const replace = await rpc('/rpc/write', {
      entityId: ENT_A,
      path: 'a.bin',
      data: 'x'.repeat(95_000),
      encoding: 'utf8',
    });
    expect(replace.status).toBe(200);
    expect(await usage.measure(ENT_A, path.join(root, ENT_A))).toEqual({
      kind: 'counted',
      bytes: charge(path.join(root, ENT_A, 'a.bin')),
      entries: 1,
    });
  });

  it('counts directories, symlinks and empty files toward the limits', async () => {
    const ws = path.join(root, ENT_A);
    fs.mkdirSync(ws);
    for (let i = 0; i < 26; i++) {
      fs.mkdirSync(path.join(ws, `d${i}`));
      fs.writeFileSync(path.join(ws, `e${i}`), '');
    }
    expect(await usage.measure(ENT_A, ws)).toEqual({ kind: 'over', limit: 'entries' });
    const write = await rpc('/rpc/write', {
      entityId: ENT_A,
      path: 'n',
      data: '',
      encoding: 'utf8',
    });
    expect(write.status).toBe(507);
    expect(await write.json()).toEqual({
      error: 'the workspace has too many files and directories (limit 50); delete some first',
    });
    const mkdir = await rpc('/rpc/mkdir', { entityId: ENT_A, path: 'x/y' });
    expect(mkdir.status).toBe(507);
    expect(fs.existsSync(path.join(ws, 'x'))).toBe(false);
    // A mkdir that creates nothing adds nothing.
    expect((await rpc('/rpc/mkdir', { entityId: ENT_A, path: 'd1' })).status).toBe(200);
  });

  it('charges the blocks a symlink takes', async () => {
    const ws = path.join(root, ENT_A);
    fs.mkdirSync(ws);
    if (!canSymlink(ws)) return;
    fs.symlinkSync('t'.repeat(3000), path.join(ws, 'long'), 'file');
    expect(await usage.measure(ENT_A, ws)).toEqual({
      kind: 'counted',
      bytes: charge(path.join(ws, 'long')),
      entries: 1,
    });
  });

  // macOS and Windows refuse such names.
  it.runIf(process.platform === 'linux')('counts names that are not UTF-8', async () => {
    const ws = path.join(root, ENT_A);
    fs.mkdirSync(ws);
    const dir = Buffer.concat([Buffer.from(`${ws}/`), Buffer.from([0xff])]);
    fs.mkdirSync(dir);
    fs.writeFileSync(Buffer.concat([dir, Buffer.from('/图.bin')]), Buffer.alloc(120_000));
    expect(await usage.measure(ENT_A, ws)).toEqual({ kind: 'over', limit: 'bytes' });
    const write = await rpc('/rpc/write', {
      entityId: ENT_A,
      path: 'n',
      data: '',
      encoding: 'utf8',
    });
    expect(write.status).toBe(507);
  });

  it('refuses a mkdir that would add to a full workspace', async () => {
    const ws = path.join(root, ENT_A);
    fs.mkdirSync(path.join(ws, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'big.bin'), Buffer.alloc(120_000));
    const res = await rpc('/rpc/mkdir', { entityId: ENT_A, path: 'newdir/a' });
    expect(res.status).toBe(507);
    expect(await res.json()).toEqual({
      error: 'the workspace is full (quota 100000 bytes); delete files first',
    });
    expect(fs.existsSync(path.join(ws, 'newdir'))).toBe(false);
    expect((await rpc('/rpc/mkdir', { entityId: ENT_A, path: 'sub' })).status).toBe(200);
  });

  it.runIf(modesApply)('refuses writes while a directory cannot be measured', async () => {
    const ws = path.join(root, ENT_A);
    fs.mkdirSync(path.join(ws, 'locked'), { recursive: true });
    fs.chmodSync(path.join(ws, 'locked'), 0o000);
    try {
      const res = await rpc('/rpc/write', {
        entityId: ENT_A,
        path: 'f',
        data: 'x',
        encoding: 'utf8',
      });
      expect(res.status).toBe(507);
      expect(await res.json()).toEqual({
        error:
          'the workspace contains a directory the sandbox cannot read; restore its permissions first',
      });
    } finally {
      fs.chmodSync(path.join(ws, 'locked'), 0o700);
    }
  });

  it.runIf(modesApply)('restores the mode of a workspace a run locked', async () => {
    const ws = path.join(root, ENT_A);
    fs.mkdirSync(ws);
    fs.writeFileSync(path.join(ws, 'f.txt'), 'kept');
    fs.chmodSync(ws, 0o000);
    const res = await rpc('/rpc/read', { entityId: ENT_A, path: 'f.txt', encoding: 'utf8' });
    expect(res.status).toBe(200);
    expect(fs.statSync(ws).mode & 0o7777).toBe(0o700);
  });

  it.runIf(process.platform === 'linux')(
    'refuses a FIFO without blocking the entity',
    async () => {
      const ws = path.join(root, ENT_A);
      fs.mkdirSync(ws);
      expect(spawnSync('mkfifo', [path.join(ws, 'pipe')]).status).toBe(0);
      const read = await rpc('/rpc/read', { entityId: ENT_A, path: 'pipe', encoding: 'utf8' });
      expect(read.status).toBe(400);
      const write = await rpc('/rpc/write', {
        entityId: ENT_A,
        path: 'pipe',
        data: 'x',
        encoding: 'utf8',
      });
      expect(write.status).toBe(400);
      expect(fs.lstatSync(path.join(ws, 'pipe')).isFIFO()).toBe(true);
      // The entity lock was released: the next RPC of the entity runs.
      const after = await rpc('/rpc/write', {
        entityId: ENT_A,
        path: 'f.txt',
        data: 'x',
        encoding: 'utf8',
      });
      expect(after.status).toBe(200);
    },
    5000,
  );

  const ask = async (endpoint: string, body: unknown) => {
    const res = await rpc(endpoint, body);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const at = (entityId: string, p: string) => ({ entityId, path: p });
  /** Writes files below the root of all places, with their folders. */
  const put = (files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
  };
  const textOf = (name: string) => fs.readFileSync(path.join(root, name), 'utf8');
  const names = (folder: string) => fs.readdirSync(path.join(root, folder)).sort();

  describe('the shared folder', () => {
    const write = (entityId: string, p: string, data: string) =>
      ask('/rpc/write', { ...at(entityId, p), data, encoding: 'utf8' });
    const read = (entityId: string, p: string) =>
      ask('/rpc/read', { ...at(entityId, p), encoding: 'utf8' });

    it('is read by every chat under its own names', async () => {
      put({ 'shared/pictures/a.png': 'abc' });
      for (const top of ['/shared', '/workspaces/shared', 'D:\\shared', 'D:\\workspaces\\shared']) {
        const file = `${top}/pictures/a.png`;
        for (const entityId of [ENT_A, ENT_B]) {
          expect(await read(entityId, file)).toMatchObject({ status: 200, body: { data: 'abc' } });
        }
        expect((await ask('/rpc/access', { ...at(ENT_A, file), mode: 'read' })).body).toEqual({
          ok: true,
          isDirectory: false,
          byteLength: 3,
        });
        expect((await ask('/rpc/list', at(ENT_A, top))).body).toMatchObject({
          entries: [{ name: 'pictures', isDirectory: true }],
        });
        expect((await ask('/rpc/stat', at(ENT_A, file))).body).toMatchObject({
          entry: { name: 'a.png', byteLength: 3 },
        });
        expect(await (await rpc('/rpc/file', at(ENT_A, file))).text()).toBe('abc');
      }
      expect((await read(ENT_A, 'pictures/a.png')).status).toBe(404);
      expect((await read(ENT_A, `/shared/../${ENT_B}/x`)).status).toBe(403);
      expect((await read(ENT_A, '/sharedx/a.png')).status).toBe(403);
    });

    it('is not changed by a chat', async () => {
      put({ 'shared/a.txt': 'abc', [`${ENT_A}/own.txt`]: 'own' });
      const own = at(ENT_A, 'own.txt');
      const refused: [string, object][] = [];
      for (const p of ['/shared/a.txt', '/workspaces/shared/a.txt', '/shared/new', '/shared']) {
        refused.push(
          ['/rpc/write', { ...at(ENT_A, p), data: 'x', encoding: 'utf8' }],
          ['/rpc/mkdir', at(ENT_A, p)],
          ['/rpc/remove', at(ENT_A, p)],
          ['/rpc/access', { ...at(ENT_A, p), mode: 'write' }],
          ['/rpc/transfer', { from: own, to: at(ENT_A, p), move: false }],
          ['/rpc/transfer', { from: at(ENT_A, p), to: at(ENT_A, 'taken'), move: true }],
        );
      }
      for (const [endpoint, body] of refused) {
        const res = await ask(endpoint, body);
        expect(res, `${endpoint} ${JSON.stringify(body)}`).toEqual({
          status: 403,
          body: { error: expect.stringMatching(/^\/shared is read-only/) },
        });
      }
      expect(names('shared')).toEqual(['a.txt']);
      expect(textOf('shared/a.txt')).toBe('abc');
      expect(names(ENT_A)).toEqual(['own.txt']);
    });

    it('is changed as a place of its own', async () => {
      expect((await write('shared', 'docs/a.txt', 'one')).status).toBe(200);
      expect((await write('shared', '/shared/docs/a.txt', 'two')).status).toBe(200);
      expect((await ask('/rpc/mkdir', at('shared', '/workspaces/shared/new'))).status).toBe(200);
      expect(await read('shared', 'docs/a.txt')).toMatchObject({ body: { data: 'two' } });
      expect(names('shared')).toEqual(['docs', 'new']);
      expect(names('.run-tmp')).toEqual([]);
      if (process.platform !== 'win32') {
        expect(fs.statSync(path.join(root, 'shared/docs')).mode & 0o7777).toBe(0o700);
        expect(fs.statSync(path.join(root, 'shared/docs/a.txt')).mode & 0o7777).toBe(0o600);
      }

      expect((await write('shared', 'docs', 'x')).status).toBe(400);
      for (const p of [`../${ENT_A}/x`, `/workspaces/${ENT_A}/x`, '/etc/passwd', 'C:x']) {
        expect((await write('shared', p, 'x')).status, p).toBe(403);
      }
      expect(await ask('/rpc/remove', at('shared', '/shared'))).toEqual({
        status: 400,
        body: { error: 'the shared folder itself cannot be deleted' },
      });
      expect((await ask('/rpc/remove', at('shared', 'docs'))).status).toBe(200);
      expect(names('shared')).toEqual(['new']);
      expect((await rpc('/rpc/bash', bashBody({ entityId: 'shared' }))).status).toBe(400);
    });

    it('gives a chat whole files while they are replaced', async () => {
      put({ 'shared/a.txt': 'old' });
      const rename = fsp.rename;
      let finish = () => {};
      const renaming = new Promise<void>((resolve) => {
        vi.spyOn(fsp, 'rename').mockImplementationOnce(async (from, to) => {
          resolve();
          await new Promise<void>((done) => {
            finish = done;
          });
          await rename(from, to);
        });
      });
      const writing = write('shared', 'a.txt', 'the new text');
      await renaming;
      // The chat does not wait for the lock that the write holds.
      expect((await read(ENT_A, '/shared/a.txt')).body).toMatchObject({ data: 'old' });
      finish();
      expect((await writing).status).toBe(200);
      expect((await read(ENT_A, '/shared/a.txt')).body).toMatchObject({ data: 'the new text' });
    });

    it('has the same limits as a workspace', async () => {
      expect((await write('shared', 'a.bin', 'x'.repeat(100_001))).status).toBe(507);
      put({ 'shared/big.bin': 'x'.repeat(100_001) });
      usage.invalidate('shared');
      expect(await write('shared', 'n', '')).toEqual({
        status: 507,
        body: { error: 'the shared folder is full (quota 100000 bytes); delete files first' },
      });
      expect((await write(ENT_A, 'n', '')).status).toBe(200);
    });
  });

  it('lists as many entries as asked for', async () => {
    put({ [`${ENT_A}/a`]: '', [`${ENT_A}/b`]: '', [`${ENT_A}/c`]: '' });
    const { body } = await ask('/rpc/list', { ...at(ENT_A, '.'), limit: 2 });
    expect(body).toMatchObject({ entries: [{ name: 'a' }, { name: 'b' }], more: 1 });
    expect((await ask('/rpc/list', { ...at(ENT_A, '.'), limit: 5001 })).status).toBe(400);
  });

  it('describes one entry, or says that there is none', async () => {
    put({ [`${ENT_A}/notes/n.md`]: 'text' });
    const when = new Date('2026-01-02T03:04:05Z');
    fs.utimesSync(path.join(root, ENT_A, 'notes/n.md'), when, when);
    const stat = async (p: string) => (await ask('/rpc/stat', at(ENT_A, p))).body.entry;
    expect(await stat('notes/n.md')).toEqual({
      name: 'n.md',
      isDirectory: false,
      byteLength: 4,
      modifiedAt: when.getTime(),
    });
    expect(await stat('notes/')).toMatchObject({ name: 'notes', isDirectory: true });
    expect(await stat('.')).toMatchObject({ name: '', isDirectory: true, byteLength: null });
    for (const p of ['nope', 'nope/deep', 'notes/n.md/x']) expect(await stat(p)).toBeNull();
    expect((await ask('/rpc/stat', at(ENT_A, '../x'))).status).toBe(403);
  });

  it.runIf(process.platform !== 'win32')('takes a backslash for a part of a name', async () => {
    const planted = '..\\important.txt';
    put({ 'shared/important.txt': 'mine', [`shared/pack/${planted}`]: 'planted' });
    const entry = at('shared', `./pack/${planted}`);
    expect((await ask('/rpc/stat', entry)).body.entry).toMatchObject({ name: planted });
    expect((await ask('/rpc/remove', entry)).status).toBe(200);
    expect(fs.readdirSync(path.join(root, 'shared'))).toEqual(['important.txt', 'pack']);
    expect(fs.readdirSync(path.join(root, 'shared/pack'))).toEqual([]);
  });

  it('describes a symlink itself', async (ctx) => {
    if (!canSymlink(root)) return ctx.skip();
    put({ 'shared/a': 'a', [`${ENT_A}/x`]: '' });
    fs.symlinkSync(root, path.join(root, ENT_A, 'link'), 'dir');
    expect((await ask('/rpc/stat', at(ENT_A, 'link'))).body).toMatchObject({
      entry: { name: 'link', isDirectory: false, byteLength: null },
    });
    expect((await ask('/rpc/stat', at(ENT_A, 'link/shared'))).status).toBe(403);
  });

  describe('file', () => {
    const file = (p: string, range: { start?: number; end?: number } = {}) =>
      rpc('/rpc/file', { ...at(ENT_A, p), ...range });

    it('answers with the bytes of the whole file, however large', async () => {
      const bytes = Buffer.alloc(700_000, '0123456789');
      fs.mkdirSync(path.join(root, ENT_A));
      fs.writeFileSync(path.join(root, ENT_A, 'a.bin'), bytes);
      const when = new Date('2026-01-02T03:04:05Z');
      fs.utimesSync(path.join(root, ENT_A, 'a.bin'), when, when);
      const res = await file('a.bin');
      expect(res.status).toBe(200);
      expect(res.headers.get('content-length')).toBe('700000');
      expect(res.headers.get('x-eku-file-size')).toBe('700000');
      expect(res.headers.get('x-eku-file-modified')).toBe(String(when.getTime()));
      expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
    });

    it('answers with a part of it', async () => {
      put({ [`${ENT_A}/a.txt`]: '0123456789', [`${ENT_A}/empty`]: '' });
      const part = async (range: { start?: number; end?: number }, p = 'a.txt') => {
        const res = await file(p, range);
        const size = res.headers.get('x-eku-file-size');
        return [res.status, res.ok ? await res.text() : null, res.ok ? size : null];
      };
      expect(await part({ start: 3, end: 5 })).toEqual([200, '345', '10']);
      expect(await part({ start: 8 })).toEqual([200, '89', '10']);
      expect(await part({ end: 1 })).toEqual([200, '01', '10']);
      expect(await part({ start: 9, end: 99 })).toEqual([200, '9', '10']);
      expect(await part({ start: 10 })).toEqual([416, null, null]);
      expect(await part({ start: 5, end: 3 })).toEqual([400, null, null]);
      expect(await part({}, 'empty')).toEqual([200, '', '0']);
      expect(await part({ start: 0 }, 'empty')).toEqual([416, null, null]);
    });

    it('refuses what is not a file of the place', async () => {
      put({ [`${ENT_B}/b.txt`]: 'b', [`${ENT_A}/folder/a.txt`]: 'a' });
      expect((await file('folder')).status).toBe(400);
      expect((await file('nope')).status).toBe(404);
      expect((await file(`../${ENT_B}/b.txt`)).status).toBe(403);
      expect((await rpc('/rpc/file', at(ENT_A, 'a.txt'), 'Bearer wrong')).status).toBe(401);
    });

    describe('over a connection', () => {
      let server: ServerType;
      let opened: fsp.FileHandle[];
      const size = 40_000_000;

      beforeEach(async () => {
        fs.mkdirSync(path.join(root, ENT_A));
        fs.writeFileSync(path.join(root, ENT_A, 'a.bin'), Buffer.alloc(size, 'a'));
        opened = [];
        const open = fsp.open;
        vi.spyOn(fsp, 'open').mockImplementation(async (...args) => {
          const handle = await open(...args);
          opened.push(handle);
          return handle;
        });
        server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
        await once(server, 'listening');
      });

      afterEach(() => {
        server.close();
      });

      const request = async (signal?: AbortSignal) => {
        const { port } = server.address() as AddressInfo;
        return fetch(`http://127.0.0.1:${port}/rpc/file`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
          body: JSON.stringify(at(ENT_A, 'a.bin')),
          ...(signal && { signal }),
        });
      };
      const closed = () => vi.waitFor(() => expect(opened.map((h) => h.fd)).toEqual([-1]));

      it('does not keep the place locked while a slow reader takes the bytes', async () => {
        const slow = await request();
        expect(opened[0]?.fd).toBeGreaterThan(0);
        expect((await rpc('/rpc/stat', at(ENT_A, 'a.bin'))).status).toBe(200);
        expect((await slow.arrayBuffer()).byteLength).toBe(size);
        await closed();
      });

      it('closes the file when the reader goes away', async () => {
        const controller = new AbortController();
        const reader = (await request(controller.signal)).body?.getReader();
        await reader?.read();
        controller.abort();
        await expect(reader?.read()).rejects.toThrow();
        await closed();
      });

      it('breaks the connection when the file turns out shorter', async () => {
        // The HTTP server reports it there.
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const reader = (await request()).body?.getReader();
        await reader?.read();
        fs.truncateSync(path.join(root, ENT_A, 'a.bin'), 1000);
        await expect(
          (async () => {
            while (!(await reader?.read())?.done);
          })(),
        ).rejects.toThrow();
        await closed();
        expect((await rpc('/rpc/list', at(ENT_A, '.'))).status).toBe(200);
      });
    });
  });

  describe('find', () => {
    const find = async (query: string, limit = 200, entityId = ENT_A) => {
      const { body } = await ask('/rpc/find', { entityId, query, limit });
      const { entries, more } = body as unknown as SandboxFindResponse;
      return { paths: entries.map((e) => e.path), more, entries };
    };

    it('looks for a part of the name in every folder, in any case', async () => {
      put({
        [`${ENT_A}/deep/Report/REPORT-2.txt`]: 'abcd',
        [`${ENT_A}/a-report.md`]: '',
        [`${ENT_A}/other.md`]: 'report',
        [`${ENT_A}/图片/海边.png`]: '',
        [`${ENT_B}/report.txt`]: '',
        'shared/report.txt': '',
      });
      const found = await find('report');
      expect(found).toMatchObject({
        paths: ['a-report.md', 'deep/Report', 'deep/Report/REPORT-2.txt'],
        more: false,
      });
      expect(found.entries[1]).toMatchObject({ name: 'Report', isDirectory: true });
      expect(found.entries[2]).toMatchObject({ name: 'REPORT-2.txt', byteLength: 4 });
      expect((await find('海边')).paths).toEqual(['图片/海边.png']);
      expect((await find('report', 200, 'shared')).paths).toEqual(['report.txt']);
      expect(await find('report', 2)).toMatchObject({
        paths: ['a-report.md', 'deep/Report'],
        more: true,
      });
      expect(await find('report', 3)).toMatchObject({ more: false });
    });

    it('finds a symlink but nothing behind it', async (ctx) => {
      if (!canSymlink(root)) return ctx.skip();
      put({ [`${ENT_B}/report.txt`]: '', [`${ENT_A}/x`]: '' });
      fs.symlinkSync(path.join(root, ENT_B), path.join(root, ENT_A, 'report-link'), 'dir');
      expect((await find('report')).paths).toEqual(['report-link']);
    });
  });

  it('says how much a place takes', async () => {
    const usageOf = async (entityId: string) => (await ask('/rpc/usage', { entityId })).body;
    expect(await usageOf('shared')).toEqual({ byteLength: 0, quotaBytes: 100_000 });
    await rpc('/rpc/write', { ...at(ENT_A, 'a'), data: 'x'.repeat(5000), encoding: 'utf8' });
    expect(await usageOf(ENT_A)).toEqual({
      byteLength: charge(path.join(root, ENT_A, 'a')),
      quotaBytes: 100_000,
    });
    put({ [`${ENT_B}/big`]: 'x'.repeat(100_001) });
    expect(await usageOf(ENT_B)).toEqual({ byteLength: null, quotaBytes: 100_000 });
  });

  describe('transfer', () => {
    const transfer = (from: [string, string], to: [string, string], move = false) =>
      ask('/rpc/transfer', { from: at(...from), to: at(...to), move });
    const done = { status: 200, body: { skipped: 0 } };

    it('copies files and folders within a place and between places', async () => {
      put({ [`${ENT_A}/notes/deep/n.md`]: 'text', [`${ENT_A}/notes/a.txt`]: 'a' });
      const when = new Date('2026-01-02T03:04:05Z');
      fs.utimesSync(path.join(root, ENT_A, 'notes/a.txt'), when, when);
      expect(await transfer([ENT_A, 'notes'], [ENT_A, 'copies/notes'])).toEqual(done);
      expect(await transfer([ENT_A, 'notes'], ['shared', 'notes'])).toEqual(done);
      expect(await transfer([ENT_A, '/shared/notes/a.txt'], [ENT_A, 'back.txt'])).toEqual(done);
      expect(await transfer(['shared', 'notes/deep'], [ENT_B, 'deep'])).toEqual(done);
      for (const copy of [`${ENT_A}/notes`, `${ENT_A}/copies/notes`, 'shared/notes']) {
        expect(textOf(`${copy}/deep/n.md`)).toBe('text');
        expect(fs.statSync(path.join(root, copy, 'a.txt')).mtimeMs).toBe(when.getTime());
      }
      expect(names(ENT_A)).toEqual(['back.txt', 'copies', 'notes']);
      expect(textOf(`${ENT_B}/deep/n.md`)).toBe('text');
      expect(names('.run-tmp')).toEqual([]);
    });

    it('moves within a place and between places', async () => {
      put({ [`${ENT_A}/notes/n.md`]: 'text', [`${ENT_A}/a.txt`]: 'a' });
      expect(await transfer([ENT_A, 'a.txt'], [ENT_A, 'notes/b.txt'], true)).toEqual(done);
      expect(await transfer([ENT_A, 'notes'], [ENT_A, 'renamed'], true)).toEqual(done);
      expect(names(ENT_A)).toEqual(['renamed']);
      expect(await transfer([ENT_A, 'renamed'], ['shared', 'from/a'], true)).toEqual(done);
      expect(names(ENT_A)).toEqual([]);
      expect(names('shared/from/a')).toEqual(['b.txt', 'n.md']);
    });

    it('cuts every tie to the file in the other place', async () => {
      put({ [`${ENT_A}/a.txt`]: 'mine' });
      fs.linkSync(path.join(root, ENT_A, 'a.txt'), path.join(root, ENT_A, 'second'));
      expect(await transfer([ENT_A, 'a.txt'], ['shared', 'a.txt'], true)).toEqual(done);
      fs.writeFileSync(path.join(root, ENT_A, 'second'), 'changed');
      expect(textOf('shared/a.txt')).toBe('mine');
    });

    it.runIf(process.platform !== 'win32')('keeps programs in a workspace runnable', async () => {
      put({ [`${ENT_A}/bin/run.sh`]: '#!/bin/sh' });
      fs.chmodSync(path.join(root, ENT_A, 'bin/run.sh'), 0o755);
      expect(await transfer([ENT_A, 'bin'], [ENT_B, 'bin'])).toEqual(done);
      expect(await transfer([ENT_A, 'bin'], ['shared', 'bin'])).toEqual(done);
      const modeOf = (name: string) => fs.statSync(path.join(root, name)).mode & 0o7777;
      expect(modeOf(`${ENT_B}/bin/run.sh`)).toBe(0o700);
      expect(modeOf('shared/bin/run.sh')).toBe(0o600);
    });

    it.runIf(modesApply)('moves and deletes folders that a run made read-only', async () => {
      put({ [`${ENT_A}/f/locked/a`]: 'a', [`${ENT_A}/g/locked/a`]: 'a' });
      for (const folder of ['f', 'g'])
        fs.chmodSync(path.join(root, ENT_A, folder, 'locked'), 0o500);
      expect(await transfer([ENT_A, 'f'], ['shared', 'f'], true)).toEqual(done);
      expect((await ask('/rpc/remove', at(ENT_A, 'g'))).status).toBe(200);
      expect(names(ENT_A)).toEqual([]);
      expect(textOf('shared/f/locked/a')).toBe('a');
      expect(fs.statSync(path.join(root, 'shared/f/locked')).mode & 0o7777).toBe(0o700);
    });

    // macOS and Windows refuse such names.
    it.runIf(process.platform === 'linux')('copies names that are not UTF-8', async () => {
      const inside = (place: string) =>
        Buffer.concat([Buffer.from(path.join(root, place, 'f/x')), Buffer.from([0xff])]);
      fs.mkdirSync(path.join(root, ENT_A, 'f'), { recursive: true });
      fs.writeFileSync(inside(ENT_A), 'text');
      expect(await transfer([ENT_A, 'f'], ['shared', 'f'])).toEqual(done);
      expect(fs.readFileSync(inside('shared'), 'utf8')).toBe('text');
    });

    it('refuses to replace anything, and what cannot be', async () => {
      put({ [`${ENT_A}/f/a.txt`]: 'a', [`${ENT_A}/b.txt`]: 'b', 'shared/s.txt': 's' });
      for (const move of [false, true]) {
        const refused = async (from: [string, string], to: [string, string]) =>
          (await transfer(from, to, move)).status;
        expect(await refused([ENT_A, 'b.txt'], [ENT_A, 'f/a.txt'])).toBe(409);
        expect(await refused([ENT_A, 'b.txt'], [ENT_A, 'b.txt'])).toBe(409);
        expect(await refused([ENT_A, 'b.txt'], ['shared', 's.txt'])).toBe(409);
        expect(await refused([ENT_A, 'b.txt'], ['shared', '.'])).toBe(409);
        expect(await refused([ENT_A, 'f'], [ENT_A, 'f/inner/f'])).toBe(400);
        expect(await refused([ENT_A, '.'], ['shared', 'all'])).toBe(400);
        expect(await refused([ENT_A, 'nope'], ['shared', 'nope'])).toBe(404);
        expect(await refused([ENT_A, `../${ENT_B}/x`], ['shared', 'x'])).toBe(403);
        expect(await refused([ENT_A, 'b.txt'], ['shared', '../x'])).toBe(403);
      }
      expect(names(ENT_A)).toEqual(['b.txt', 'f']);
      expect(names(`${ENT_A}/f`)).toEqual(['a.txt']);
      expect(names('shared')).toEqual(['s.txt']);
      expect(textOf('shared/s.txt')).toBe('s');
    });

    it('leaves links behind, and then what was to be moved too', async (ctx) => {
      if (!canSymlink(root)) return ctx.skip();
      put({ [`${ENT_A}/f/a.txt`]: 'a', [`${ENT_B}/secret`]: 's' });
      const link = path.join(root, ENT_A, 'f/link');
      fs.symlinkSync(path.join(root, ENT_B), link, 'dir');
      const one = { status: 200, body: { skipped: 1 } };
      expect(await transfer([ENT_A, 'f'], ['shared', 'f'], true)).toEqual(one);
      expect(names('shared/f')).toEqual(['a.txt']);
      expect(names(`${ENT_A}/f`)).toEqual(['a.txt', 'link']);
      expect(await transfer([ENT_A, 'f/link'], ['shared', 'link'])).toEqual(one);
      expect(names('shared')).toEqual(['f']);
      // Within the place it moves as it is.
      expect(await transfer([ENT_A, 'f/link'], [ENT_A, 'moved'], true)).toEqual(done);
      expect(fs.lstatSync(path.join(root, ENT_A, 'moved')).isSymbolicLink()).toBe(true);
      // A link is in the way like anything else.
      expect((await transfer([ENT_A, 'f/a.txt'], [ENT_A, 'moved'])).status).toBe(409);
    });

    it('checks the limits of the destination before it writes', async () => {
      put({ [`${ENT_A}/big`]: 'x'.repeat(60_000), 'shared/big': 'x'.repeat(60_000) });
      for (let i = 0; i < 30; i++) put({ [`${ENT_A}/many/${i}`]: '', [`shared/many/${i}`]: '' });
      const copyFile = vi.spyOn(fsp, 'copyFile');
      for (const move of [false, true]) {
        for (const p of ['big', 'many']) {
          expect((await transfer([ENT_A, p], ['shared', `new-${p}`], move)).status).toBe(507);
        }
      }
      expect((await transfer([ENT_A, 'big'], [ENT_A, 'again'])).status).toBe(507);
      expect(copyFile).not.toHaveBeenCalled();
      expect(names('shared')).toEqual(['big', 'many']);
      // A move within a place adds nothing.
      expect(await transfer([ENT_A, 'big'], [ENT_A, 'moved'], true)).toEqual(done);
      expect(names(ENT_A)).toEqual(['many', 'moved']);
    });

    it('leaves nothing at the target when a copy fails', async () => {
      put({ [`${ENT_A}/f/a`]: 'a', [`${ENT_A}/f/b`]: 'b' });
      const copyFile = fsp.copyFile;
      vi.spyOn(fsp, 'copyFile')
        .mockImplementationOnce(copyFile)
        .mockRejectedValueOnce(new Error('the disk is full'));
      expect(await transfer([ENT_A, 'f'], ['shared', 'new/f'], true)).toEqual({
        status: 500,
        body: { error: 'the disk is full' },
      });
      expect(names('shared')).toEqual([]);
      expect(names('.run-tmp')).toEqual([]);
      expect(names(`${ENT_A}/f`)).toEqual(['a', 'b']);
    });

    it('lets two transfers cross', async () => {
      put({ [`${ENT_A}/a`]: 'a', 'shared/s': 's' });
      const both = await Promise.all([
        transfer([ENT_A, 'a'], ['shared', 'a'], true),
        transfer(['shared', 's'], [ENT_A, 's'], true),
      ]);
      expect(both).toEqual([done, done]);
      expect([names(ENT_A), names('shared')]).toEqual([['s'], ['a']]);
    });

    it('does not hold up one chat while a command runs in the other', async () => {
      put({ [`${ENT_A}/a`]: 'a', [`${ENT_B}/b`]: 'b' });
      let finish: () => void = () => {};
      runner.impl = () =>
        new Promise((resolve) => {
          finish = () => resolve(OK_RESPONSE);
        });
      const run = rpc('/rpc/bash', bashBody({ entityId: ENT_B }));
      await vi.waitFor(() => expect(runner.calls).toHaveLength(1));
      const waiting = transfer([ENT_A, 'a'], [ENT_B, 'a'], false);
      await new Promise((r) => setTimeout(r, 20));
      expect((await ask('/rpc/stat', at(ENT_A, 'a'))).status).toBe(200);
      expect(names(ENT_B)).toEqual(['b']);
      finish();
      await run;
      expect(await waiting).toEqual(done);
      expect(names(ENT_B)).toEqual(['a', 'b']);
    });
  });

  describe('strict request schemas', () => {
    it.each([
      ['unknown key', { entityId: ENT_A, path: 'a', encoding: 'utf8', extra: 1 }],
      ['bad entityId', { entityId: 'ent_a', path: 'a', encoding: 'utf8' }],
      ['missing encoding', { entityId: ENT_A, path: 'a' }],
      ['empty path', { entityId: ENT_A, path: '', encoding: 'utf8' }],
    ])('read: %s', async (_name, body) => {
      const res = await rpc('/rpc/read', body);
      expect(res.status).toBe(400);
    });

    it.each([
      ['unknown key', bashBody({ network: true })],
      ['bad entityId', bashBody({ entityId: '../x' })],
      ['timeout above the hard maximum', bashBody({ timeoutMs: 120_001 })],
      ['missing maxOutputBytes', { ...bashBody(), maxOutputBytes: undefined }],
    ])('bash: %s', async (_name, body) => {
      const res = await rpc('/rpc/bash', body);
      expect(res.status).toBe(400);
      expect(runner.calls).toHaveLength(0);
    });

    it('rejects a body that is not JSON', async () => {
      const res = await rpc('/rpc/mkdir', '{not json');
      expect(res.status).toBe(400);
    });
  });

  describe('bash', () => {
    it('passes the resolved workspace, cwd and request signal to the runner', async () => {
      fs.mkdirSync(path.join(root, ENT_A, 'sub'), { recursive: true });
      const res = await rpc('/rpc/bash', bashBody({ cwd: `/workspaces/${ENT_A}/sub` }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(OK_RESPONSE);
      const call = runner.calls[0];
      expect(call?.req).toEqual({
        entityId: ENT_A,
        workspaceReal: path.join(root, ENT_A),
        sharedReal: path.join(root, 'shared'),
        cwdReal: path.join(root, ENT_A, 'sub'),
        command: 'echo ok',
        timeoutMs: 5000,
        maxOutputBytes: 65_536,
      });
      expect(call?.signal).toBeInstanceOf(AbortSignal);
    });

    it('rejects a cwd that is missing or outside the workspace', async () => {
      expect((await rpc('/rpc/bash', bashBody({ cwd: 'missing' }))).status).toBe(404);
      expect((await rpc('/rpc/bash', bashBody({ cwd: `/workspaces/${ENT_B}` }))).status).toBe(403);
      expect(runner.calls).toHaveLength(0);
    });

    it('serialises runs of one entity and lets other entities run', async () => {
      const events: string[] = [];
      let releaseFirst: () => void = () => {};
      runner.impl = (req) => {
        events.push(`start ${req.entityId} ${req.command}`);
        if (req.command === 'first') {
          return new Promise((resolve) => {
            releaseFirst = () => {
              events.push('end first');
              resolve(OK_RESPONSE);
            };
          });
        }
        events.push(`end ${req.command}`);
        return Promise.resolve(OK_RESPONSE);
      };
      const first = rpc('/rpc/bash', bashBody({ command: 'first' }));
      await new Promise((r) => setTimeout(r, 20));
      const second = rpc('/rpc/bash', bashBody({ command: 'second' }));
      const other = rpc('/rpc/bash', bashBody({ entityId: ENT_B, command: 'other' }));
      await other;
      await new Promise((r) => setTimeout(r, 20));
      expect(events).toEqual([`start ${ENT_A} first`, `start ${ENT_B} other`, 'end other']);
      releaseFirst();
      await Promise.all([first, second]);
      expect(events.slice(3)).toEqual(['end first', `start ${ENT_A} second`, 'end second']);
    });
  });

  describe('unavailable isolation', () => {
    it('refuses bash with 503', async () => {
      const unavailable = createSandboxApp({
        workspacesRoot: root,
        authToken: TOKEN,
        runner: createUnavailableRunner('Landlock ABI 1 < required 2'),
        maxReadBytes: 1024,
      });
      const res = await unavailable.request('/rpc/bash', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify(bashBody()),
      });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: 'bash isolation unavailable: Landlock ABI 1 < required 2',
        reason: 'Landlock ABI 1 < required 2',
      });
      expect(fs.existsSync(path.join(root, ENT_A))).toBe(false);
      const health = await unavailable.request('/health');
      expect(await health.json()).toEqual({
        ok: true,
        isolation: {
          available: false,
          reason: 'Landlock ABI 1 < required 2',
          landlockAbi: null,
          tcpPorts: false,
          signalScope: false,
        },
      });
    });
  });
});

describe('browser', () => {
  const app = (
    browser?: PageBrowser,
    memoryLimitBytes: number | null = null,
    commandBrowser = false,
  ) =>
    createSandboxApp({
      workspacesRoot: os.tmpdir(),
      authToken: TOKEN,
      runner: createUnavailableRunner('none'),
      maxReadBytes: 1024,
      memoryLimitBytes,
      commandBrowser,
      ...(browser && { browser }),
    });
  const post = (to: ReturnType<typeof app>, endpoint: string, body: object, token = TOKEN) =>
    to.request(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  const wanted = { url: 'https://a.example/', timeoutMs: 1000 };

  it('opens pages for the server only', async () => {
    const asked: object[] = [];
    const with_ = app({
      page: async (req) => {
        asked.push(req);
        return { finalUrl: req.url, html: '<p>好</p>', truncated: false };
      },
      reply: async () => {
        throw new BrowserError('the page answered 403');
      },
    });
    const page = { ...wanted, maxBytes: 100 };
    expect((await post(with_, '/rpc/page', page, 'wrong')).status).toBe(401);
    const read = await post(with_, '/rpc/page', page);
    expect(await read.json()).toEqual({
      finalUrl: wanted.url,
      html: '<p>好</p>',
      truncated: false,
    });
    for (const url of ['file:///etc/passwd', 'chrome://version', 'a.example']) {
      expect((await post(with_, '/rpc/page', { ...page, url })).status, url).toBe(400);
    }
    expect(asked).toEqual([page]);
    const failed = await post(with_, '/rpc/page-reply', { ...wanted, path: '/a', query: {} });
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: 'the page answered 403' });
  });

  it('says in the headers of /health whether there is one, and the memory limit', async () => {
    const none = await app().request('/health');
    expect(none.headers.get('x-eku-browser')).toBeNull();
    expect(none.headers.get('x-eku-memory-limit')).toBeNull();
    const refused = await post(app(), '/rpc/page', { ...wanted, maxBytes: 100 });
    expect(refused.status).toBe(502);
    const unused = () => Promise.reject(new Error('not asked'));
    const browser = { page: unused, reply: unused };
    const pagesOnly = await app(browser).request('/health');
    expect(pagesOnly.headers.get('x-eku-browser')).toBe('ready');
    expect(pagesOnly.headers.get('x-eku-command-browser')).toBeNull();
    const health = await app(browser, 536_870_912, true).request('/health');
    expect(health.headers.get('x-eku-browser')).toBe('ready');
    expect(health.headers.get('x-eku-command-browser')).toBe('ready');
    expect(health.headers.get('x-eku-memory-limit')).toBe('536870912');
    // Servers up to 0.1.6 refuse a body with more in it.
    expect(Object.keys((await health.json()) as object)).toEqual(['ok', 'isolation']);
  });
});

describe('readMemoryLimit', () => {
  const limit = (files: Record<string, string>) =>
    readMemoryLimit((file) => {
      const text = files[path.posix.basename(file)];
      if (text === undefined) throw new Error('ENOENT');
      return text;
    });

  it('reads the limit of either cgroup version', () => {
    expect(limit({ 'memory.max': '536870912\n' })).toBe(536_870_912);
    expect(limit({ 'memory.max': 'max\n' })).toBeNull();
    expect(limit({ 'memory.limit_in_bytes': '1073741824\n' })).toBe(1_073_741_824);
    expect(limit({ 'memory.limit_in_bytes': '9223372036854771712\n' })).toBeNull();
    expect(limit({})).toBeNull();
  });
});

describe('isInsideDir', () => {
  it('treats only a whole .. component as leaving the base', () => {
    const base = path.resolve('/workspaces', ENT_A);
    expect(isInsideDir(base, base)).toBe(true);
    expect(isInsideDir(base, path.join(base, '..notes'))).toBe(true);
    expect(isInsideDir(base, path.join(base, '..', 'x'))).toBe(false);
    expect(isInsideDir(base, path.join(base, '..'))).toBe(false);
    expect(isInsideDir(base, `${base}..x`)).toBe(false);
  });
});

describe('loadSandboxConfig', () => {
  const files: Record<string, string> = {
    '/run/eku/sandbox_token': 'a'.repeat(32),
    '/run/eku/newline': `${'a'.repeat(32)}\n`,
  };
  const readFile = (p: string) => {
    const content = files[p];
    if (content === undefined) throw new Error(`ENOENT: ${p}`);
    return content;
  };

  it('reads the token file and fills defaults', () => {
    const config = loadSandboxConfig({ SANDBOX_TOKEN_FILE: '/run/eku/sandbox_token' }, readFile);
    expect(config).toEqual({
      port: 4100,
      host: '0.0.0.0',
      workspacesRoot: '/workspaces',
      runTmpRoot: path.resolve('/workspaces', '.run-tmp'),
      logLevel: 'info',
      authToken: 'a'.repeat(32),
      helperPath: '/usr/local/libexec/eku/landlock-exec',
      minLandlockAbi: 2,
      egressTcpPorts: [80, 443],
      procAccess: 'ro',
      maxConcurrentRuns: 4,
      nproc: 320,
      browserPath: '/usr/local/lib/headless-shell/headless-shell',
      fsizeBytes: 256_000_000,
      workspaceQuotaBytes: 1_000_000_000,
      workspaceMaxEntries: 100_000,
      quotaCheckIntervalMs: 1000,
      maxReadBytes: 20_000_000,
    });
  });

  it('accepts SANDBOX_TOKEN only in development', () => {
    const token = 'b'.repeat(20);
    expect(
      loadSandboxConfig({ NODE_ENV: 'development', SANDBOX_TOKEN: token }, readFile).authToken,
    ).toBe(token);
    expect(() =>
      loadSandboxConfig({ NODE_ENV: 'production', SANDBOX_TOKEN: token }, readFile),
    ).toThrow(/only with NODE_ENV=development/);
    expect(() => loadSandboxConfig({ SANDBOX_TOKEN: token }, readFile)).toThrow();
  });

  it.each([
    [{}, /SANDBOX_TOKEN_FILE is required/],
    [{ SANDBOX_TOKEN_FILE: '/missing' }, /cannot read SANDBOX_TOKEN_FILE \/missing/],
    [{ SANDBOX_TOKEN_FILE: '/run/eku/newline' }, /no whitespace or trailing newline/],
    [{ SANDBOX_TOKEN_FILE: '/run/eku/sandbox_token', SANDBOX_NPROC: '12x' }, /SANDBOX_NPROC/],
    [{ SANDBOX_TOKEN_FILE: '/run/eku/sandbox_token', SANDBOX_MIN_LANDLOCK_ABI: '1' }, /between 2/],
    [{ SANDBOX_TOKEN_FILE: '/run/eku/sandbox_token', SANDBOX_BASH_PROC: 'rw' }, /none, ro/],
    [
      { SANDBOX_TOKEN_FILE: '/run/eku/sandbox_token', SANDBOX_EGRESS_TCP_PORTS: '80, 443' },
      /comma-separated/,
    ],
    [
      { SANDBOX_TOKEN_FILE: '/run/eku/sandbox_token', SANDBOX_EGRESS_TCP_PORTS: '443,4100' },
      /daemon port/,
    ],
    [
      { SANDBOX_TOKEN_FILE: '/run/eku/sandbox_token', SANDBOX_EGRESS_TCP_PORTS: '0' },
      /invalid port/,
    ],
    [
      { SANDBOX_TOKEN_FILE: '/run/eku/sandbox_token', SANDBOX_WORKSPACE_MAX_ENTRIES: '0' },
      /SANDBOX_WORKSPACE_MAX_ENTRIES must be between 1/,
    ],
    [
      { SANDBOX_TOKEN_FILE: '/run/eku/sandbox_token', SANDBOX_QUOTA_CHECK_INTERVAL_MS: '50' },
      /SANDBOX_QUOTA_CHECK_INTERVAL_MS must be between 100/,
    ],
  ])('rejects %j', (env, message) => {
    expect(() => loadSandboxConfig(env, readFile)).toThrow(message);
  });

  it('allows an empty egress list', () => {
    const config = loadSandboxConfig(
      { SANDBOX_TOKEN_FILE: '/run/eku/sandbox_token', SANDBOX_EGRESS_TCP_PORTS: '' },
      readFile,
    );
    expect(config.egressTcpPorts).toEqual([]);
  });
});
