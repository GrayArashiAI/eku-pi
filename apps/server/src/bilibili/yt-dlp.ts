import fsp from 'node:fs/promises';
import path from 'node:path';
import { headOf } from '@eku-pi/shared';
import type { Logger } from 'pino';
import type { z } from 'zod';
import type { AlertSink } from '../db/alerts.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import {
  childProcessEnv,
  type ProcessRunner,
  type RunProcessResult,
} from '../util/child-process.js';
import type { Clock } from '../util/clock.js';
import type { SessdataStore } from './sessdata.js';

export type YtDlpFailure =
  | 'unavailable'
  | 'timeout'
  | 'aborted'
  | 'blocked'
  | 'cooling_down'
  | 'not_found'
  | 'members_only'
  | 'output_too_large'
  | 'failed';

export type YtDlpLogin =
  { state: 'sent'; updatedAt: number } | { state: 'missing' } | { state: 'expired' };

/** What `read` gets of a run that the classification let through. */
export interface YtDlpExit {
  stdout: Buffer;
  /** stderr lines starting with 'ERROR:', each cut to ERROR_LINE_MAX_CHARS. */
  errors: string[];
  /** yt-dlp said subtitles need a login. */
  loginWarning: boolean;
  /**
   * Whether a SESSDATA cookie was passed: 'missing' when none was asked for or none is stored,
   * 'expired' when the stored one is marked expired. 'sent' names the value by the time it was
   * stored, since the owner may save another one while the run is going.
   */
  login: YtDlpLogin;
  /** The run's private directory; removed after `read` returns. */
  dir: string;
}

export type YtDlpResult<T> =
  | { ok: true; value: T }
  | { ok: false; failure: YtDlpFailure; message: string; cooldownUntil?: number };

export interface YtDlpStatus {
  /** The last probe's result; a run whose spawn fails does not change it. */
  available: boolean;
  version: string | null;
  error: string | null;
  checkedAt: number | null;
  /**
   * Set by a run that found the binary missing or not runnable after a good probe; the next
   * probe clears it.
   */
  lastSpawnError: string | null;
  /** Bilibili refused a video's request; no run starts before this time. */
  blockedUntil: number | null;
  /** Bilibili refused a search; no search starts before this time, videos still do. */
  searchBlockedUntil: number | null;
}

export interface YtDlpRequest {
  args: readonly string[];
  mode: 'video' | 'search';
  /** Pass the stored SESSDATA when it is valid. */
  useLogin: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
}

/** stdout is not JSON, or a field `read` needs is missing; `path` names it for the log. */
export class YtDlpOutputError extends Error {
  override name = 'YtDlpOutputError';

  constructor(readonly path: string) {
    super(`yt-dlp output does not fit: ${path}`);
  }
}

/** stdout as JSON checked against `schema`; throws YtDlpOutputError otherwise. */
export function parseYtDlpJson<T>(stdout: Buffer, schema: z.ZodType<T>): T {
  let json: unknown;
  try {
    json = JSON.parse(stdout.toString('utf8'));
  } catch {
    throw new YtDlpOutputError('(stdout is not JSON)');
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new YtDlpOutputError(issue && issue.path.length > 0 ? issue.path.join('.') : '(root)');
  }
  return parsed.data;
}

export const YTDLP_DIR_PREFIX = 'eku-ytdlp-';
const COOKIE_FILE = 'cookies.txt';
const ERROR_LINE_MAX_CHARS = 200;
const LOGIN_WARNING = 'Subtitles are only available when logged in';
// The HTTP status, not any 412: a search's error lines repeat the query, which may hold one. The
// search plugin words a captcha and Bilibili's own refusal codes as "blocked by server" too.
const BLOCKED_RE = [/\bHTTP ?Error 412\b/, /Request is (blocked|rejected) by server/];
const NOT_FOUND_RE = /may be deleted or geo-restricted|Video unavailable|HTTP Error 404/;
const MEMBERS_ONLY_RE =
  /supporter-only|premium member|purchase the course|This video is for premium members/;
const VERSION_RE = /^\S{1,64}$/;

/**
 * What a refusal pauses: every run, or searches alone, since Bilibili often refuses searches while
 * it still answers for videos.
 */
type BlockScope = 'runs' | 'search';

// `--version` prints one short line.
const VERSION_MAX_BYTES = 4096;
// Spawn errors that say the binary is missing or cannot be run; any other one is about the run.
const BINARY_SPAWN_ERRORS: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR', 'EACCES']);
const CONTROL_CHARACTER = /\p{Cc}/u;

