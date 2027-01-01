import os from 'node:os';
import path from 'node:path';
import type {
  BashOperations,
  EditOperations,
  ReadOperations,
  WriteOperations,
} from '@earendil-works/pi-coding-agent';
import {
  SANDBOX_BROWSER_HEADER,
  SANDBOX_COMMAND_BROWSER_HEADER,
  SANDBOX_FILE_MODIFIED_HEADER,
  SANDBOX_FILE_SIZE_HEADER,
  SANDBOX_MEMORY_HEADER,
  SANDBOX_MIN_TIMEOUT_MS,
  SANDBOX_VERSION_HEADER,
  type SandboxBashRequest,
  type SandboxBashResponse,
  type SandboxEntry,
  type SandboxFindResponse,
  type SandboxHealthStatus,
  type SandboxListResponse,
  type SandboxUsageResponse,
  SHARED_ROOT,
  sandboxAccessResponseSchema,
  sandboxBashResponseSchema,
  sandboxErrorResponseSchema,
  sandboxFindResponseSchema,
  sandboxHealthResponseSchema,
  sandboxListResponseSchema,
  sandboxMkdirResponseSchema,
  sandboxReadResponseSchema,
  sandboxRemoveResponseSchema,
  sandboxStatResponseSchema,
  sandboxTransferResponseSchema,
  sandboxUsageResponseSchema,
  sandboxWriteResponseSchema,
} from '@eku-pi/shared';
import type { z } from 'zod';
import { type Clock, RealClock } from '../util/clock.js';
import { errorText } from '../util/error-text.js';
import type { FetchLike } from '../util/fetch.js';
import type {
  OpenedFile,
  PlaceFiles,
  PlaceFilesFactory,
  SandboxBashLimits,
  SandboxClient,
  SandboxClientFactory,
  SandboxHealth,
} from './sandbox-types.js';

export interface SandboxAddress {
  baseUrl: string;
  authToken: string;
  fetchImpl?: FetchLike;
}

/** The sandbox gave no answer at all. */
export class SandboxUnreachableError extends Error {
  override name = 'SandboxUnreachableError';
}

/** Thrown for a non-2xx sandbox response; `code` follows Node's fs errors where one fits. */
export class SandboxRpcError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
    /** The HTTP status of the sandbox's answer; null when it says so in an answer of 200. */
    readonly status: number | null,
  ) {
    super(message);
    this.name = 'SandboxRpcError';
  }
}

const STATUS_CODES: Record<number, string> = { 403: 'EACCES', 404: 'ENOENT' };

/**
 * Whether the sandbox does not know the request, because it is of another version: it refuses the
 * fields, or has no such route, which it answers without a reason.
 */
export function isUnknownRequest(err: SandboxRpcError): boolean {
  return (
    (err.status === 400 && err.message.startsWith('invalid request:')) ||
    (err.status === 404 && err.code === undefined)
  );
}

function defaultFetch(input: string, init?: RequestInit): Promise<Response> {
  return fetch(input, init);
}

function trimBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

/** The caller gave up; pi's bash knows it by the message. */
export class SandboxAbortedError extends Error {
  override name = 'SandboxAbortedError';
  constructor() {
    super('aborted');
  }
}

/** The requests to the daemon. */
class SandboxRpc {
  private readonly fetchFn: FetchLike;
  private readonly baseUrl: string;

  constructor(private readonly address: SandboxAddress) {
    this.baseUrl = trimBaseUrl(address.baseUrl);
    this.fetchFn = address.fetchImpl ?? defaultFetch;
  }

  protected async post<S extends z.ZodType>(
    endpoint: string,
    body: Record<string, unknown>,
    responseSchema: S,
    signal?: AbortSignal,
  ): Promise<z.infer<S>> {
    return responseSchema.parse(await (await this.send(endpoint, body, signal)).json());
  }

