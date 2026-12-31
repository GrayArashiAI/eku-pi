import { type SpawnOptions, spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import type {
  SandboxPageReplyRequest,
  SandboxPageReplyResponse,
  SandboxPageRequest,
  SandboxPageResponse,
} from '@eku-pi/shared';
import { z } from 'zod';
import { buildBrowserConfinement, type RunLimits } from './isolation.js';
import { decodeOutput, type SpawnProcess } from './runner.js';
import { Semaphore } from './semaphore.js';

/** The browser did not start, or a page did not give what was asked of it. */
export class BrowserError extends Error {
  override name = 'BrowserError';
}

export interface PageBrowser {
  /** The page as its scripts left it. */
  page(req: SandboxPageRequest, signal: AbortSignal): Promise<SandboxPageResponse>;
  /** What a request that the page makes on its own was answered. */
  reply(req: SandboxPageReplyRequest, signal: AbortSignal): Promise<SandboxPageReplyResponse>;
}

/** Chrome reads commands on fd 3 and writes on fd 4, each message ended by a NUL. */
const COMMAND_FD = 3;
const MESSAGE_FD = 4;
const MAX_MESSAGE_CHARS = 32_000_000;
const CHROME_ARGS = [
  // Its own sandbox needs user namespaces, which Docker does not allow; Landlock takes its place.
  '--no-sandbox',
  '--remote-debugging-pipe',
  // Shared memory goes to TMPDIR: /dev/shm is not granted.
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-background-networking',
  '--mute-audio',
  '--disk-cache-size=1000000',
  '--accept-lang=zh-CN,zh,en',
];
/** Only text is read. They take most of the memory and of the traffic. */
const REFUSED_TYPES = ['Image', 'Media', 'Font'];

/** After its load event a page may go on loading for this long. */
const SETTLE_MS = 5_000;
/** Left for reading a page that is still loading at the end of its time. */
const READ_MS = 2_000;
/** The supervisor ends the browser in a fraction of a second. */
const KILL_GRACE_MS = 2_000;
const STDERR_CHARS = 500;

const targetSchema = z.looseObject({ targetId: z.string() });
const sessionSchema = z.looseObject({ sessionId: z.string() });
const navigationSchema = z.looseObject({ errorText: z.string().optional() });
const frameTreeSchema = z.looseObject({
  frameTree: z.looseObject({ frame: z.looseObject({ id: z.string(), loaderId: z.string() }) }),
});
const documentSchema = z.looseObject({
  root: z.looseObject({ nodeId: z.number(), documentURL: z.string() }),
});
const htmlSchema = z.looseObject({ outerHTML: z.string() });
const bodySchema = z.looseObject({ body: z.string(), base64Encoded: z.boolean() });
const messageSchema = z.looseObject({
  id: z.number().optional(),
  result: z.unknown().optional(),
  error: z.looseObject({ message: z.string() }).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
});
type Message = z.infer<typeof messageSchema>;
/** What is read of the events. The others, like those of WebSockets, may not have this shape. */
const eventSchema = z.looseObject({
  requestId: z.string().optional(),
  frameId: z.string().optional(),
  loaderId: z.string().optional(),
  name: z.string().optional(),
  type: z.string().optional(),
  response: z.looseObject({ url: z.string(), status: z.number() }).optional(),
});
type EventParams = z.infer<typeof eventSchema>;

/** Chrome's DevTools protocol over two pipes. Replies that never come are left to the caller. */
class DevTools {
  onEvent: (method: string, params: EventParams) => void = () => {};
  private lastId = 0;
  private readonly waiting = new Map<number, (message: Message) => void>();
  private parts: string[] = [];
  private partChars = 0;

  constructor(
    private readonly commands: Writable,
    messages: Readable,
    /** Ends the wait for whatever was asked. */
    readonly onLost: (err: BrowserError) => void,
  ) {
    const decoder = new StringDecoder('utf8');
    messages.on('data', (chunk: Buffer) => this.receive(decoder.write(chunk)));
    // The exit of the process says more than a pipe that broke with it.
    messages.on('error', () => {});
    commands.on('error', () => {});
  }

  async ask<T>(method: string, params: object, schema: z.ZodType<T>, session?: string): Promise<T> {
    this.lastId += 1;
    const id = this.lastId;
    const { result, error } = await new Promise<Message>((resolve) => {
      this.waiting.set(id, resolve);
      this.commands.write(`${JSON.stringify({ id, method, params, sessionId: session })}\0`);
    });
    if (error) throw new BrowserError(`${method}: ${error.message}`);
    const parsed = schema.safeParse(result);
    if (!parsed.success) throw new BrowserError(`${method}: unexpected answer`);
    return parsed.data;
  }

  private receive(text: string): void {
    const messages = text.split('\0');
    const rest = messages.pop() ?? '';
    for (const end of messages) {
      const message = [...this.parts, end].join('');
      this.parts = [];
      this.partChars = 0;
      this.handle(message);
    }
    this.parts.push(rest);
    this.partChars += rest.length;
    if (this.partChars > MAX_MESSAGE_CHARS) this.onLost(new BrowserError('the page is too large'));
  }

  private handle(text: string): void {
    let message: Message;
    try {
      message = messageSchema.parse(JSON.parse(text));
    } catch {
      this.onLost(new BrowserError('the browser sent an unreadable message'));
      return;
    }
    if (message.id !== undefined) {
      this.waiting.get(message.id)?.(message);
      this.waiting.delete(message.id);
    } else if (message.method !== undefined) {
      const params = eventSchema.safeParse(message.params ?? {});
      if (params.success) this.onEvent(message.method, params.data);
    }
  }
}

/** The one page of a browser. */
class Tab {
  onEvent: (method: string, params: EventParams) => void = () => {};

  private constructor(
    private readonly tools: DevTools,
    private readonly session: string,
  ) {}

  static async open(tools: DevTools): Promise<Tab> {
    const url = 'about:blank';
    const { targetId } = await tools.ask('Target.createTarget', { url }, targetSchema);
    const attach = { targetId, flatten: true };
    const { sessionId } = await tools.ask('Target.attachToTarget', attach, sessionSchema);
    const tab = new Tab(tools, sessionId);
    // Only this tab is attached, so every event is about it.
    tools.onEvent = (method, params) => tab.handle(method, params);
    await tab.do('Browser.setDownloadBehavior', { behavior: 'deny' });
    await tab.do('Inspector.enable');
    await tab.do('Page.enable');
    await tab.do('Network.enable');
    const patterns = REFUSED_TYPES.map((resourceType) => ({ urlPattern: '*', resourceType }));
    await tab.do('Fetch.enable', { patterns });
    return tab;
  }

  ask<T>(method: string, params: object, schema: z.ZodType<T>): Promise<T> {
    return this.tools.ask(method, params, schema, this.session);
  }

  async do(method: string, params: object = {}): Promise<void> {
    await this.ask(method, params, z.unknown());
  }

  async navigate(url: string): Promise<void> {
    const { errorText } = await this.ask('Page.navigate', { url }, navigationSchema);
    if (errorText) throw new BrowserError(`the page did not open: ${errorText}`);
  }

  private handle(method: string, params: EventParams): void {
    if (method === 'Fetch.requestPaused') {
      const refusal = { requestId: params.requestId, errorReason: 'BlockedByClient' };
      // Refused only when the page is gone, and the request with it.
      this.do('Fetch.failRequest', refusal).catch(() => {});
    } else if (method === 'Inspector.targetCrashed') {
      // The browser itself goes on, as when only the page ran out of memory.
      this.tools.onLost(new BrowserError('the page crashed'));
    } else if (method === 'Page.javascriptDialogOpening') {
      // An open dialog stops the page.
      this.do('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
    } else {
      this.onEvent(method, params);
    }
  }
}

/** Waits until the page and what it loads are there, across the redirects of its scripts. */
async function readPage(
  tab: Tab,
  req: SandboxPageRequest,
  deadline: number,
): Promise<SandboxPageResponse> {
  const { frameTree } = await tab.ask('Page.getFrameTree', {}, frameTreeSchema);
  const { id: frame, loaderId: blank } = frameTree.frame;
  const settled = Promise.withResolvers<void>();
  const cut = setTimeout(settled.resolve, deadline - READ_MS - Date.now());
  let settle: NodeJS.Timeout | undefined;
  let current = { loader: blank, status: 0, loaded: false, idle: false };
  tab.onEvent = (method, { frameId, loaderId, name, type, response }) => {
    if (frameId !== frame || loaderId === undefined || loaderId === blank) return;
    if (loaderId !== current.loader) {
      clearTimeout(settle);
      current = { loader: loaderId, status: 0, loaded: false, idle: false };
    }
    if (method === 'Network.responseReceived' && type === 'Document' && response) {
      current.status = response.status;
    } else if (method === 'Page.lifecycleEvent' && name === 'load') {
      current.loaded = true;
      settle = setTimeout(settled.resolve, SETTLE_MS);
    } else if (method === 'Page.lifecycleEvent' && name === 'networkIdle') {
      current.idle = true;
    }
    if (current.loaded && current.idle) settled.resolve();
  };
  try {
    await tab.do('Page.setLifecycleEventsEnabled', { enabled: true });
    await tab.navigate(req.url);
    await settled.promise;
  } finally {
    clearTimeout(cut);
    clearTimeout(settle);
  }
  if (current.status >= 400) throw new BrowserError(`the page answered ${current.status}`);
  const { root } = await tab.ask('DOM.getDocument', { depth: 0 }, documentSchema);
  // Its scripts led to an address that did not open, and Chrome shows a page of its own.
  if (!/^https?:/.test(root.documentURL)) throw new BrowserError('the page led nowhere');
  const { outerHTML } = await tab.ask('DOM.getOuterHTML', { nodeId: root.nodeId }, htmlSchema);
  const bytes = Buffer.from(outerHTML);
  const truncated = bytes.length > req.maxBytes;
  return {
    finalUrl: root.documentURL,
    html: truncated ? decodeOutput(bytes.subarray(0, req.maxBytes), true) : outerHTML,
    truncated,
  };
}

async function readReply(
  tab: Tab,
  req: SandboxPageReplyRequest,
  statuses: number[],
): Promise<SandboxPageReplyResponse> {
  const found = Promise.withResolvers<string>();
  const wanted = new Set<string>();
  const isWanted = (address: string) => {
    const url = URL.parse(address);
    return (
      url?.pathname === req.path &&
      Object.entries(req.query).every(([name, value]) => url.searchParams.get(name) === value)
    );
  };
  const read = async (requestId: string) => {
    const reply = await tab.ask('Network.getResponseBody', { requestId }, bodySchema);
    const body = reply.base64Encoded
      ? Buffer.from(reply.body, 'base64').toString('utf8')
      : reply.body;
    if (body !== '') found.resolve(body);
  };
  tab.onEvent = (method, { requestId, response }) => {
    if (requestId === undefined) return;
    if (method === 'Network.responseReceived' && response && isWanted(response.url)) {
      statuses.push(response.status);
      if (response.status === 200) wanted.add(requestId);
    } else if (method === 'Network.loadingFinished' && wanted.delete(requestId)) {
      // One without a body is not the wanted one; the page may ask again.
      read(requestId).catch(() => {});
    }
  };
  await tab.navigate(req.url);
  return { body: await found.promise };
}

export interface ChromeBrowserOptions {
  /** Chrome's headless shell, in a directory of its own. */
  programPath: string;
  helperPath: string;
  minAbi: number;
  egressTcpPorts: readonly number[];
  limits: RunLimits;
  spawnProcess?: SpawnProcess;
}

/**
 * Opens each page in a Chrome of its own, which is confined like a command and ends with the page:
 * nothing of one page is left for the next, and between pages no memory is taken. One page at a
 * time, others wait within their own time.
 */
export class ChromeBrowser implements PageBrowser {
  private readonly slot = new Semaphore(1);

  constructor(private readonly opts: ChromeBrowserOptions) {}

  page(req: SandboxPageRequest, signal: AbortSignal): Promise<SandboxPageResponse> {
    return this.inTab(req.timeoutMs, signal, (tab, deadline) => readPage(tab, req, deadline));
  }

  reply(req: SandboxPageReplyRequest, signal: AbortSignal): Promise<SandboxPageReplyResponse> {
    return this.inTab(req.timeoutMs, signal, (tab, _deadline, statuses) =>
      readReply(tab, req, statuses),
    );
  }

  private async inTab<T>(
    timeoutMs: number,
    signal: AbortSignal,
    use: (tab: Tab, deadline: number, statuses: number[]) => Promise<T>,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    const slot = await this.slot.acquire(signal, deadline);
    if (slot !== 'acquired') throw new BrowserError(`no turn for this page: ${slot}`);
    try {
      const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'browser-'));
      try {
        return await this.run(dataDir, { timeoutMs, deadline, signal }, use);
      } finally {
        await fsp.rm(dataDir, { recursive: true, force: true });
      }
    } finally {
      this.slot.release();
    }
  }

  private async run<T>(
    dataDir: string,
    time: { timeoutMs: number; deadline: number; signal: AbortSignal },
    use: (tab: Tab, deadline: number, statuses: number[]) => Promise<T>,
  ): Promise<T> {
    const { programPath, helperPath, spawnProcess = spawn, ...rest } = this.opts;
    const programDir = path.dirname(programPath);
    const { env, args } = buildBrowserConfinement({ ...rest, programDir, dataDir });
    const options: SpawnOptions = {
      cwd: dataDir,
      env,
      stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
    };
    const chrome = [programPath, ...CHROME_ARGS, `--user-data-dir=${path.join(dataDir, 'data')}`];
    const child = spawnProcess(helperPath, [...args, '--', ...chrome], options);

    const failed = Promise.withResolvers<never>();
    failed.promise.catch(() => {});
    const gone = Promise.withResolvers<void>();
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_CHARS);
    });
    child.on('error', (err) => {
      failed.reject(new BrowserError(`the browser did not start: ${err.message}`));
      gone.resolve();
    });
    child.on('exit', (code, signalName) => {
      const said = stderr.trim().replace(/\s+/g, ' ');
      failed.reject(new BrowserError(`the browser ended with ${signalName ?? code}: ${said}`));
      gone.resolve();
    });
    const statuses: number[] = [];
    const timer = setTimeout(() => {
      const seen = statuses.length > 0 ? `, only answers with ${statuses.join(', ')}` : '';
      failed.reject(new BrowserError(`the page took over ${time.timeoutMs} ms${seen}`));
    }, time.deadline - Date.now());
    const onAbort = () => failed.reject(new BrowserError('the page was given up'));
    if (time.signal.aborted) onAbort();
    else time.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const tools = new DevTools(
        child.stdio[COMMAND_FD] as Writable,
        child.stdio[MESSAGE_FD] as Readable,
        failed.reject,
      );
      const used = Tab.open(tools).then((tab) => use(tab, time.deadline, statuses));
      return await Promise.race([used, failed.promise]);
    } finally {
      clearTimeout(timer);
      time.signal.removeEventListener('abort', onAbort);
      child.kill('SIGTERM');
      const grace = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
      await gone.promise;
      clearTimeout(grace);
    }
  }
}