/**
 * Whether chat text holds a control character. spawn refuses a NUL anywhere in argv, and a
 * search text has no use for line breaks, tabs or the rest.
 */
export function hasControlCharacter(text: string): boolean {
  return CONTROL_CHARACTER.test(text);
}

/** A Netscape cookie jar with the one cookie yt-dlp needs for logged-in Bilibili requests. */
function cookieJar(sessdata: string): string {
  return `# Netscape HTTP Cookie File\n.bilibili.com\tTRUE\t/\tTRUE\t0\tSESSDATA\t${sessdata}\n`;
}

function stderrLines(stderr: string): string[] {
  return stderr.split(/\r?\n/).filter((line) => line !== '');
}

/** A FIFO of waiters for a limited number of concurrent runs. */
class RunSlots {
  private active = 0;
  private readonly waiting: Array<{ grant: () => void }> = [];

  constructor(private readonly limit: () => number) {}

  /** Resolves when a slot is free; false when `signal` aborted first. */
  acquire(signal: AbortSignal | undefined): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    if (this.active < this.limit() && this.waiting.length === 0) {
      this.active += 1;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const waiter = {
        grant: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve(true);
        },
      };
      const onAbort = () => {
        const at = this.waiting.indexOf(waiter);
        if (at >= 0) this.waiting.splice(at, 1);
        resolve(false);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiting.push(waiter);
    });
  }

  release(): void {
    this.active -= 1;
    while (this.active < this.limit()) {
      const next = this.waiting.shift();
      if (!next) return;
      this.active += 1;
      next.grant();
    }
  }
}

/**
 * The only way the app reaches Bilibili: the yt-dlp binary, run with an argument array, no
 * shell, a minimal environment and a private directory per run. SESSDATA reaches it only as a
 * cookie file in that directory, deleted as soon as the process exits. stdout is never logged
 * or kept: format entries carry cookies and signed media URLs.
 */
export class YtDlpRunner {
  private probed: Pick<YtDlpStatus, 'available' | 'version' | 'error' | 'checkedAt'> = {
    available: false,
    version: null,
    error: null,
    checkedAt: null,
  };
  private lastSpawnError: string | null = null;
  private readonly blockedUntil: Record<BlockScope, number | null> = { runs: null, search: null };
  /** The scopes whose refusal was alerted and that no run has completed without one since. */
  private readonly blockStreaks = new Set<BlockScope>();
  private unavailableAlerted = false;
  private readonly slots: RunSlots;

  constructor(
    private readonly opts: {
      binary: string;
      run: ProcessRunner;
      sessdata: Pick<SessdataStore, 'current'>;
      settings: AppSettingsService;
      clock: Clock;
      logger: Logger;
      alerts: AlertSink;
      /** Where the per-run directories go: os.tmpdir() in production. */
      tmpRoot: string;
    },
  ) {
    this.slots = new RunSlots(() => this.opts.settings.get().bilibili.maxConcurrentRuns);
  }

  /** `yt-dlp --version`; raises YTDLP_UNAVAILABLE (once per process) when it fails. */
  async probe(): Promise<YtDlpStatus> {
    const { clock } = this.opts;
    const res = await this.opts.run(this.opts.binary, {
      args: ['--version'],
      cwd: this.opts.tmpRoot,
      env: childProcessEnv(process.env, process.platform),
      timeoutMs: this.opts.settings.get().bilibili.runTimeoutSec * 1000,
      maxStdoutBytes: VERSION_MAX_BYTES,
      maxStderrBytes: this.opts.settings.get().bilibili.stderrMaxBytes,
    });
    const version = res.stdout.toString('utf8').trim();
    const error = res.spawnError
      ? res.spawnError.message
      : res.timedOut
        ? 'yt-dlp --version timed out'
        : res.exitCode !== 0
          ? `yt-dlp --version exited with ${res.exitCode ?? res.signal}: ${res.stderr.trim().slice(-ERROR_LINE_MAX_CHARS)}`
          : VERSION_RE.test(version)
            ? null
            : 'yt-dlp --version printed no version';
    this.probed = {
      available: error === null,
      version: error === null ? version : null,
      error,
      checkedAt: clock.now(),
    };
    this.lastSpawnError = null;
    if (error === null) {
      this.opts.logger.info({ version }, 'yt-dlp is available');
    } else {
      this.opts.logger.warn({ error }, 'yt-dlp is not available');
      this.alertUnavailable(error);
    }
    return this.status();
  }

  status(): YtDlpStatus {
    return {
      ...this.probed,
      lastSpawnError: this.lastSpawnError,
      blockedUntil: this.pausedUntil('runs'),
      searchBlockedUntil: this.pausedUntil('search'),
    };
  }

