import { type ChildProcess, spawn } from 'node:child_process';
import type { Clock, TimerHandle } from './clock.js';

export interface RunProcessOptions {
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  timeoutMs: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
  signal?: AbortSignal;
}

export interface RunProcessResult {
  /** null when a signal ended the process or it never started. */
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** The first maxStdoutBytes; the rest sets stdoutTruncated. */
  stdout: Buffer;
  /** The last maxStderrBytes, decoded as UTF-8, ANSI escapes removed. */
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  /**
   * The process could not be started: the binary is missing or not runnable (ENOENT, EACCES), or
   * spawn refused the arguments (a NUL byte), among others.
   */
  spawnError: NodeJS.ErrnoException | null;
}

/** Runs one child process to its end; never rejects for anything the child does. */
export type ProcessRunner = (file: string, opts: RunProcessOptions) => Promise<RunProcessResult>;

/** Time a process gets to exit after SIGTERM before it is killed outright. */
export const PROCESS_KILL_GRACE_MS = 2000;

// CSI sequences (colours, cursor moves) and OSC sequences (titles, links) that tools write when
// they believe a terminal is attached; they make error lines unreadable in logs and texts.
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences start with ESC
const ANSI_ESCAPES = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

/** The text with ANSI escape sequences removed. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPES, '');
}

/**
 * Spawns without a shell, with an argument array, the given environment only and stdin closed.
 * The timeout runs on `clock`. A timeout, an abort or stdout passing its limit ends the process
 * with SIGTERM, then SIGKILL after PROCESS_KILL_GRACE_MS; output past the limit is of no use.
 */
export function createProcessRunner(clock: Clock): ProcessRunner {
  return (file, opts) => runProcess(clock, file, opts);
}

function runProcess(
  clock: Clock,
  file: string,
  opts: RunProcessOptions,
): Promise<RunProcessResult> {
  const { signal } = opts;
  const base: RunProcessResult = {
    exitCode: null,
    signal: null,
    stdout: Buffer.alloc(0),
    stderr: '',
    timedOut: false,
    aborted: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    spawnError: null,
  };
  if (signal?.aborted) return Promise.resolve({ ...base, aborted: true });

  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(file, [...opts.args], {
        cwd: opts.cwd,
        env: { ...opts.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
    } catch (err) {
      // An invalid argument (a NUL byte, a missing cwd on some platforms) throws synchronously.
      resolve({ ...base, spawnError: err as NodeJS.ErrnoException });
      return;
    }

    const out: Buffer[] = [];
    let outBytes = 0;
    let stdoutTruncated = false;
    let errChunks: Buffer[] = [];
    let errBytes = 0;
    let stderrTruncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let graceTimer: TimerHandle | null = null;

    const terminate = () => {
      if (graceTimer !== null || child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      graceTimer = clock.setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, PROCESS_KILL_GRACE_MS);
    };
    const timer = clock.setTimeout(() => {
      timedOut = true;
      terminate();
    }, opts.timeoutMs);
    const onAbort = () => {
      aborted = true;
      terminate();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (result: Partial<RunProcessResult>) => {
      if (settled) return;
      settled = true;
      timer.cancel();
      graceTimer?.cancel();
      signal?.removeEventListener('abort', onAbort);
      const errTail = Buffer.concat(errChunks, errBytes);
      resolve({
        ...base,
        stdout: Buffer.concat(out, Math.min(outBytes, opts.maxStdoutBytes)),
        stderr: stripAnsi(errTail.toString('utf8')),
        timedOut,
        aborted,
        stdoutTruncated,
        stderrTruncated,
        ...result,
      });
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutTruncated) return;
      const room = opts.maxStdoutBytes - outBytes;
      if (chunk.length > room) {
        if (room > 0) out.push(chunk.subarray(0, room));
        outBytes += Math.max(0, room);
        stdoutTruncated = true;
        terminate();
        return;
      }
      out.push(chunk);
      outBytes += chunk.length;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      errChunks.push(chunk);
      errBytes += chunk.length;
      if (errBytes > opts.maxStderrBytes) {
        // Keeps the end, where tools write the reason they stopped.
        const tail = Buffer.concat(errChunks, errBytes).subarray(-opts.maxStderrBytes);
        errChunks = [tail];
        errBytes = tail.length;
        stderrTruncated = true;
      }
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      // Without a pid the process never started; a later error (a failed kill) is not the
      // process's result, which 'close' reports.
      if (child.pid === undefined) finish({ spawnError: err });
    });
    child.on('close', (code, exitSignal) => {
      finish({ exitCode: code, signal: exitSignal });
    });
  });
}

// Children see none of the server's keys: PATH to find their libraries, TZ and LANG so they read
// times and text as the server does, and on Windows SystemRoot to load system DLLs and TEMP and
// TMP for scratch files.
const CHILD_ENV_NAMES: readonly string[] = ['PATH', 'TZ', 'LANG'];
const WINDOWS_CHILD_ENV_NAMES: readonly string[] = ['SYSTEMROOT', 'TEMP', 'TMP'];

/**
 * The variables of `source` a child process starts with; the rest of it, every API key and the
 * master key among them, stays behind. Names keep their spelling; on Windows they match in any
 * case.
 */
export function childProcessEnv(
  source: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Record<string, string> {
  const windows = platform === 'win32';
  const kept = new Set(
    windows ? [...CHILD_ENV_NAMES, ...WINDOWS_CHILD_ENV_NAMES] : CHILD_ENV_NAMES,
  );
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    // Windows names ignore case, and PATH is usually spelled Path there.
    if (value !== undefined && kept.has(windows ? name.toUpperCase() : name)) env[name] = value;
  }
  return env;
}
