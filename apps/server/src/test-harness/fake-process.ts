import fs from 'node:fs';
import path from 'node:path';
import type { ProcessRunner, RunProcessOptions, RunProcessResult } from '../util/child-process.js';
import type { Clock } from '../util/clock.js';
import { stray } from './fake-net.js';

/** Stands for the run's working directory in expected argv. */
export const CWD = '{cwd}';

/** One process a test expects, and how it ends. */
export interface FakeProcessScript {
  /** The binary; any binary when absent. */
  file?: string;
  /** The exact argv after the binary; CWD followed by '/' stands for paths in the run's cwd. */
  args: readonly string[];
  exitCode?: number;
  stdout?: string | Buffer;
  stderr?: string;
  /** The binary could not be started. */
  spawnError?: NodeJS.ErrnoException;
  /** Runs while the process runs: writes the files it would write, or looks at its inputs. */
  during?: (call: FakeProcessCall) => void | Promise<void>;
  /** Never exits by itself: only the timeout on the clock or the signal ends it. */
  hang?: boolean;
  /** Answers every matching call instead of the first one only. */
  repeat?: boolean;
}

export interface FakeProcessCall {
  file: string;
  /** argv with the cwd written as CWD. */
  args: string[];
  opts: RunProcessOptions;
  /** How the run ended when something other than the process did: its timeout or its signal. */
  killedBy: 'timeout' | 'signal' | null;
}

/** A recorded yt-dlp run in `bilibili/__fixtures__`: stdout as JSON or as text. */
export interface RecordedRun {
  exitCode: number;
  stdout: unknown;
  stderr: string;
}

const FIXTURE_DIR = path.resolve(import.meta.dirname, '../bilibili/__fixtures__');

/** Reads a recorded run by file name, without the extension. */
export function recordedRun(name: string): RecordedRun {
  return JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, `${name}.json`), 'utf8')) as RecordedRun;
}

/** A script that replays a recorded run for the given argv. */
export function replay(
  name: string,
  args: readonly string[],
  extra: Omit<FakeProcessScript, 'args'> = {},
): FakeProcessScript {
  const run = recordedRun(name);
  return {
    args,
    exitCode: run.exitCode,
    stdout: typeof run.stdout === 'string' ? run.stdout : JSON.stringify(run.stdout),
    stderr: run.stderr,
    ...extra,
  };
}

function normalise(arg: string, cwd: string): string {
  if (!arg.startsWith(cwd)) return arg;
  return `${CWD}${arg.slice(cwd.length).split(path.sep).join('/')}`;
}

function sameArgs(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((arg, i) => arg === b[i]);
}

/**
 * A ProcessRunner that replays scripted runs by their exact argv. Any other call fails the test
 * (the vitest setup collects it) and rejects. Limits apply as the real runner applies them:
 * stdout is cut at maxStdoutBytes and stderr keeps its last maxStderrBytes.
 */
export class FakeProcessRunner {
  readonly calls: FakeProcessCall[] = [];
  private readonly scripts: FakeProcessScript[];

  constructor(
    private readonly clock: Clock,
    scripts: readonly FakeProcessScript[] = [],
  ) {
    this.scripts = [...scripts];
  }

  /** Adds scripts after the ones still waiting. */
  expect(...scripts: FakeProcessScript[]): void {
    this.scripts.push(...scripts);
  }

  /** Scripts not used yet, repeating ones aside. */
  get pending(): FakeProcessScript[] {
    return this.scripts.filter((s) => !s.repeat);
  }

  readonly run: ProcessRunner = (file, opts) => this.start(file, opts);

  private async start(file: string, opts: RunProcessOptions): Promise<RunProcessResult> {
    const args = opts.args.map((arg) => normalise(arg, opts.cwd));
    const call: FakeProcessCall = { file, args, opts, killedBy: null };
    this.calls.push(call);
    const at = this.scripts.findIndex(
      (s) => (s.file === undefined || s.file === file) && sameArgs(s.args, args),
    );
    const script = this.scripts[at];
    if (!script) throw stray(`FakeProcessRunner: unexpected run ${file} ${args.join(' ')}`);
    if (!script.repeat) this.scripts.splice(at, 1);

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
    if (opts.signal?.aborted) return { ...base, aborted: true };
    if (script.spawnError) return { ...base, spawnError: script.spawnError };
    await script.during?.(call);

    const ended = script.hang ? await this.hang(call) : null;
    if (ended) return { ...base, ...ended };
    const stdout = Buffer.isBuffer(script.stdout)
      ? script.stdout
      : Buffer.from(script.stdout ?? '', 'utf8');
    const stderr = Buffer.from(script.stderr ?? '', 'utf8');
    const stdoutTruncated = stdout.length > opts.maxStdoutBytes;
    const stderrTruncated = stderr.length > opts.maxStderrBytes;
    return {
      ...base,
      exitCode: stdoutTruncated ? null : (script.exitCode ?? 0),
      signal: stdoutTruncated ? 'SIGTERM' : null,
      stdout: stdout.subarray(0, opts.maxStdoutBytes),
      stderr: (stderrTruncated ? stderr.subarray(-opts.maxStderrBytes) : stderr).toString('utf8'),
      stdoutTruncated,
      stderrTruncated,
    };
  }

  /** Waits for the run's timeout on the clock or its signal, whichever comes first. */
  private hang(call: FakeProcessCall): Promise<Partial<RunProcessResult>> {
    const { signal, timeoutMs } = call.opts;
    return new Promise((resolve) => {
      const timer = this.clock.setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        call.killedBy = 'timeout';
        resolve({ timedOut: true, signal: 'SIGTERM' });
      }, timeoutMs);
      const onAbort = () => {
        timer.cancel();
        call.killedBy = 'signal';
        resolve({ aborted: true, signal: 'SIGTERM' });
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
