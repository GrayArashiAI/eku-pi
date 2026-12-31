import os from 'node:os';
import type {
  BashOperations,
  EditOperations,
  ReadOperations,
  WriteOperations,
} from '@earendil-works/pi-coding-agent';
import {
  SANDBOX_BROWSER_HEADER,
  SANDBOX_MEMORY_HEADER,
  SANDBOX_MIN_TIMEOUT_MS,
  SANDBOX_VERSION_HEADER,
  type SandboxBashRequest,
  type SandboxBashResponse,
  type SandboxHealthStatus,
  type SandboxListResponse,
  sandboxAccessResponseSchema,
  sandboxBashResponseSchema,
  sandboxErrorResponseSchema,
  sandboxHealthResponseSchema,
  sandboxListResponseSchema,
  sandboxMkdirResponseSchema,
  sandboxReadResponseSchema,
  sandboxRemoveResponseSchema,
  sandboxWriteResponseSchema,
} from '@eku-pi/shared';
import type { z } from 'zod';
import { type Clock, RealClock } from '../util/clock.js';
import { errorText } from '../util/error-text.js';
import type { FetchLike } from '../util/fetch.js';
import type {
  SandboxBashLimits,
  SandboxClient,
  SandboxClientFactory,
  SandboxHealth,
  WorkspaceFiles,
  WorkspaceFilesFactory,
} from './sandbox-types.js';

export interface SandboxRpcClientOptions {
  baseUrl: string;
  authToken: string;
  entityId: string;
  fetchImpl?: FetchLike;
  bashLimits: SandboxBashLimits;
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

function defaultFetch(input: string, init?: RequestInit): Promise<Response> {
  return fetch(input, init);
}

function trimBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

function abortedError(): Error {
  return new Error('aborted');
}

/** Runs pi's file tools and bash inside the sandbox daemon of one entity. */
export class SandboxRpcClient implements SandboxClient, WorkspaceFiles {
  private readonly fetchFn: FetchLike;
  private readonly baseUrl: string;

  constructor(private readonly opts: SandboxRpcClientOptions) {
    this.baseUrl = trimBaseUrl(opts.baseUrl);
    this.fetchFn = opts.fetchImpl ?? defaultFetch;
  }

  private async post<S extends z.ZodType>(
    endpoint: string,
    body: Record<string, unknown>,
    responseSchema: S,
    signal?: AbortSignal,
  ): Promise<z.infer<S>> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}${endpoint}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.opts.authToken}`,
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw abortedError();
      throw new SandboxUnreachableError(`sandbox request ${endpoint} failed: ${errorText(err)}`);
    }
    if (!res.ok) throw await this.errorFrom(endpoint, res);
    return responseSchema.parse(await res.json());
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
    const message = parsed?.error ?? `sandbox ${endpoint} failed with HTTP ${res.status}`;
    return new SandboxRpcError(message, STATUS_CODES[res.status], res.status);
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

  async putFile(path: string, bytes: Buffer): Promise<void> {
    await this.post(
      '/rpc/write',
      { entityId: this.opts.entityId, path, data: bytes.toString('base64'), encoding: 'base64' },
      sandboxWriteResponseSchema,
    );
  }

  async stat(path: string): Promise<{ isDirectory: boolean } | null> {
    const res = await this.post(
      '/rpc/access',
      { entityId: this.opts.entityId, path, mode: 'exists' },
      sandboxAccessResponseSchema,
    );
    return res.ok ? { isDirectory: res.isDirectory === true } : null;
  }

  list(path: string): Promise<SandboxListResponse> {
    return this.post(
      '/rpc/list',
      { entityId: this.opts.entityId, path },
      sandboxListResponseSchema,
    );
  }

  async remove(path: string): Promise<void> {
    await this.post(
      '/rpc/remove',
      { entityId: this.opts.entityId, path },
      sandboxRemoveResponseSchema,
    );
  }

  private async isDirectory(absolutePath: string): Promise<boolean> {
    return (await this.stat(absolutePath))?.isDirectory === true;
  }

  private async listDirectory(absolutePath: string): Promise<Buffer> {
    return Buffer.from(listingText(await this.list(absolutePath)), 'utf8');
  }

  private async access(absolutePath: string, mode: 'read' | 'write'): Promise<void> {
    const res = await this.post(
      '/rpc/access',
      { entityId: this.opts.entityId, path: absolutePath, mode },
      sandboxAccessResponseSchema,
    );
    if (!res.ok) {
      throw new SandboxRpcError(
        mode === 'read' ? `cannot read ${absolutePath}` : `cannot write ${absolutePath}`,
        'ENOENT',
        null,
      );
    }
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
      access: (absolutePath) => this.access(absolutePath, 'write'),
    };
  }

  createBashOperations(): BashOperations {
    return {
      // pi's options.env is ignored: the sandbox builds the whole environment of a run.
      exec: async (command, cwd, options) => {
        if (options.signal?.aborted) throw abortedError();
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
  if (res.killedReason === 'aborted' || options.signal?.aborted) throw abortedError();
  if (res.timedOut) throw new Error(`timeout:${timeoutMs / 1000}`);
  if (res.exitCode !== null) return { exitCode: res.exitCode };
  const signo =
    res.signal === null ? undefined : os.constants.signals[res.signal as NodeJS.Signals];
  return { exitCode: signo === undefined ? null : 128 + signo };
}

export function createSandboxClientFactory(opts: {
  baseUrl: string;
  authToken: string;
  fetchImpl?: FetchLike;
  bashLimits: SandboxBashLimits;
}): SandboxClientFactory & WorkspaceFilesFactory {
  return ({ entityId }) =>
    new SandboxRpcClient({
      baseUrl: opts.baseUrl,
      authToken: opts.authToken,
      entityId,
      bashLimits: opts.bashLimits,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    });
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
