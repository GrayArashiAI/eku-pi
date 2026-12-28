import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Writable } from 'node:stream';
import type { SandboxBashResponse } from '@eku-pi/shared';
import { SandboxRequestError, type WorkspaceUsage } from './fs-ops.js';
import {
  buildConfinement,
  type IsolationStatus,
  type RunLimits,
  SCRIPT_FD,
  SCRIPT_HELPER_ARGS,
  SCRIPT_PROGRAM,
} from './isolation.js';

export class SandboxUnavailableError extends Error {
  constructor(readonly reason: string | null) {
    super(reason ? `bash isolation unavailable: ${reason}` : 'bash isolation unavailable');
    this.name = 'SandboxUnavailableError';
  }
}

export interface BashRunRequest {
  entityId: string;
  workspaceReal: string;
  cwdReal: string;
  command: string;
  timeoutMs: number;
  maxOutputBytes: number;
}

export interface BashRunner {
  readonly isolation: IsolationStatus;
  run(req: BashRunRequest, signal: AbortSignal): Promise<SandboxBashResponse>;
}

/** Used when the probe failed: every run is refused, there is no unconfined fallback. */
export function createUnavailableRunner(reason: string): BashRunner {
  const isolation: IsolationStatus = {
    available: false,
    reason,
    landlockAbi: null,
    tcpPorts: false,
    signalScope: false,
  };
  return {
    isolation,
    run: async () => {
      throw new SandboxUnavailableError(reason);
    },
  };
}

