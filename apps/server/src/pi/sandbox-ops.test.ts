import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSandboxApp, createUnavailableRunner } from '@eku-pi/sandbox';
import type { SandboxBashRequest, SandboxBashResponse } from '@eku-pi/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FetchLike } from '../util/fetch.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { createEntityReadTool } from './file-tools.js';
import {
  createPlaceFilesFactory,
  createSandboxClientFactory,
  SandboxHealthMonitor,
  SandboxRpcClient,
} from './sandbox-ops.js';
import type { SandboxBashLimits } from './sandbox-types.js';

const ENTITY = 'ent_0123456789abcdef';
const TOKEN = 'test-sandbox-token-0123';

interface Call {
  url: string;
  body: unknown;
  init: RequestInit | undefined;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function bashResponse(overrides: Partial<SandboxBashResponse> = {}): SandboxBashResponse {
  return {
    exitCode: 0,
    signal: null,
    output: '',
    timedOut: false,
    truncated: false,
    killedReason: null,
    ...overrides,
  };
}

function fakeFetch(respond: (call: Call) => Response | Promise<Response>): {
  fetch: FetchLike;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const call = { url, init, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    return respond(call);
  };
  return { fetch: fetchImpl, calls };
}

const LIMITS: SandboxBashLimits = {
  defaultTimeoutMs: 30_000,
  maxTimeoutMs: 60_000,
  maxOutputBytes: 65_536,
};

function client(fetchImpl: FetchLike) {
  return new SandboxRpcClient({
    baseUrl: 'http://sandbox.test/',
    authToken: TOKEN,
    entityId: ENTITY,
    fetchImpl,
    bashLimits: LIMITS,
  });
}

function collect() {
  const chunks: Buffer[] = [];
  return {
    onData: (data: Buffer) => chunks.push(data),
    text: () => Buffer.concat(chunks).toString('utf8'),
  };
}

describe('SandboxRpcClient bash', () => {
  it('sends the request with the auth header and returns the exit code', async () => {
    const { fetch, calls } = fakeFetch(() => json(bashResponse({ output: 'hi\n', exitCode: 3 })));
    const out = collect();
    const result = await client(fetch)
      .createBashOperations()
      .exec('echo hi', `/workspaces/${ENTITY}`, {
        onData: out.onData,
      });
    expect(result).toEqual({ exitCode: 3 });
    expect(out.text()).toBe('hi\n');
    const call = calls[0] as Call;
    expect(call.url).toBe('http://sandbox.test/rpc/bash');
    expect(new Headers(call.init?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(call.body).toEqual({
      entityId: ENTITY,
      command: 'echo hi',
      cwd: `/workspaces/${ENTITY}`,
      timeoutMs: 30_000,
      maxOutputBytes: 65_536,
    } satisfies SandboxBashRequest);
  });

  it('throws timeout:N after passing the partial output on', async () => {
    const { fetch } = fakeFetch(() =>
      json(
        bashResponse({ output: 'partial', timedOut: true, killedReason: 'timeout', exitCode: 143 }),
      ),
    );
    const out = collect();
    await expect(
      client(fetch)
        .createBashOperations()
        .exec('sleep 99', '/', { onData: out.onData, timeout: 2 }),
    ).rejects.toThrow(/^timeout:2$/);
    expect(out.text()).toBe('partial');
  });

  it('throws aborted when the run was aborted or the request was cancelled', async () => {
    const killed = fakeFetch(() => json(bashResponse({ killedReason: 'aborted', exitCode: 143 })));
    await expect(
      client(killed.fetch)
        .createBashOperations()
        .exec('x', '/', { onData: () => {} }),
    ).rejects.toThrow(/^aborted$/);

    const controller = new AbortController();
    const cancelled = fakeFetch(() => {
      controller.abort();
      throw new DOMException('This operation was aborted', 'AbortError');
    });
    await expect(
      client(cancelled.fetch)
        .createBashOperations()
        .exec('x', '/', { onData: () => {}, signal: controller.signal }),
    ).rejects.toThrow(/^aborted$/);

    const before = fakeFetch(() => json(bashResponse()));
    await expect(
      client(before.fetch)
        .createBashOperations()
        .exec('x', '/', { onData: () => {}, signal: AbortSignal.abort() }),
    ).rejects.toThrow(/^aborted$/);
    expect(before.calls).toHaveLength(0);
  });

  it('reports a signal as 128 + its number and an unknown end as null', async () => {
    const killed = fakeFetch(() => json(bashResponse({ exitCode: null, signal: 'SIGKILL' })));
    expect(
      await client(killed.fetch)
        .createBashOperations()
        .exec('x', '/', { onData: () => {} }),
    ).toEqual({
      exitCode: 128 + os.constants.signals.SIGKILL,
    });
    const unknown = fakeFetch(() => json(bashResponse({ exitCode: null, signal: null })));
    expect(
      await client(unknown.fetch)
        .createBashOperations()
        .exec('x', '/', { onData: () => {} }),
    ).toEqual({
      exitCode: null,
    });
  });

  it('clamps the timeout and sends the output limit', async () => {
    const { fetch, calls } = fakeFetch(() => json(bashResponse()));
    const ops = client(fetch).createBashOperations();
    const requestOf = (i: number) => (calls[i] as Call).body as SandboxBashRequest;
    const timeoutOf = (i: number) => requestOf(i).timeoutMs;

    await ops.exec('x', '/', { onData: () => {} });
    await ops.exec('x', '/', { onData: () => {}, timeout: 500 });
    await ops.exec('x', '/', { onData: () => {}, timeout: 0.05 });
    await ops.exec('x', '/', { onData: () => {}, timeout: 1.2345 });
    expect([timeoutOf(0), timeoutOf(1), timeoutOf(2), timeoutOf(3)]).toEqual([
      30_000, 60_000, 500, 1235,
    ]);
    expect(requestOf(0).maxOutputBytes).toBe(65_536);
  });

  it('notes an output cap kill after the output', async () => {
    const { fetch } = fakeFetch(() =>
      json(
        bashResponse({
          output: 'yyyy',
          truncated: true,
          killedReason: 'output_limit',
          exitCode: 143,
        }),
      ),
    );
    const out = collect();
    const result = await client(fetch)
      .createBashOperations()
      .exec('yes', '/', { onData: out.onData });
    expect(result).toEqual({ exitCode: 143 });
    expect(out.text()).toBe('yyyy\n[输出超过 65536 字节上限，命令已被终止]\n');
  });

  it('maps 503 to the isolation message', async () => {
    const { fetch } = fakeFetch(() =>
      json({ error: 'bash isolation unavailable: not Linux', reason: 'not Linux' }, 503),
    );
    await expect(
      client(fetch)
        .createBashOperations()
        .exec('ls', '/', { onData: () => {} }),
    ).rejects.toThrow('命令隔离不可用：not Linux');
  });

  it('rejects a response that does not match the schema', async () => {
    const { fetch } = fakeFetch(() => json({ ...bashResponse(), stdout: 'old shape' }));
    await expect(
      client(fetch)
        .createBashOperations()
        .exec('ls', '/', { onData: () => {} }),
    ).rejects.toThrow();
  });
});

describe('SandboxRpcClient files', () => {
  it('maps 404 and 403 to fs error codes', async () => {
    const { fetch } = fakeFetch((call) =>
      (call.body as { path: string }).path === 'missing'
        ? json({ error: 'file or directory not found' }, 404)
        : json({ error: 'path escapes the workspace' }, 403),
    );
    const ops = client(fetch).createReadOperations();
    await expect(ops.readFile('missing')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(ops.readFile('../x')).rejects.toMatchObject({
      code: 'EACCES',
      message: 'path escapes the workspace',
    });
  });

  it('builds a client for each entity from the factory', async () => {
    const { fetch, calls } = fakeFetch(() => json(bashResponse()));
    const factory = createSandboxClientFactory({
      baseUrl: 'http://sandbox.test',
      authToken: TOKEN,
      fetchImpl: fetch,
      bashLimits: LIMITS,
    });
    await factory({ entityId: ENTITY })
      .createBashOperations()
      .exec('ls', '/', { onData: () => {} });
    expect(calls[0]?.body).toMatchObject({ entityId: ENTITY, command: 'ls' });
  });
});

describe('SandboxRpcClient against the sandbox app', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-sandbox-ops-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function appFetch(): FetchLike {
    const app = createSandboxApp({
      workspacesRoot: root,
      authToken: TOKEN,
      runner: createUnavailableRunner('not Linux'),
      maxReadBytes: 1024 * 1024,
    });
    return async (url, init) => app.request(new URL(url).pathname, init);
  }

  function appClient() {
    return client(appFetch());
  }

  /** The character's client, and the shared files as the owner changes them. */
  function appWithShared() {
    const fetchImpl = appFetch();
    const address = { baseUrl: 'http://sandbox.test', authToken: TOKEN, fetchImpl };
    return { c: client(fetchImpl), shared: createPlaceFilesFactory(address)('shared') };
  }

  it('writes, reads, edits and creates directories through the real routes', async () => {
    const c = appClient();
    const virtual = `/workspaces/${ENTITY}`;
    await c.createWriteOperations().mkdir(`${virtual}/notes`);
    await c.createWriteOperations().writeFile(`${virtual}/notes/a.md`, '你好');
    const read = c.createReadOperations();
    await read.access(`${virtual}/notes/a.md`);
    expect((await read.readFile(`${virtual}/notes/a.md`)).toString('utf8')).toBe('你好');
    expect(await read.detectImageMimeType?.(`${virtual}/notes/a.md`)).toBeNull();
    await expect(read.access(`${virtual}/missing.md`)).rejects.toMatchObject({ code: 'ENOENT' });
    await c.createEditOperations().access(`${virtual}/notes/a.md`);
    await expect(read.readFile('/workspaces/ent_fedcba9876543210/x')).rejects.toMatchObject({
      code: 'EACCES',
    });
  });

  it('reads a directory as its names only for the read tool', async () => {
    const c = appClient();
    const virtual = `/workspaces/${ENTITY}`;
    const read = c.createReadOperations();
    const list = async (p: string) => {
      await read.access(p);
      expect(await read.detectImageMimeType?.(p)).toBeNull();
      return (await read.readFile(p)).toString('utf8');
    };
    expect(await list(virtual)).toBe('[文件夹是空的]');
    await c.createWriteOperations().writeFile(`${virtual}/notes/a.md`, '你好');
    await c.createWriteOperations().writeFile(`${virtual}/b.txt`, 'b');
    expect(await list(virtual)).toBe('b.txt\nnotes/');
    expect(await list(`${virtual}/notes`)).toBe('a.md');
    await expect(read.readFile('/workspaces/ent_fedcba9876543210')).rejects.toMatchObject({
      code: 'EACCES',
    });

    // What she sends or edits is a file.
    expect((await c.readFile(`${virtual}/b.txt`)).toString('utf8')).toBe('b');
    await expect(c.readFile(`${virtual}/notes`)).rejects.toThrow('not a regular file');
    await expect(c.createEditOperations().readFile(`${virtual}/notes`)).rejects.toThrow(
      'not a regular file',
    );
  });

  it('lists the workspace when the read tool is given the current directory', async () => {
    const c = appClient();
    const cwd = `/workspaces/${ENTITY}`;
    await c.createWriteOperations().writeFile(`${cwd}/notes/a.md`, '你好');
    await c.createWriteOperations().writeFile(`${cwd}/b.txt`, 'b');
    const tool = createEntityReadTool(cwd, {
      operations: c.createReadOperations(),
      workspace: true,
      hasBash: () => false,
    });
    const read = async (target: string) => {
      const ctx = { cwd } as Parameters<typeof tool.execute>[4];
      return (await tool.execute('call', { path: target }, undefined, undefined, ctx)).content;
    };
    for (const root of ['.', cwd]) {
      expect(await read(root)).toEqual([{ type: 'text', text: 'b.txt\nnotes/' }]);
    }
    expect(await read('notes/')).toEqual([{ type: 'text', text: 'a.md' }]);
    await expect(read('..')).rejects.toMatchObject({ code: 'EACCES' });
  });

  it('reads the shared files and changes none of them', async () => {
    const { c, shared } = appWithShared();
    await shared.write('图/新年.txt', Buffer.from('新年快乐'));
    const file = '/shared/图/新年.txt';

    expect((await c.readFile(file)).toString()).toBe('新年快乐');
    const read = c.createReadOperations();
    expect((await read.readFile('/shared')).toString()).toBe('图/');
    expect((await read.readFile('/shared/图')).toString()).toBe('新年.txt');

    // The reason is all that pi's write and edit pass on to her.
    const readOnly = /\/shared is read-only/;
    await expect(c.createWriteOperations().writeFile(file, 'x')).rejects.toThrow(readOnly);
    await expect(c.createWriteOperations().mkdir('/shared/new')).rejects.toThrow(readOnly);
    await expect(c.createEditOperations().writeFile(file, 'x')).rejects.toThrow(readOnly);
    const refused = await c
      .createEditOperations()
      .access(file)
      .catch((err: unknown) => err);
    expect(refused).toMatchObject({ message: expect.stringMatching(readOnly) });
    expect(refused).not.toHaveProperty('code');
    expect((await shared.list('', 10)).entries.map((entry) => entry.name)).toEqual(['图']);
  });

  it('knows the shared file that a wrong path may mean', async () => {
    const { c, shared } = appWithShared();
    await shared.write('a.png', Buffer.from('1'));
    await shared.write('图/b.png', Buffer.from('2'));
    const cwd = `/workspaces/${ENTITY}`;
    const meant = {
      [`${cwd}/a.png`]: '/shared/a.png',
      [`${cwd}/shared/a.png`]: '/shared/a.png',
      [`${cwd}/图/b.png`]: '/shared/图/b.png',
      [`${cwd}/notes/a.png`]: '/shared/a.png',
      '/shared/旧/a.png': '/shared/a.png',
      '/a.png': '/shared/a.png',
      [`${cwd}/b.png`]: null,
      // A folder is no file that she means.
      [`${cwd}/图`]: null,
    };
    for (const [path, found] of Object.entries(meant)) {
      expect(await c.findShared(path), path).toBe(found);
    }
    const { access } = c.createReadOperations();
    await expect(access(`${cwd}/a.png`)).rejects.toMatchObject({
      code: 'ENOENT',
      message: `cannot read ${cwd}/a.png, but there is /shared/a.png`,
    });
    await expect(access(`${cwd}/b.png`)).rejects.toThrow(/b\.png$/);
  });

  it('says how many names a long listing leaves out', async () => {
    const { fetch } = fakeFetch((call) =>
      json(
        call.url.endsWith('/rpc/access')
          ? { ok: true, isDirectory: true, byteLength: 0 }
          : {
              entries: [{ name: 'a', isDirectory: true, byteLength: null, modifiedAt: 0 }],
              more: 12,
            },
      ),
    );
    const read = client(fetch).createReadOperations();
    expect((await read.readFile(`/workspaces/${ENTITY}`)).toString('utf8')).toBe(
      'a/\n[还有 12 项没有列出]',
    );
  });

  it('gets the isolation message when the sandbox cannot run bash', async () => {
    await expect(
      appClient()
        .createBashOperations()
        .exec('ls', '/', { onData: () => {} }),
    ).rejects.toThrow('命令隔离不可用：not Linux');
  });
});

describe('SandboxHealthMonitor', () => {
  const healthy = {
    ok: true,
    isolation: { available: true, reason: null, landlockAbi: 6, tcpPorts: true, signalScope: true },
  };

  it('serves an answer for thirty seconds and then asks again', async () => {
    const clock = new VirtualClock();
    const { fetch, calls } = fakeFetch(() => json(healthy));
    const monitor = new SandboxHealthMonitor({
      baseUrl: 'http://sandbox.test/',
      fetchImpl: fetch,
      clock,
    });
    const first = await monitor.get();
    expect(first).toEqual({
      reachable: true,
      isolation: healthy.isolation,
      version: null,
      browser: false,
      commandBrowser: false,
      memoryLimitBytes: null,
      checkedAt: clock.now(),
    });
    clock.setNow(clock.now() + 29_999);
    expect(await monitor.get()).toBe(first);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://sandbox.test/health');
    clock.setNow(clock.now() + 1);
    await monitor.get();
    expect(calls).toHaveLength(2);
  });

  it('reads from the headers what the sandbox has', async () => {
    const headers = {
      'x-eku-version': '0.1.7',
      'x-eku-browser': 'ready',
      'x-eku-command-browser': 'ready',
      'x-eku-memory-limit': '5',
    };
    const { fetch } = fakeFetch(() => Response.json(healthy, { headers }));
    const monitor = new SandboxHealthMonitor({ baseUrl: 'http://sandbox.test', fetchImpl: fetch });
    expect(await monitor.get()).toMatchObject({
      version: '0.1.7',
      browser: true,
      commandBrowser: true,
      memoryLimitBytes: 5,
    });
  });

  it('shares one request between concurrent callers and caches failures', async () => {
    const clock = new VirtualClock();
    const { fetch, calls } = fakeFetch(() => {
      throw new TypeError('fetch failed');
    });
    const monitor = new SandboxHealthMonitor({
      baseUrl: 'http://sandbox.test',
      fetchImpl: fetch,
      clock,
    });
    const [a, b] = await Promise.all([monitor.get(), monitor.get()]);
    expect(a).toEqual({ reachable: false, error: 'fetch failed', checkedAt: clock.now() });
    expect(b).toBe(a);
    expect(await monitor.get()).toBe(a);
    expect(calls).toHaveLength(1);
  });

  it('asks a sandbox that did not answer again after two seconds', async () => {
    const clock = new VirtualClock();
    let up = false;
    const { fetch, calls } = fakeFetch(() => {
      if (!up) throw new TypeError('fetch failed');
      return json(healthy);
    });
    const monitor = new SandboxHealthMonitor({
      baseUrl: 'http://sandbox.test',
      fetchImpl: fetch,
      clock,
    });
    expect((await monitor.get()).reachable).toBe(false);
    up = true;
    clock.setNow(clock.now() + 1_999);
    expect((await monitor.get()).reachable).toBe(false);
    expect(calls).toHaveLength(1);
    clock.setNow(clock.now() + 1);
    expect((await monitor.get()).reachable).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('reports an unexpected body as unreachable', async () => {
    const { fetch } = fakeFetch(() => json({ ok: true }));
    const status = await new SandboxHealthMonitor({
      baseUrl: 'http://sandbox.test',
      fetchImpl: fetch,
    }).get();
    expect(status.reachable).toBe(false);
  });
});
