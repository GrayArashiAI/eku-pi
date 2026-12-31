import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserError, ChromeBrowser } from './browser.js';

const URL_ = 'https://a.example/';
const never = new AbortController().signal;

interface Command {
  id: number;
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

/** A Chrome on two pipes that answers what a page needs; `navigated` plays the page. */
class FakeChrome extends EventEmitter {
  readonly commands: Command[] = [];
  readonly killed: string[] = [];
  readonly stderr = new PassThrough();
  readonly messages = new PassThrough();
  readonly stdio: unknown[];
  html = '<p>好</p>';
  url = 'https://a.example/end';
  navigation: object | null = {};
  bodies: Record<string, { body: string; base64Encoded: boolean }> = {};
  navigated: () => void = () => this.show('L1');
  args: readonly string[] = [];
  options: SpawnOptions = {};

  constructor() {
    super();
    const input = new PassThrough();
    input.on('data', (chunk: Buffer) => {
      for (const text of chunk.toString().split('\0').filter(Boolean)) this.take(JSON.parse(text));
    });
    this.stdio = [null, null, this.stderr, input, this.messages];
  }

  methods(): string[] {
    return this.commands.map((c) => c.method);
  }

  event(method: string, params: object): void {
    this.write({ method, params, sessionId: 'S' });
  }

  lifecycle(loaderId: string, ...names: string[]): void {
    for (const name of names) {
      this.event('Page.lifecycleEvent', { frameId: 'F', loaderId, name });
    }
  }

  /** The main document of a loader arrives and everything in it. */
  show(loaderId: string, status = 200): void {
    this.lifecycle(loaderId, 'init');
    const response = { url: URL_, status };
    this.event('Network.responseReceived', {
      requestId: loaderId,
      loaderId,
      frameId: 'F',
      type: 'Document',
      response,
    });
    this.lifecycle(loaderId, 'load', 'networkIdle');
  }

  /** A request of the page is answered. */
  answer(requestId: string, url: string, status: number, body: string, base64Encoded = false) {
    this.bodies[requestId] = { body, base64Encoded };
    this.event('Network.responseReceived', { requestId, response: { url, status } });
    this.event('Network.loadingFinished', { requestId });
  }

  kill(signal: string): boolean {
    this.killed.push(signal);
    setImmediate(() => this.emit('exit', null, signal));
    return true;
  }

  private write(message: object): void {
    const bytes = Buffer.from(`${JSON.stringify(message)}\0`);
    // In two parts, which may split a character.
    this.messages.write(bytes.subarray(0, bytes.length >> 1));
    this.messages.write(bytes.subarray(bytes.length >> 1));
  }

  private take(command: Command): void {
    this.commands.push(command);
    const result = this.resultOf(command);
    if (result !== null) this.write({ id: command.id, result });
    if (command.method === 'Page.navigate') this.navigated();
  }

  private resultOf({ method, params }: Command): object | null {
    switch (method) {
      case 'Target.createTarget':
        return { targetId: 'F' };
      case 'Target.attachToTarget':
        return { sessionId: 'S' };
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: 'F', loaderId: 'BLANK' } } };
      case 'Page.setLifecycleEventsEnabled':
        this.lifecycle('BLANK', 'load', 'networkIdle');
        return {};
      case 'Page.navigate':
        return this.navigation;
      case 'DOM.getDocument':
        return { root: { nodeId: 1, documentURL: this.url } };
      case 'DOM.getOuterHTML':
        return { outerHTML: this.html };
      case 'Network.getResponseBody':
        return this.bodies[String(params.requestId)] ?? {};
      default:
        return {};
    }
  }
}