export type SpawnProcess = (
  file: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface LandlockRunnerOptions {
  /** The probe result; must be available. */
  isolation: IsolationStatus;
  helperPath: string;
  minAbi: number;
  egressTcpPorts: readonly number[];
  procAccess: 'none' | 'ro';
  /** Runs across all entities at once; more wait for a slot within their own timeout. */
  maxConcurrentRuns: number;
  limits: RunLimits;
  workspaceUsage: WorkspaceUsage;
  /**
   * Parent of every run's TMPDIR, outside all workspaces; /tmp is shared and never granted. In
   * the container it is root-owned (see the entrypoint), so a run cannot chmod it.
   */
  runTmpRoot: string;
  /** How often a run's workspace and TMPDIR are measured while it runs. */
  quotaCheckIntervalMs: number;
  spawnProcess?: SpawnProcess;
  /**
   * Called when a signal killed a supervisor, which may leave processes of its run behind: they
   * would outlive the entity's lock and could swap folders under a later file operation. The
   * daemon exits, and its container takes them along.
   */
  onSupervisorKilled: (signal: NodeJS.Signals) => void;
  /** Time between SIGTERM to the supervisor and SIGKILL. */
  killGraceMs?: number;
  /** Time the output pipes may stay open after the helper exited. */
  drainMs?: number;
}

/**
 * The supervisor ends the whole run as soon as it gets SIGTERM, within its freeze limit plus a
 * few walks of /proc; SIGKILL only follows if it hangs, and then any process it had not ended yet
 * would survive, so the grace is generous compared to a normal shutdown.
 */
const SUPERVISOR_KILL_GRACE_MS = 2000;
/**
 * The supervisor exits only once no process of the run is left, so the pipes close with it and
 * this only waits for Node to read what is still buffered. It runs out only when the supervisor
 * died early and left processes that hold the pipes; they must not hold the run's entity lock and
 * slot as well.
 */
const OUTPUT_DRAIN_MS = 1000;
/** Helper diagnostics kept for the error message; the helper writes one line before exiting. */
const HELPER_STDERR_LIMIT = 4096;
/** The helper's exit status for any setup failure before the command ran. */
const HELPER_SETUP_FAILURE = 125;

type KilledReason = NonNullable<SandboxBashResponse['killedReason']>;
/** Why the daemon stopped a run; a quota stop is reported as an error rather than a result. */
type StopReason = KilledReason | 'quota';

export class LandlockRunner implements BashRunner {
  readonly isolation: IsolationStatus;
  private readonly slots: Semaphore;
  private readonly spawnProcess: SpawnProcess;
  private readonly killGraceMs: number;
  private readonly drainMs: number;

  constructor(private readonly opts: LandlockRunnerOptions) {
    if (!opts.isolation.available) {
      throw new Error('LandlockRunner needs available isolation; use createUnavailableRunner');
    }
    if (!Number.isInteger(opts.maxConcurrentRuns) || opts.maxConcurrentRuns < 1) {
      throw new Error(`maxConcurrentRuns must be a positive integer: ${opts.maxConcurrentRuns}`);
    }
    if (!Number.isInteger(opts.quotaCheckIntervalMs) || opts.quotaCheckIntervalMs < 1) {
      throw new Error(
        `quotaCheckIntervalMs must be a positive integer: ${opts.quotaCheckIntervalMs}`,
      );
    }
    if (!path.isAbsolute(opts.runTmpRoot)) {
      throw new Error(`runTmpRoot must be absolute: ${opts.runTmpRoot}`);
    }
    this.isolation = opts.isolation;
    this.slots = new Semaphore(opts.maxConcurrentRuns);
    this.spawnProcess = opts.spawnProcess ?? spawn;
    this.killGraceMs = opts.killGraceMs ?? SUPERVISOR_KILL_GRACE_MS;
    this.drainMs = opts.drainMs ?? OUTPUT_DRAIN_MS;
  }

  async run(req: BashRunRequest, signal: AbortSignal): Promise<SandboxBashResponse> {
    const deadline = Date.now() + req.timeoutMs;
    const slot = await this.slots.acquire(signal, deadline);
    if (slot === 'aborted') return notRunResult('aborted');
    if (slot === 'timeout') return notRunResult('timeout');
    const runId = crypto.randomBytes(8).toString('hex');
    try {
      const runTmpDir = prepareRunTmpDir(this.opts.runTmpRoot, runId);
      try {
        const overQuota =
          (await this.opts.workspaceUsage.overQuotaReason(req.entityId, req.workspaceReal)) !==
          null;
        const { env, args } = buildConfinement({
          workspaceReal: req.workspaceReal,
          runTmpDir,
          egressTcpPorts: this.opts.egressTcpPorts,
          procAccess: this.opts.procAccess,
          limits: this.opts.limits,
          overQuota,
          minAbi: this.opts.minAbi,
        });
        // The request may have been given up while the workspace was measured.
        if (signal.aborted) return notRunResult('aborted');
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) return notRunResult('timeout');
        return await this.spawnRun({
          args: [...args, ...SCRIPT_HELPER_ARGS, '--', ...SCRIPT_PROGRAM],
          env,
          cwd: req.cwdReal,
          script: req.command,
          timeoutMs: remainingMs,
          maxOutputBytes: req.maxOutputBytes,
          signal,
          // A run over quota can only shrink its workspace; any other may write as fast as the
          // disk allows, so it is measured while it runs.
          quotaRoots: overQuota ? undefined : [req.workspaceReal, runTmpDir],
        });
      } finally {
        removeRunTmpDir(runTmpDir);
        this.opts.workspaceUsage.invalidate(req.entityId);
      }
    } finally {
      this.slots.release();
    }
  }

  private spawnRun(input: {
    args: string[];
    env: Record<string, string>;
    cwd: string;
    script: string;
    timeoutMs: number;
    maxOutputBytes: number;
    signal: AbortSignal;
    /** Trees whose usage may not pass the workspace limits while the run is active. */
    quotaRoots: readonly string[] | undefined;
  }): Promise<SandboxBashResponse> {
    return new Promise((resolve, reject) => {
      const child = this.spawnProcess(this.opts.helperPath, input.args, {
        cwd: input.cwd,
        env: input.env,
        stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      });
      const chunks: Buffer[] = [];
      let bytes = 0;
      let truncated = false;
      const helperStderr: Buffer[] = [];
      let helperStderrBytes = 0;
      let stopReason: StopReason | null = null;
      let quotaMessage = '';
      let graceTimer: NodeJS.Timeout | undefined;
      let drainTimer: NodeJS.Timeout | undefined;
      let stopQuotaWatch = () => {};
      let exited = false;
      let settled = false;

      const kill = (reason: StopReason) => {
        if (stopReason !== null || exited || settled) return;
        stopReason = reason;
        child.kill('SIGTERM');
        graceTimer = setTimeout(() => child.kill('SIGKILL'), this.killGraceMs);
      };
      const onAbort = () => kill('aborted');
      const timer = setTimeout(() => kill('timeout'), input.timeoutMs);
      const cleanup = () => {
        settled = true;
        clearTimeout(timer);
        if (graceTimer) clearTimeout(graceTimer);
        if (drainTimer) clearTimeout(drainTimer);
        stopQuotaWatch();
        input.signal.removeEventListener('abort', onAbort);
      };
      const finish = (code: number | null, signalName: NodeJS.Signals | null) => {
        if (settled) return;
        cleanup();
        const reason = stopReason;
        if (reason === 'quota') {
          reject(new SandboxRequestError(`the command was stopped: ${quotaMessage}`, 507));
          return;
        }
        // With --merge-stderr the command writes stderr into stdout, so this pipe carries only
        // the helper's own messages, which it writes when setup failed before exec.
        const diagnostics = Buffer.concat(helperStderr).toString('utf8').trim();
        if (code === HELPER_SETUP_FAILURE && diagnostics.length > 0 && reason === null) {
          reject(new Error(diagnostics));
          return;
        }
        resolve({
          exitCode: code,
          signal: signalName,
          output: decodeOutput(Buffer.concat(chunks), truncated),
          timedOut: reason === 'timeout',
          truncated,
          killedReason: reason,
        });
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        if (truncated) return;
        const room = input.maxOutputBytes - bytes;
        if (chunk.length > room) {
          chunks.push(chunk.subarray(0, room));
          bytes += room;
          truncated = true;
          // Stop the producer: dropping output while it keeps running (yes, a log loop) would
          // only burn the rest of the timeout.
          kill('output_limit');
          return;
        }
        chunks.push(chunk);
        bytes += chunk.length;
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (helperStderrBytes >= HELPER_STDERR_LIMIT) return;
        helperStderr.push(chunk.subarray(0, HELPER_STDERR_LIMIT - helperStderrBytes));
        helperStderrBytes += chunk.length;
      });
      child.on('error', (err) => {
        if (settled) return;
        cleanup();
        reject(err);
      });
      child.on('exit', (code, signalName) => {
        exited = true;
        // SIGTERM is what this runner stops a run with. The supervisor takes it as a request once
        // it is set up, so dying of it means that nothing of the run had started.
        if (signalName !== null && signalName !== 'SIGTERM') {
          this.opts.onSupervisorKilled(signalName);
        }
        // The supervisor exits last, so nothing of the run can grow the workspace any more.
        stopQuotaWatch();
        // 'close' normally follows at once; see OUTPUT_DRAIN_MS for when it does not.
        drainTimer = setTimeout(() => {
          for (const stream of child.stdio) stream?.destroy();
          finish(code, signalName);
        }, this.drainMs);
      });
      child.on('close', finish);

      if (input.signal.aborted) onAbort();
      else input.signal.addEventListener('abort', onAbort, { once: true });

      const scriptPipe = child.stdio[SCRIPT_FD] as Writable | null | undefined;
      if (!scriptPipe) {
        cleanup();
        child.kill('SIGKILL');
        reject(new Error('the helper has no script pipe on fd 3'));
        return;
      }
      // EPIPE when bash exits before reading the whole script is not an error of the run.
      scriptPipe.on('error', () => {});
      scriptPipe.end(input.script);

      if (input.quotaRoots !== undefined && !settled) {
        stopQuotaWatch = this.watchQuota(input.quotaRoots, (message) => {
          quotaMessage = message;
          kill('quota');
        });
      }
    });
  }

  /**
   * Measures roots every quotaCheckIntervalMs, each walk starting after the last one ended, and
   * calls onOver once with the reason when they pass the workspace limits. RLIMIT_FSIZE caps
   * single files only, so without this one run could fill the disk with many of them.
   */
  private watchQuota(roots: readonly string[], onOver: (message: string) => void): () => void {
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    const check = async () => {
      let message: string | null;
      try {
        message = await this.opts.workspaceUsage.overQuotaReasonNow(roots);
      } catch (err) {
        // A run whose growth cannot be measured is stopped like one over quota.
        message = `the sandbox cannot measure the workspace: ${err instanceof Error ? err.message : String(err)}`;
      }
      if (stopped) return;
      if (message === null) timer = setTimeout(check, this.opts.quotaCheckIntervalMs);
      else onOver(message);
    };
    timer = setTimeout(check, this.opts.quotaCheckIntervalMs);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }
}