  /** Removes the run directories a process that died mid-run left behind; returns how many. */
  async sweepStaleDirs(): Promise<number> {
    const entries = await fsp.readdir(this.opts.tmpRoot, { withFileTypes: true });
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(YTDLP_DIR_PREFIX)) continue;
      await fsp.rm(path.join(this.opts.tmpRoot, entry.name), { recursive: true, force: true });
      removed += 1;
    }
    return removed;
  }

  /**
   * Runs yt-dlp once: refuses while a refusal pauses its mode, waits for a slot, writes the cookie
   * file when `useLogin` and SESSDATA is valid, runs, deletes the cookie file as soon as the
   * process exits, classifies the exit by `mode`, and calls `read` when the classification lets
   * it. The directory is removed when `read` returns or throws. A `read` that throws
   * YtDlpOutputError gives 'failed'; any other error it throws is rethrown.
   */
  async run<T>(req: YtDlpRequest, read: (exit: YtDlpExit) => Promise<T>): Promise<YtDlpResult<T>> {
    const cooling = this.cooling(req.mode);
    if (cooling) return cooling;
    if (req.timeoutMs <= 0) {
      return { ok: false, failure: 'timeout', message: 'no time left to run yt-dlp' };
    }
    if (!(await this.slots.acquire(req.signal))) {
      return { ok: false, failure: 'aborted', message: 'yt-dlp run aborted while waiting' };
    }
    let dir: string | null = null;
    let slotHeld = true;
    const releaseSlot = () => {
      if (!slotHeld) return;
      slotHeld = false;
      this.slots.release();
    };
    try {
      // A run that waited behind one Bilibili refused must not try again at once.
      const late = this.cooling(req.mode);
      if (late) return late;
      dir = await fsp.mkdtemp(path.join(this.opts.tmpRoot, YTDLP_DIR_PREFIX));
      const cookiePath = path.join(dir, COOKIE_FILE);
      let login: YtDlpLogin = { state: 'missing' };
      if (req.useLogin) {
        const stored = this.opts.sessdata.current();
        if (stored.state === 'valid') {
          await fsp.writeFile(cookiePath, cookieJar(stored.value), { mode: 0o600, flag: 'wx' });
          login = { state: 'sent', updatedAt: stored.updatedAt };
        } else {
          login = { state: stored.state };
        }
      }
      const s = this.opts.settings.get().bilibili;
      let res: RunProcessResult;
      try {
        res = await this.opts.run(this.opts.binary, {
          args: [
            '--ignore-config',
            '--no-cache-dir',
            '--no-progress',
            '--encoding',
            'utf-8',
            '--sleep-requests',
            String(s.sleepRequestsSec),
            ...(login.state === 'sent' ? ['--cookies', cookiePath] : []),
            ...req.args,
          ],
          cwd: dir,
          env: {
            ...childProcessEnv(process.env, process.platform),
            HOME: dir,
            PYTHONIOENCODING: 'utf-8',
          },
          timeoutMs: req.timeoutMs,
          maxStdoutBytes: s.outputMaxBytes,
          maxStderrBytes: s.stderrMaxBytes,
          ...(req.signal ? { signal: req.signal } : {}),
        });
      } finally {
        // yt-dlp writes the jar back when it exits, so it goes only after that.
        if (login.state === 'sent') await fsp.rm(cookiePath, { force: true });
        releaseSlot();
      }

      const lines = stderrLines(res.stderr);
      const errors = lines
        .filter((l) => l.startsWith('ERROR:'))
        .map((l) => headOf(l, ERROR_LINE_MAX_CHARS));
      const exit: YtDlpExit = {
        stdout: res.stdout,
        errors,
        loginWarning: lines.some((l) => l.startsWith('WARNING:') && l.includes(LOGIN_WARNING)),
        login,
        dir,
      };
      const blocked =
        res.spawnError === null && errors.some((e) => BLOCKED_RE.some((re) => re.test(e)));
      if (blocked) {
        this.block(req.mode === 'search' ? 'search' : 'runs');
      } else if (res.spawnError === null && !res.timedOut && !res.aborted) {
        this.blockStreaks.delete(req.mode === 'search' ? 'search' : 'runs');
      }

      const failure = this.classify(req.mode, res, exit, blocked);
      if (failure) {
        this.opts.logger.info(
          { failure: failure.failure, message: failure.message, exitCode: res.exitCode },
          'yt-dlp run failed',
        );
        return failure;
      }
      try {
        return { ok: true, value: await read(exit) };
      } catch (err) {
        if (err instanceof YtDlpOutputError) {
          this.opts.logger.warn({ path: err.path }, 'yt-dlp output does not fit the reader');
          return { ok: false, failure: 'failed', message: 'yt-dlp 的输出格式和预期不一致' };
        }
        throw err;
      }
    } finally {
      releaseSlot();
      if (dir !== null) await fsp.rm(dir, { recursive: true, force: true });
    }
  }

  /** When the scope's pause ends; null when it is not paused now. */
  private pausedUntil(scope: BlockScope): number | null {
    const until = this.blockedUntil[scope];
    return until !== null && until > this.opts.clock.now() ? until : null;
  }

  private cooling(mode: YtDlpRequest['mode']): YtDlpResult<never> | null {
    const until =
      this.pausedUntil('runs') ?? (mode === 'search' ? this.pausedUntil('search') : null);
    if (until === null) return null;
    return {
      ok: false,
      failure: 'cooling_down',
      message: `Bilibili refused a request; runs pause until ${new Date(until).toISOString()}`,
      cooldownUntil: until,
    };
  }

  private block(scope: BlockScope): void {
    const s = this.opts.settings.get().bilibili;
    const now = this.opts.clock.now();
    const blockedUntil = now + s.blockedCooldownSec * 1000;
    this.blockedUntil[scope] = blockedUntil;
    this.opts.logger.warn({ scope, blockedUntil }, 'Bilibili refused a yt-dlp request');
    if (this.blockStreaks.has(scope)) return;
    this.blockStreaks.add(scope);
    const minutes = Math.ceil(s.blockedCooldownSec / 60);
    this.opts.alerts.record({
      code: 'BILIBILI_BLOCKED',
      severity: 'warn',
      source: 'bilibili:yt-dlp',
      title:
        scope === 'search'
          ? `B 站拒绝了搜索，B 站搜索暂停 ${minutes} 分钟`
          : `B 站拦截了请求（412），B 站工具暂停 ${minutes} 分钟`,
      detail: { scope, blockedUntil },
      now,
    });
  }

  private classify(
    mode: YtDlpRequest['mode'],
    res: RunProcessResult,
    exit: YtDlpExit,
    blocked: boolean,
  ): Extract<YtDlpResult<never>, { ok: false }> | null {
    if (res.spawnError) {
      const { code, message } = res.spawnError;
      if (code !== undefined && BINARY_SPAWN_ERRORS.has(code)) {
        this.lastSpawnError = message;
        this.alertUnavailable(message);
        return { ok: false, failure: 'unavailable', message };
      }
      this.opts.logger.warn({ code, error: message }, 'yt-dlp could not be started');
      return { ok: false, failure: 'failed', message: 'yt-dlp 没能启动' };
    }
    if (res.timedOut) return { ok: false, failure: 'timeout', message: 'yt-dlp timed out' };
    if (res.aborted) return { ok: false, failure: 'aborted', message: 'yt-dlp run aborted' };
    const firstError = exit.errors[0];
    if (blocked) return { ok: false, failure: 'blocked', message: firstError ?? 'blocked' };
    // A search's error lines repeat the query, so they are not read for these.
    if (mode === 'video') {
      const notFound = exit.errors.find((e) => NOT_FOUND_RE.test(e));
      if (notFound) return { ok: false, failure: 'not_found', message: notFound };
      const membersOnly = exit.errors.find((e) => MEMBERS_ONLY_RE.test(e));
      if (membersOnly) return { ok: false, failure: 'members_only', message: membersOnly };
    }
    if (res.stdoutTruncated) return this.tooLarge();
    if (res.exitCode !== 0) {
      return {
        ok: false,
        failure: 'failed',
        message: firstError ?? `yt-dlp 退出码 ${res.exitCode ?? res.signal}`,
      };
    }
    return null;
  }

  private tooLarge(): Extract<YtDlpResult<never>, { ok: false }> {
    const max = this.opts.settings.get().bilibili.outputMaxBytes;
    return { ok: false, failure: 'output_too_large', message: `yt-dlp 的输出超过了 ${max} 字节` };
  }

  private alertUnavailable(error: string): void {
    if (this.unavailableAlerted) return;
    this.unavailableAlerted = true;
    this.opts.alerts.record({
      code: 'YTDLP_UNAVAILABLE',
      severity: 'warn',
      source: 'bilibili:yt-dlp',
      title: '找不到 yt-dlp，B 站工具用不了',
      detail: { binary: this.opts.binary, error },
      now: this.opts.clock.now(),
    });
  }
}