function setup(...chromes: FakeChrome[]) {
  const [first = new FakeChrome()] = chromes;
  const left = chromes.length > 0 ? [...chromes] : [first];
  let started = 0;
  const browser = new ChromeBrowser({
    programPath: '/opt/browser/chrome',
    helperPath: '/helper',
    minAbi: 2,
    egressTcpPorts: [80, 443],
    limits: { nproc: 320, fsizeBytes: 1000 },
    spawnProcess: (_file, args, options) => {
      const chrome = left.shift();
      if (!chrome) throw new Error('no browser left');
      started += 1;
      Object.assign(chrome, { args, options });
      return chrome as unknown as ChildProcess;
    },
  });
  const page = (o: { timeoutMs?: number; maxBytes?: number; signal?: AbortSignal } = {}) =>
    browser.page(
      { url: URL_, timeoutMs: o.timeoutMs ?? 20_000, maxBytes: o.maxBytes ?? 1000 },
      o.signal ?? never,
    );
  const reply = (timeoutMs = 20_000) =>
    browser.reply({ url: URL_, timeoutMs, path: '/detail/', query: { id: '7' } }, never);
  return { chrome: first, page, reply, started: () => started };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

/** Lets the streams of a fake browser, and the disk, run until `done`. Its clock is a real one. */
async function until(done: () => boolean): Promise<void> {
  const end = performance.now() + 10_000;
  while (!done() && performance.now() < end) await new Promise((r) => setImmediate(r));
  expect(done()).toBe(true);
}

describe('ChromeBrowser.page', () => {
  it('reads the page in a confined browser and leaves nothing behind', async () => {
    const { chrome, page } = setup();
    chrome.html = '<p>你好</p>';
    expect(await page()).toEqual({ finalUrl: chrome.url, html: '<p>你好</p>', truncated: false });

    const { cwd, env = {} } = chrome.options;
    const dir = String(cwd);
    expect(fs.existsSync(dir)).toBe(false);
    expect(env.LANDLOCK_EXEC_RW?.split('\n')).toContain(dir);
    expect(env.LANDLOCK_EXEC_ROX?.split('\n')).toContain('/opt/browser');
    expect(env.LANDLOCK_EXEC_RO?.split('\n')).toContain('/proc');
    expect(env.LANDLOCK_EXEC_CONNECT_TCP).toBe('80,443');
    expect(env.HOME).toBe(dir);
    const [helper, command] = [chrome.args, chrome.args.slice(chrome.args.indexOf('--') + 1)];
    expect(helper).toContain('--supervise');
    expect(helper).toContain('--scope');
    expect(command[0]).toBe('/opt/browser/chrome');
    expect(command).toContain(`--user-data-dir=${path.join(dir, 'data')}`);
    expect(chrome.killed).toEqual(['SIGTERM']);
  });

  it('follows the scripts of a page to the one they lead to', async () => {
    const { chrome, page } = setup();
    let read = false;
    chrome.navigated = () => chrome.lifecycle('L1', 'init', 'load');
    const res = page().then((r) => {
      read = true;
      return r;
    });
    await until(() => chrome.methods().includes('Page.navigate'));
    // What the first page still had to do no longer counts.
    chrome.lifecycle('L2', 'init');
    await vi.advanceTimersByTimeAsync(6_000);
    chrome.event('Page.lifecycleEvent', { frameId: 'AD', loaderId: 'L3', name: 'load' });
    await new Promise((r) => setImmediate(r));
    expect(read).toBe(false);
    chrome.show('L2');
    expect((await res).html).toBe(chrome.html);
  });

  it('reads a page that goes on loading five seconds after its load event', async () => {
    const { chrome, page } = setup();
    chrome.navigated = () => chrome.lifecycle('L1', 'init', 'load');
    const res = page();
    await until(() => chrome.methods().includes('Page.navigate'));
    await new Promise((r) => setImmediate(r));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(chrome.methods()).not.toContain('DOM.getDocument');
    await vi.advanceTimersByTimeAsync(1);
    expect((await res).html).toBe(chrome.html);
  });

  it('reads what is there when the time is almost up', async () => {
    const { chrome, page } = setup();
    chrome.navigated = () => chrome.lifecycle('L1', 'init');
    const res = page({ timeoutMs: 10_000 });
    await until(() => chrome.methods().includes('Page.navigate'));
    await vi.advanceTimersByTimeAsync(8_000);
    expect((await res).html).toBe(chrome.html);
  });

  it('cuts a long page at a whole character', async () => {
    const { chrome, page } = setup();
    chrome.html = '一二三';
    expect(await page({ maxBytes: 7 })).toMatchObject({ html: '一二', truncated: true });
  });

  it('loads no pictures and lets no dialog stop the page', async () => {
    const { chrome, page } = setup();
    chrome.navigated = () => {
      chrome.event('Fetch.requestPaused', { requestId: 'P1' });
      chrome.event('Page.javascriptDialogOpening', { message: '你好' });
      chrome.show('L1');
    };
    await page();
    const of = (method: string) => chrome.commands.find((c) => c.method === method);
    expect(of('Fetch.enable')?.params.patterns).toContainEqual({
      urlPattern: '*',
      resourceType: 'Image',
    });
    expect(of('Fetch.failRequest')).toMatchObject({ params: { requestId: 'P1' }, sessionId: 'S' });
    expect(of('Page.handleJavaScriptDialog')?.params).toEqual({ accept: false });
    expect(of('Browser.setDownloadBehavior')?.params).toEqual({ behavior: 'deny' });
  });

  it('reads a page with a WebSocket, whose events have another shape', async () => {
    const { chrome, page } = setup();
    chrome.navigated = () => {
      const response = { opcode: 1, mask: false, payloadData: '你好' };
      chrome.event('Network.webSocketFrameReceived', { requestId: 'W1', timestamp: 1, response });
      chrome.show('L1');
    };
    expect(await page()).toMatchObject({ html: '<p>好</p>' });
  });

  it('says why a page could not be read', async () => {
    const refused = setup();
    refused.chrome.navigated = () => refused.chrome.show('L1', 403);
    await expect(refused.page()).rejects.toThrow('the page answered 403');

    const unknown = setup();
    unknown.chrome.navigation = { errorText: 'net::ERR_NAME_NOT_RESOLVED' };
    await expect(unknown.page()).rejects.toThrow('did not open: net::ERR_NAME_NOT_RESOLVED');

    const nowhere = setup();
    nowhere.chrome.url = 'chrome-error://chromewebdata/';
    await expect(nowhere.page()).rejects.toThrow('the page led nowhere');

    const crashed = setup();
    crashed.chrome.navigated = () => crashed.chrome.event('Inspector.targetCrashed', {});
    await expect(crashed.page()).rejects.toThrow('the page crashed');

    const hanging = setup();
    hanging.chrome.navigation = null;
    const res = hanging.page({ timeoutMs: 3_000 });
    const checked = expect(res).rejects.toThrow('the page took over 3000 ms');
    await until(() => hanging.chrome.methods().includes('Page.navigate'));
    await vi.advanceTimersByTimeAsync(3_000);
    await checked;
    expect(hanging.chrome.killed).toEqual(['SIGTERM']);
  });

  it('tells of a browser that does not start or ends on its own', async () => {
    const missing = setup();
    missing.chrome.navigation = null;
    const spawned = missing.page();
    await until(() => missing.started() === 1);
    missing.chrome.emit('error', new Error('spawn ENOENT'));
    await expect(spawned).rejects.toThrow('the browser did not start: spawn ENOENT');

    const crashed = setup();
    crashed.chrome.navigated = () => {
      crashed.chrome.stderr.write('FATAL: no\n memory');
      setImmediate(() => crashed.chrome.emit('exit', 133, null));
    };
    await expect(crashed.page()).rejects.toThrow('the browser ended with 133: FATAL: no memory');

    const broken = setup();
    broken.chrome.navigated = () => void broken.chrome.messages.write('not json\0');
    await expect(broken.page()).rejects.toThrow('unreadable message');
  });

  it('ends the browser when the page is given up', async () => {
    const { chrome, page } = setup();
    chrome.navigation = null;
    const caller = new AbortController();
    const res = page({ signal: caller.signal });
    await until(() => chrome.methods().includes('Page.navigate'));
    caller.abort();
    await expect(res).rejects.toThrow(BrowserError);
    expect(chrome.killed).toEqual(['SIGTERM']);
  });

  it('kills a browser that does not end when asked', async () => {
    const { chrome, page } = setup();
    chrome.kill = (signal) => {
      chrome.killed.push(signal);
      if (signal === 'SIGKILL') setImmediate(() => chrome.emit('exit', null, signal));
      return true;
    };
    const res = page();
    await until(() => chrome.killed.length === 1);
    await vi.advanceTimersByTimeAsync(2_000);
    await res;
    expect(chrome.killed).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('opens one page at a time, each in a browser of its own', async () => {
    const [first, second] = [new FakeChrome(), new FakeChrome()];
    first.navigated = () => {};
    second.html = '<p>二</p>';
    const { page, started } = setup(first, second);
    const one = page();
    const two = page();
    const late = page({ timeoutMs: 1_000 });
    const checked = expect(late).rejects.toThrow('no turn for this page: timeout');
    await until(() => first.methods().includes('Page.navigate'));
    await vi.advanceTimersByTimeAsync(1_000);
    await checked;
    expect(started()).toBe(1);
    first.show('L1');
    expect((await one).html).toBe('<p>好</p>');
    expect((await two).html).toBe('<p>二</p>');
    expect(started()).toBe(2);
  });
});

describe('ChromeBrowser.reply', () => {
  it('returns the reply to the wanted request and to no other', async () => {
    const { chrome, reply } = setup();
    chrome.navigated = () => {
      chrome.answer('R1', 'https://a.example/other/?id=7', 200, '别的');
      chrome.answer('R2', 'https://a.example/detail/?id=8', 200, '别人的');
      chrome.answer('R3', 'https://a.example/detail/?id=7', 403, '不行');
      chrome.answer('R4', 'https://a.example/detail/?id=7', 200, '');
      const body = Buffer.from('要的').toString('base64');
      chrome.answer('R5', 'https://b.example/detail/?x=1&id=7', 200, body, true);
    };
    expect(await reply()).toEqual({ body: '要的' });
  });

  it('says what the request was answered when nothing was of use', async () => {
    const { chrome, reply } = setup();
    chrome.navigated = () => chrome.answer('R1', 'https://a.example/detail/?id=7', 403, '不行');
    const checked = expect(reply(5_000)).rejects.toThrow(
      'the page took over 5000 ms, only answers with 403',
    );
    await until(() => chrome.methods().includes('Page.navigate'));
    await new Promise((r) => setImmediate(r));
    await vi.advanceTimersByTimeAsync(5_000);
    await checked;
  });
});
