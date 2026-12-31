import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SANDBOX_VERSION_HEADER,
  type SandboxBashResponse,
  type SandboxListResponse,
} from '@eku-pi/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
  const app = (browser?: PageBrowser, memoryLimitBytes: number | null = null) =>
    createSandboxApp({
      workspacesRoot: os.tmpdir(),
      authToken: TOKEN,
      runner: createUnavailableRunner('none'),
      maxReadBytes: 1024,
      memoryLimitBytes,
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
    const health = await app({ page: unused, reply: unused }, 536_870_912).request('/health');
    expect(health.headers.get('x-eku-browser')).toBe('ready');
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
      procAccess: 'none',
      maxConcurrentRuns: 4,
      nproc: 320,
      browserPath: '/opt/headless-shell/headless-shell',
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