  protected async send(
    endpoint: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}${endpoint}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.address.authToken}`,
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw new SandboxAbortedError();
      throw new SandboxUnreachableError(`sandbox request ${endpoint} failed: ${errorText(err)}`);
    }
    if (!res.ok) throw await this.errorFrom(endpoint, res);
    return res;
  }

  private async errorFrom(endpoint: string, res: Response): Promise<Error> {
    const text = await res.text();
    let parsed: z.infer<typeof sandboxErrorResponseSchema> | undefined;
    try {
      const result = sandboxErrorResponseSchema.safeParse(JSON.parse(text));
      if (result.success) parsed = result.data;
    } catch {
      // A body that is not JSON is reported by status below.
    }
    if (res.status === 503) {
      return new SandboxRpcError(
        `命令隔离不可用：${parsed?.reason ?? parsed?.error ?? '未知原因'}`,
        undefined,
        res.status,
      );
    }
    return parsed
      ? new SandboxRpcError(parsed.error, STATUS_CODES[res.status], res.status)
      : new SandboxRpcError(
          `sandbox ${endpoint} failed with HTTP ${res.status}`,
          undefined,
          res.status,
        );
  }
}

/**
 * Runs pi's file tools and bash inside the sandbox daemon, always as the one entity: that is what
 * keeps her tools from changing the shared files.
 */
export class SandboxRpcClient extends SandboxRpc implements SandboxClient {
  constructor(
    private readonly opts: SandboxAddress & { entityId: string; bashLimits: SandboxBashLimits },
  ) {
    super(opts);
  }

  private async fetchFile(
    absolutePath: string,
  ): Promise<{ data: Buffer; mimeType: string | null }> {
    const res = await this.post(
      '/rpc/read',
      { entityId: this.opts.entityId, path: absolutePath, encoding: 'base64' },
      sandboxReadResponseSchema,
    );
    return { data: Buffer.from(res.data, 'base64'), mimeType: res.mimeType };
  }

  async readFile(absolutePath: string): Promise<Buffer> {
    return (await this.fetchFile(absolutePath)).data;
  }

  // Not /rpc/stat, which sandboxes up to 0.1.7 do not have: chats go on with those.
  private async exists(absolutePath: string): Promise<{ isDirectory: boolean } | null> {
    const res = await this.post(
      '/rpc/access',
      { entityId: this.opts.entityId, path: absolutePath, mode: 'exists' },
      sandboxAccessResponseSchema,
    );
    return res.ok ? { isDirectory: res.isDirectory === true } : null;
  }

  async findShared(absolutePath: string): Promise<string | null> {
    // The host's path module made it absolute, on Windows with a drive and backslashes.
    const written = absolutePath.replace(/\\/g, '/').replace(/^[A-Za-z]:(?=\/)/, '');
    const own = `/workspaces/${this.opts.entityId}/`;
    const names = [
      // `shared/a.png` is /shared/a.png without its first slash.
      ...(written.startsWith(own) ? [written.slice(own.length).replace(/^shared\//, '')] : []),
      path.posix.basename(written),
    ];
    for (const name of new Set(names)) {
      const shared = `${SHARED_ROOT}/${name}`;
      try {
        if ((await this.exists(shared))?.isDirectory === false) return shared;
      } catch {
        // Only a hint is lost.
      }
    }
    return null;
  }

  private async isDirectory(absolutePath: string): Promise<boolean> {
    return (await this.exists(absolutePath))?.isDirectory === true;
  }

  private async listDirectory(absolutePath: string): Promise<Buffer> {
    const listing = await this.post(
      '/rpc/list',
      { entityId: this.opts.entityId, path: absolutePath },
      sandboxListResponseSchema,
    );
    return Buffer.from(listingText(listing), 'utf8');
  }

  private async access(absolutePath: string, mode: 'read' | 'write'): Promise<void> {
    const res = await this.post(
      '/rpc/access',
      { entityId: this.opts.entityId, path: absolutePath, mode },
      sandboxAccessResponseSchema,
    );
    if (res.ok) return;
    const shared = mode === 'read' ? await this.findShared(absolutePath) : null;
    const hint = shared === null ? '' : `, but there is ${shared}`;
    throw new SandboxRpcError(`cannot ${mode} ${absolutePath}${hint}`, 'ENOENT', null);
  }

  private async writeFile(absolutePath: string, content: string): Promise<void> {
    await this.post(
      '/rpc/write',
      { entityId: this.opts.entityId, path: absolutePath, data: content, encoding: 'utf8' },
      sandboxWriteResponseSchema,
    );
  }

  createReadOperations(): ReadOperations {
    // No createReadStream: pi then reads text through readFile, which answers for directories too.
    return {
      readFile: async (absolutePath) =>
        (await this.isDirectory(absolutePath))
          ? this.listDirectory(absolutePath)
          : this.readFile(absolutePath),
      access: (absolutePath) => this.access(absolutePath, 'read'),
      detectImageMimeType: async (absolutePath) =>
        (await this.isDirectory(absolutePath))
          ? null
          : (await this.fetchFile(absolutePath)).mimeType,
    };
  }

  createWriteOperations(): WriteOperations {
    return {
      writeFile: (absolutePath, content) => this.writeFile(absolutePath, content),
      mkdir: async (dir) => {
        await this.post(
          '/rpc/mkdir',
          { entityId: this.opts.entityId, path: dir },
          sandboxMkdirResponseSchema,
        );
      },
    };
  }

  createEditOperations(): EditOperations {
    return {
      readFile: (absolutePath) => this.readFile(absolutePath),
      writeFile: (absolutePath, content) => this.writeFile(absolutePath, content),
      access: async (absolutePath) => {
        try {
          await this.access(absolutePath, 'write');
        } catch (err) {
          // Of an error with a code pi's edit tells only that, and not where she can write instead.
          if (err instanceof SandboxRpcError && err.status === 403) throw new Error(err.message);
          throw err;
        }
      },
    };
  }

  createBashOperations(): BashOperations {
    return {
      // pi's options.env is ignored: the sandbox builds the whole environment of a run.
      exec: async (command, cwd, options) => {
        if (options.signal?.aborted) throw new SandboxAbortedError();
        const limits = this.opts.bashLimits;
        const timeoutMs =
          options.timeout === undefined
            ? limits.defaultTimeoutMs
            : Math.min(
                Math.max(Math.ceil(options.timeout * 1000), SANDBOX_MIN_TIMEOUT_MS),
                limits.maxTimeoutMs,
              );
        const request: SandboxBashRequest = {
          entityId: this.opts.entityId,
          command,
          cwd,
          timeoutMs,
          maxOutputBytes: limits.maxOutputBytes,
        };
        const res = await this.post(
          '/rpc/bash',
          request,
          sandboxBashResponseSchema,
          options.signal,
        );
        return reportBashResult(res, timeoutMs, limits.maxOutputBytes, options);
      },
    };
  }
}

/** One name per line, a directory with a trailing slash. */
function listingText({ entries, more }: SandboxListResponse): string {
  if (entries.length === 0) return '[文件夹是空的]';
  const lines = entries.map((entry) => (entry.isDirectory ? `${entry.name}/` : entry.name));
  if (more > 0) lines.push(`[还有 ${more} 项没有列出]`);
  return lines.join('\n');
}

function reportBashResult(
  res: SandboxBashResponse,
  timeoutMs: number,
  maxOutputBytes: number,
  options: { onData: (data: Buffer) => void; signal?: AbortSignal },
): { exitCode: number | null } {
  if (res.output.length > 0) options.onData(Buffer.from(res.output, 'utf8'));
  if (res.truncated) {
    options.onData(Buffer.from(`\n[输出超过 ${maxOutputBytes} 字节上限，命令已被终止]\n`, 'utf8'));
  }
  // pi formats these two messages itself; the output above is already in its buffer.
  if (res.killedReason === 'aborted' || options.signal?.aborted) throw new SandboxAbortedError();
  if (res.timedOut) throw new Error(`timeout:${timeoutMs / 1000}`);
  if (res.exitCode !== null) return { exitCode: res.exitCode };
  const signo =
    res.signal === null ? undefined : os.constants.signals[res.signal as NodeJS.Signals];
  return { exitCode: signo === undefined ? null : 128 + signo };
}

export function createSandboxClientFactory(
  opts: SandboxAddress & { bashLimits: SandboxBashLimits },
): SandboxClientFactory {
  return ({ entityId }) => new SandboxRpcClient({ ...opts, entityId });
}

/** The owner's requests for the files of one place. */
class SandboxPlaceFiles extends SandboxRpc implements PlaceFiles {
  constructor(
    address: SandboxAddress,
    private readonly place: string,
  ) {
    super(address);
  }

  async stat(path: string): Promise<SandboxEntry | null> {
    return (await this.post('/rpc/stat', this.at(path), sandboxStatResponseSchema)).entry;
  }

  list(path: string, limit: number): Promise<SandboxListResponse> {
    return this.post('/rpc/list', { ...this.at(path), limit }, sandboxListResponseSchema);
  }

  find(query: string, limit: number): Promise<SandboxFindResponse> {
    return this.post(
      '/rpc/find',
      { entityId: this.place, query, limit },
      sandboxFindResponseSchema,
    );
  }

  async open(
    path: string,
    opts: { start?: number; end?: number; signal?: AbortSignal } = {},
  ): Promise<OpenedFile> {
    const { signal, ...range } = opts;
    const res = await this.send('/rpc/file', { ...this.at(path), ...range }, signal);
    return {
      size: Number(res.headers.get(SANDBOX_FILE_SIZE_HEADER)),
      modifiedAt: Number(res.headers.get(SANDBOX_FILE_MODIFIED_HEADER)),
      body: res.body ?? new Blob().stream(),
    };
  }

  async write(path: string, bytes: Buffer): Promise<void> {
    await this.post(
      '/rpc/write',
      { ...this.at(path), data: bytes.toString('base64'), encoding: 'base64' },
      sandboxWriteResponseSchema,
    );
  }

  async makeFolder(path: string): Promise<void> {
    await this.post('/rpc/mkdir', this.at(path), sandboxMkdirResponseSchema);
  }

  transfer(
    path: string,
    to: { place: string; path: string },
    action: 'move' | 'copy',
  ): Promise<{ skipped: number }> {
    const request = {
      from: this.at(path),
      to: this.at(to.path, to.place),
      move: action === 'move',
    };
    return this.post('/rpc/transfer', request, sandboxTransferResponseSchema);
  }

  async remove(path: string): Promise<void> {
    await this.post('/rpc/remove', this.at(path), sandboxRemoveResponseSchema);
  }

  usage(): Promise<SandboxUsageResponse> {
    return this.post('/rpc/usage', { entityId: this.place }, sandboxUsageResponseSchema);
  }

  /** `./` keeps a name such as `a:b.txt` from being read as a path on a Windows drive. */
  private at(path: string, place = this.place): { entityId: string; path: string } {
    return { entityId: place, path: `./${path}` };
  }
}

export function createPlaceFilesFactory(address: SandboxAddress): PlaceFilesFactory {
  return (place) => new SandboxPlaceFiles(address, place);
}

const HEALTH_CACHE_MS = 30_000;
/** A sandbox that does not answer is often just starting. */
const UNREACHABLE_CACHE_MS = 2_000;
const HEALTH_REQUEST_TIMEOUT_MS = 5000;

/**
 * Caches the sandbox /health answer, failures included, so status pages and session setup do not
 * each hit the daemon. Concurrent callers share one request.
 */
export class SandboxHealthMonitor implements SandboxHealth {
  private readonly baseUrl: string;
  private readonly fetchFn: FetchLike;
  private readonly clock: Clock;
  private cached: SandboxHealthStatus | undefined;
  private inFlight: Promise<SandboxHealthStatus> | undefined;

  constructor(opts: { baseUrl: string; fetchImpl?: FetchLike; clock?: Clock }) {
    this.baseUrl = trimBaseUrl(opts.baseUrl);
    this.fetchFn = opts.fetchImpl ?? defaultFetch;
    this.clock = opts.clock ?? new RealClock();
  }

  get(): Promise<SandboxHealthStatus> {
    if (this.cached) {
      const cacheMs = this.cached.reachable ? HEALTH_CACHE_MS : UNREACHABLE_CACHE_MS;
      if (this.clock.now() - this.cached.checkedAt < cacheMs) return Promise.resolve(this.cached);
    }
    if (!this.inFlight) {
      this.inFlight = this.check().then((status) => {
        this.cached = status;
        this.inFlight = undefined;
        return status;
      });
    }
    return this.inFlight;
  }

  private async check(): Promise<SandboxHealthStatus> {
    try {
      const res = await this.fetchFn(`${this.baseUrl}/health`, {
        signal: AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        return { reachable: false, error: `HTTP ${res.status}`, checkedAt: this.clock.now() };
      }
      const body = sandboxHealthResponseSchema.parse(await res.json());
      const memory = res.headers.get(SANDBOX_MEMORY_HEADER);
      return {
        reachable: true,
        isolation: body.isolation,
        version: res.headers.get(SANDBOX_VERSION_HEADER),
        browser: res.headers.get(SANDBOX_BROWSER_HEADER) === 'ready',
        commandBrowser: res.headers.get(SANDBOX_COMMAND_BROWSER_HEADER) === 'ready',
        memoryLimitBytes: memory === null ? null : Number(memory),
        checkedAt: this.clock.now(),
      };
    } catch (err) {
      return {
        reachable: false,
        error: errorText(err),
        checkedAt: this.clock.now(),
      };
    }
  }
}