function notRunResult(reason: 'aborted' | 'timeout'): SandboxBashResponse {
  return {
    exitCode: null,
    signal: null,
    output: '',
    timedOut: reason === 'timeout',
    truncated: false,
    killedReason: reason,
  };
}

/** A cut at the byte limit can split a UTF-8 character; drop the partial tail instead of U+FFFD. */
export function decodeOutput(buf: Buffer, truncated: boolean): string {
  if (!truncated) return buf.toString('utf8');
  let i = buf.length - 1;
  let continuation = 0;
  while (i >= 0 && continuation < 3 && ((buf[i] ?? 0) & 0xc0) === 0x80) {
    i--;
    continuation++;
  }
  if (i < 0) return buf.toString('utf8');
  const lead = buf[i] ?? 0;
  const needed = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return (needed > continuation + 1 ? buf.subarray(0, i) : buf).toString('utf8');
}

/**
 * Creates <runTmpRoot>/<runId>, one run's TMPDIR. Keeping it outside the workspace reserves no
 * name there, and a run cannot replace or chmod runTmpRoot: Landlock grants it only its own
 * directory, and in the container the root belongs to root.
 */
function prepareRunTmpDir(runTmpRoot: string, runId: string): string {
  fs.mkdirSync(runTmpRoot, { recursive: true, mode: 0o700 });
  // Outside the container the daemon owns the root itself, so a run can chmod it; restore it.
  const stat = fs.lstatSync(runTmpRoot);
  if (stat.uid === process.getuid?.() && (stat.mode & 0o7777) !== 0o700) {
    fs.chmodSync(runTmpRoot, 0o700);
  }
  const runDir = path.join(fs.realpathSync(runTmpRoot), runId);
  fs.mkdirSync(runDir, { mode: 0o700 });
  return runDir;
}

/** Returns false when something is left; clearRunTmpRoot retries at the next daemon start. */
function removeRunTmpDir(runDir: string): boolean {
  try {
    fs.rmSync(runDir, { recursive: true, force: true });
    return true;
  } catch {
    // A run can chmod its own directories to 000; the daemon owns them and can undo that.
    makeTreeWritable(runDir);
    try {
      fs.rmSync(runDir, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Removes what earlier runs left in runTmpRoot, which happens when the daemon died during a run.
 * Called at startup, before any run. Returns the names that could not be removed.
 */
export function clearRunTmpRoot(runTmpRoot: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(runTmpRoot);
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return [];
    throw err;
  }
  return names.filter((name) => !removeRunTmpDir(path.join(runTmpRoot, name)));
}

function makeTreeWritable(dir: string): void {
  try {
    if (!fs.lstatSync(dir).isDirectory()) return;
    fs.chmodSync(dir, 0o700);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) makeTreeWritable(path.join(dir, entry.name));
    }
  } catch {
    // Best effort; the caller retries the removal and tolerates failure.
  }
}

/** Counting semaphore whose waiters give up on abort or at their deadline. */
class Semaphore {
  private active = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(private readonly max: number) {}

  acquire(signal: AbortSignal, deadline: number): Promise<'acquired' | 'aborted' | 'timeout'> {
    if (signal.aborted) return Promise.resolve('aborted');
    if (this.active < this.max) {
      this.active++;
      return Promise.resolve('acquired');
    }
    return new Promise((resolve) => {
      const finish = (result: 'acquired' | 'aborted' | 'timeout') => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      };
      const waiter = () => finish('acquired');
      const drop = (result: 'aborted' | 'timeout') => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        finish(result);
      };
      const onAbort = () => drop('aborted');
      const timer = setTimeout(() => drop('timeout'), Math.max(0, deadline - Date.now()));
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  /** Hands the slot to the next waiter, if any, without freeing it in between. */
  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.active--;
  }
}
