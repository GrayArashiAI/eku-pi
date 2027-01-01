import { type ChildProcess, execFileSync, type SpawnOptions, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isInsideDir, SandboxRequestError, WorkspaceUsage } from './fs-ops.js';
import { buildConfinement, type IsolationStatus, probeIsolation } from './isolation.js';
import {
  type BashRunRequest,
  clearRunTmpRoot,
  createUnavailableRunner,
  decodeOutput,
  LandlockRunner,
  type LandlockRunnerOptions,
  SandboxUnavailableError,
} from './runner.js';

const ENTITY = 'ent_0123456789abcdef';
const AVAILABLE: IsolationStatus = {
  available: true,
  reason: null,
  landlockAbi: 6,
  tcpPorts: true,
  signalScope: true,
};
const LIMITS = { nproc: 128, fsizeBytes: 1_000_000 };

describe('buildConfinement', () => {
  const base = {
    workspaceReal: '/workspaces/ent_0123456789abcdef',
    sharedReal: '/workspaces/shared',
    runTmpDir: '/workspaces/.run-tmp/r1',
    egressTcpPorts: [80, 443],
    limits: LIMITS,
    overQuota: false,
    minAbi: 2,
    landlockAbi: 3,
  };

  it('keeps paths and ports out of argv', () => {
    const { args, env } = buildConfinement({ ...base, procAccess: 'none' });
    expect(args).toEqual([
      '--min-abi',
      '2',
      '--scope',
      '--supervise',
      '--merge-stderr',
      '--nproc',
      '128',
      '--fsize',
      '1000000',
      '--oom-adj',
      '1000',
    ]);
    expect(args.join(' ')).not.toContain('workspaces');
    expect(env.LANDLOCK_EXEC_RWX).toBe(base.workspaceReal);
    expect(env.LANDLOCK_EXEC_RW?.split('\n')).toContain(base.runTmpDir);
    expect(env.LANDLOCK_EXEC_SHRINK).toBe('');
    expect(env.LANDLOCK_EXEC_RO?.split('\n')).not.toContain('/proc');
    expect(env.LANDLOCK_EXEC_CONNECT_TCP).toBe('80,443');
    expect(env).toMatchObject({
      HOME: base.workspaceReal,
      TMPDIR: base.runTmpDir,
      LANG: 'C.UTF-8',
      PLAYWRIGHT_BROWSERS_PATH: '/usr/local/lib/playwright/browsers',
    });
  });

  it('grants /proc read-only when asked to', () => {
    const { env } = buildConfinement({ ...base, procAccess: 'ro' });
    expect(env.LANDLOCK_EXEC_RO?.split('\n')).toContain('/proc');
  });

  it('lets a run over quota only shrink its workspace and TMPDIR', () => {
    const { args, env } = buildConfinement({ ...base, procAccess: 'none', overQuota: true });
    expect(args[args.indexOf('--fsize') + 1]).toBe('0');
    expect(env.LANDLOCK_EXEC_SHRINK?.split('\n')).toEqual([base.workspaceReal, base.runTmpDir]);
    expect(env.LANDLOCK_EXEC_RWX).toBe('');
    expect(env.LANDLOCK_EXEC_RW?.split('\n')).not.toContain(base.runTmpDir);
    expect(env.LANDLOCK_EXEC_CONNECT_TCP).toBe('80,443');
  });

  it.each([false, true])('lets a run only read the shared folder (over quota: %s)', (overQuota) => {
    const { env } = buildConfinement({ ...base, procAccess: 'none', overQuota });
    const granted = Object.entries(env).filter(([, paths]) =>
      paths.split('\n').includes(base.sharedReal),
    );
    expect(granted.map(([name]) => name)).toEqual(['LANDLOCK_EXEC_RO']);
  });

  it('refuses truncation by path where Landlock does not cover it', () => {
    const flags = (landlockAbi: number | null) =>
      buildConfinement({ ...base, procAccess: 'none', landlockAbi }).args;
    expect(flags(2)).toContain('--deny-truncate');
    expect(flags(null)).toContain('--deny-truncate');
    expect(flags(3)).not.toContain('--deny-truncate');
  });

  it('rejects a path the helper could not represent', () => {
    expect(() =>
      buildConfinement({ ...base, workspaceReal: '/w/a\nb', procAccess: 'none' }),
    ).toThrow(/cannot contain a newline/);
  });
});

describe('decodeOutput', () => {
  it('drops a character split at the byte limit', () => {
    const full = Buffer.from('ab你', 'utf8');
    expect(decodeOutput(full.subarray(0, 4), true)).toBe('ab');
    expect(decodeOutput(full, true)).toBe('ab你');
    expect(decodeOutput(Buffer.from('😀', 'utf8').subarray(0, 3), true)).toBe('');
  });
});

describe('createUnavailableRunner', () => {
  it('reports the reason and refuses every run', async () => {
    const runner = createUnavailableRunner('not Linux');
    expect(runner.isolation).toEqual({
      available: false,
      reason: 'not Linux',
      landlockAbi: null,
      tcpPorts: false,
      signalScope: false,
    });
    await expect(
      runner.run(
        {
          entityId: ENTITY,
          workspaceReal: '/w',
          sharedReal: '/s',
          cwdReal: '/w',
          command: 'ls',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
        },
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(SandboxUnavailableError);
  });
});

describe.runIf(process.platform !== 'linux')('probeIsolation off Linux', () => {
  it('is unavailable', async () => {
    const status = await probeIsolation({
      helperPath: '/usr/local/libexec/eku/landlock-exec',
      minAbi: 2,
      workspacesRoot: os.tmpdir(),
      daemonPort: 4100,
      egressTcpPorts: [80, 443],
      limits: LIMITS,
    });
    expect(status).toEqual({
      available: false,
      reason: 'not Linux',
      landlockAbi: null,
      tcpPorts: false,
      signalScope: false,
    });
  });
});

class FakeStream extends EventEmitter {
  destroyed = false;

  destroy(): void {
    this.destroyed = true;
  }
}

/** A child process driven by the test: it emits output and exits when told to. */
class FakeChild extends EventEmitter {
  readonly stdout = new FakeStream();
  readonly stderr = new FakeStream();
  readonly script: string[] = [];
  readonly stdio: unknown[];
  readonly signals: string[] = [];
  onKill: (signal: string) => void = () => {};

  constructor(withScriptPipe: boolean) {
    super();
    const scriptPipe = Object.assign(new FakeStream(), {
      end: (text: string) => {
        this.script.push(text);
      },
    });
    this.stdio = [null, this.stdout, this.stderr, withScriptPipe ? scriptPipe : undefined];
  }

  kill(signal: string): boolean {
    this.signals.push(signal);
    this.onKill(signal);
    return true;
  }

  exit(code: number | null, signal: string | null = null): void {
    setImmediate(() => {
      this.emit('exit', code, signal);
      this.emit('close', code, signal);
    });
  }

  /** The helper exits while processes it left behind keep the output pipes open. */
  exitKeepingPipes(code: number | null, signal: string | null = null): void {
    setImmediate(() => this.emit('exit', code, signal));
  }
}

interface SpawnCall {
  file: string;
  args: readonly string[];
  options: SpawnOptions;
  child: FakeChild;
  tmpDirExisted: boolean;
}

describe('LandlockRunner with a fake helper', () => {
  let root: string;
  let workspace: string;
  let shared: string;
  let runTmpRoot: string;
  let calls: SpawnCall[];
  let killedBy: string[];
  let behave: (child: FakeChild) => void;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'eku-runner-')));
    workspace = path.join(root, ENTITY);
    shared = path.join(root, 'shared');
    runTmpRoot = path.join(root, '.run-tmp');
    fs.mkdirSync(workspace);
    fs.mkdirSync(shared, { mode: 0o700 });
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'hello\n');
    calls = [];
    killedBy = [];
    behave = (child) => child.exit(0);
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeRunner(overrides: Partial<LandlockRunnerOptions> = {}): LandlockRunner {
    return new LandlockRunner({
      isolation: AVAILABLE,
      helperPath: '/helper',
      minAbi: 2,
      egressTcpPorts: [443],
      procAccess: 'none',
      maxConcurrentRuns: 4,
      limits: LIMITS,
      workspaceUsage: new WorkspaceUsage({ quotaBytes: 1_000_000, maxEntries: 1000 }),
      runTmpRoot,
      quotaCheckIntervalMs: 10,
      killGraceMs: 30,
      drainMs: 1000,
      onSupervisorKilled: (signalName) => killedBy.push(signalName),
      spawnProcess: (file, args, options) => {
        const child = new FakeChild(Array.isArray(options.stdio) && options.stdio.length === 4);
        const tmp = (options.env as Record<string, string>).TMPDIR as string;
        calls.push({ file, args, options, child, tmpDirExisted: fs.existsSync(tmp) });
        // A real child produces output only after spawn returned and listeners are attached.
        setImmediate(() => behave(child));
        return child as unknown as ChildProcess;
      },
      ...overrides,
    });
  }

  function request(overrides: Partial<BashRunRequest> = {}): BashRunRequest {
    return {
      entityId: ENTITY,
      workspaceReal: workspace,
      sharedReal: shared,
      cwdReal: workspace,
      command: 'echo hi',
      timeoutMs: 5000,
      maxOutputBytes: 1024,
      ...overrides,
    };
  }

  const signal = () => new AbortController().signal;

  it('refuses to construct without isolation', () => {
    expect(() =>
      makeRunner({ isolation: { ...AVAILABLE, available: false, reason: 'x' } }),
    ).toThrow();
  });

  it('runs bash reading the script from fd 3', async () => {
    behave = (child) => {
      child.stdout.emit('data', Buffer.from('hi\n'));
      child.exit(0);
    };
    const result = await makeRunner().run(request(), signal());
    expect(result).toEqual({
      exitCode: 0,
      signal: null,
      output: 'hi\n',
      timedOut: false,
      truncated: false,
      killedReason: null,
    });
    const call = calls[0] as SpawnCall;
    expect(call.file).toBe('/helper');
    const separator = call.args.indexOf('--');
    expect(call.args.slice(separator - 2)).toEqual([
      '--script-fd',
      '3',
      '--',
      '/bin/bash',
      '--noprofile',
      '--norc',
      '/dev/fd/3',
    ]);
    expect(call.child.script).toEqual(['echo hi']);
    expect(call.options.cwd).toBe(workspace);
    expect(call.tmpDirExisted).toBe(true);
    // The per-run TMPDIR is gone afterwards.
    expect(fs.readdirSync(runTmpRoot)).toEqual([]);
  });

  it.runIf(process.platform !== 'win32')(
    'restores the mode of a TMPDIR root the daemon owns',
    async () => {
      await makeRunner().run(request(), signal());
      fs.chmodSync(runTmpRoot, 0o000);
      const result = await makeRunner().run(request(), signal());
      expect(result.exitCode).toBe(0);
      expect(fs.statSync(runTmpRoot).mode & 0o7777).toBe(0o700);
    },
  );

  it.runIf(process.platform !== 'win32')(
    'restores the modes of the shared files after a run, also one that failed',
    async () => {
      const folder = path.join(shared, 'pictures');
      const file = path.join(folder, 'a.png');
      const outside = path.join(root, 'outside');
      fs.mkdirSync(folder, { mode: 0o700 });
      for (const written of [file, outside]) fs.writeFileSync(written, 'x', { mode: 0o600 });
      fs.symlinkSync(outside, path.join(shared, 'link'));
      const modeOf = (entry: string) => fs.statSync(entry).mode & 0o7777;
      const run = async (exitCode: number, diagnostics: string) => {
        behave = (child) => {
          fs.chmodSync(file, 0o777);
          fs.chmodSync(folder, 0o000);
          fs.chmodSync(outside, 0o644);
          child.stderr.emit('data', Buffer.from(diagnostics));
          child.exit(exitCode);
        };
        return makeRunner().run(request(), signal());
      };
      await run(0, '');
      expect([modeOf(folder), modeOf(file)]).toEqual([0o700, 0o600]);
      expect(modeOf(outside)).toBe(0o644);
      await expect(run(125, 'landlock-exec: no')).rejects.toThrow('landlock-exec: no');
      expect([modeOf(folder), modeOf(file)]).toEqual([0o700, 0o600]);
    },
  );

  it('forgets what was measured of the shared files during a run', async () => {
    const workspaceUsage = new WorkspaceUsage({ quotaBytes: 1_000_000, maxEntries: 1000 });
    const entries = async () => {
      const measured = await workspaceUsage.measure('shared', shared);
      return measured.kind === 'counted' ? measured.entries : measured.kind;
    };
    behave = async (child) => {
      expect(await entries()).toBe(0);
      // Stands for a folder that the run had locked until now.
      fs.writeFileSync(path.join(shared, 'a.png'), 'x');
      child.exit(0);
    };
    await makeRunner({ workspaceUsage }).run(request(), signal());
    expect(await entries()).toBe(1);
  });

  it('clears TMPDIRs that runs left when the daemon died', async () => {
    expect(await clearRunTmpRoot(runTmpRoot)).toEqual([]);
    fs.mkdirSync(path.join(runTmpRoot, 'a1', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(runTmpRoot, 'a1', 'deep', 'f'), 'x');
    fs.chmodSync(path.join(runTmpRoot, 'a1'), 0o000);
    fs.mkdirSync(path.join(runTmpRoot, 'b2'));
    expect(await clearRunTmpRoot(runTmpRoot)).toEqual([]);
    expect(fs.readdirSync(runTmpRoot)).toEqual([]);
  });

  it('keeps TMPDIR outside the workspace and leaves a file named .tmp alone', async () => {
    fs.writeFileSync(path.join(workspace, '.tmp'), 'precious notes');
    const result = await makeRunner().run(request({ command: 'ls' }), signal());
    expect(result.exitCode).toBe(0);
    const tmp = ((calls[0] as SpawnCall).options.env as Record<string, string>).TMPDIR as string;
    expect(path.dirname(tmp)).toBe(runTmpRoot);
    expect(isInsideDir(workspace, tmp)).toBe(false);
    expect(fs.readFileSync(path.join(workspace, '.tmp'), 'utf8')).toBe('precious notes');
  });

  it('removes what a run left in its TMPDIR, unreadable directories included', async () => {
    behave = (child) => {
      const tmp = ((calls.at(-1) as SpawnCall).options.env as Record<string, string>)
        .TMPDIR as string;
      fs.mkdirSync(path.join(tmp, 'locked', 'deep'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'locked', 'deep', 'f'), 'x');
      fs.chmodSync(path.join(tmp, 'locked'), 0o000);
      child.exit(0);
    };
    await makeRunner().run(request(), signal());
    expect(fs.readdirSync(runTmpRoot)).toEqual([]);
  });

  it('kills the run at the output limit', async () => {
    behave = (child) => {
      child.onKill = (sig) => {
        if (sig === 'SIGTERM') child.exit(137);
      };
      child.stdout.emit('data', Buffer.alloc(1000, 0x79));
      child.stdout.emit('data', Buffer.alloc(1000, 0x79));
    };
    const result = await makeRunner().run(request(), signal());
    expect(result).toMatchObject({
      truncated: true,
      killedReason: 'output_limit',
      timedOut: false,
      exitCode: 137,
    });
    expect(result.output).toHaveLength(1024);
    expect(calls[0]?.child.signals).toEqual(['SIGTERM']);
  });

  it('times out with SIGTERM and follows with SIGKILL when the supervisor hangs', async () => {
    // The clock stands still while the run is prepared, however long the disk takes.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const spawned = new Promise<FakeChild>((resolve) => {
      behave = (child) => {
        child.onKill = (sig) => {
          if (sig === 'SIGKILL') child.exit(null, 'SIGKILL');
        };
        resolve(child);
      };
    });
    const run = makeRunner({ killGraceMs: 30 }).run(request({ timeoutMs: 50 }), signal());
    const child = await spawned;
    vi.advanceTimersByTime(49);
    expect(child.signals).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(child.signals).toEqual(['SIGTERM']);
    expect(killedBy).toEqual([]);
    vi.advanceTimersByTime(30);
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(await run).toMatchObject({
      timedOut: true,
      killedReason: 'timeout',
      exitCode: null,
      signal: 'SIGKILL',
    });
    expect(killedBy).toEqual(['SIGKILL']);
  });

  it('reports a supervisor its own command killed, while the entity is still locked', async () => {
    behave = (child) => child.exit(null, 'SIGKILL');
    let settled = false;
    const run = makeRunner({
      onSupervisorKilled: (signalName) => killedBy.push(`${signalName} settled=${settled}`),
    }).run(request({ command: 'kill -9 $PPID' }), signal());
    void run.finally(() => {
      settled = true;
    });
    await run;
    expect(killedBy).toEqual(['SIGKILL settled=false']);
  });

  it('stops the run when the request is aborted', async () => {
    const controller = new AbortController();
    behave = (child) => {
      child.onKill = () => child.exit(137);
      setTimeout(() => controller.abort(), 10);
    };
    const result = await makeRunner().run(request(), controller.signal);
    expect(result).toMatchObject({ killedReason: 'aborted', timedOut: false });
  });

  it('does not report a supervisor that SIGTERM ended before the run started', async () => {
    const controller = new AbortController();
    behave = (child) => {
      child.onKill = (signalName) => child.exit(null, signalName as NodeJS.Signals);
      controller.abort();
    };
    const result = await makeRunner().run(request(), controller.signal);
    expect(result).toMatchObject({ killedReason: 'aborted', signal: 'SIGTERM' });
    expect(killedBy).toEqual([]);
  });

  it('starts nothing for a request given up while the workspace was measured', async () => {
    const controller = new AbortController();
    const workspaceUsage = new WorkspaceUsage({ quotaBytes: 1_000_000, maxEntries: 1000 });
    vi.spyOn(workspaceUsage, 'overQuotaReason').mockImplementation(async () => {
      controller.abort();
      return null;
    });
    const result = await makeRunner({ workspaceUsage }).run(request(), controller.signal);
    expect(result).toMatchObject({ killedReason: 'aborted', exitCode: null });
    expect(calls).toEqual([]);
  });

  it('reports a helper setup failure as an error', async () => {
    behave = (child) => {
      child.stderr.emit(
        'data',
        Buffer.from('landlock-exec: landlock_restrict_self: Operation not permitted\n'),
      );
      child.exit(125);
    };
    await expect(makeRunner().run(request(), signal())).rejects.toThrow(/landlock_restrict_self/);
  });

  it('treats exit code 125 from the command itself as a normal result', async () => {
    behave = (child) => child.exit(125);
    const result = await makeRunner().run(request(), signal());
    expect(result.exitCode).toBe(125);
  });

  it('lets a run over quota only shrink the workspace', async () => {
    fs.writeFileSync(path.join(workspace, 'big.bin'), Buffer.alloc(200_000));
    const usage = new WorkspaceUsage({ quotaBytes: 100_000, maxEntries: 1000 });
    const runner = makeRunner({ workspaceUsage: usage });
    await runner.run(request(), signal());
    const first = calls[0] as SpawnCall;
    expect(first.args[first.args.indexOf('--fsize') + 1]).toBe('0');
    const env = first.options.env as Record<string, string>;
    expect(env.LANDLOCK_EXEC_SHRINK?.split('\n')).toContain(workspace);
    expect(env.LANDLOCK_EXEC_RWX).toBe('');
    fs.rmSync(path.join(workspace, 'big.bin'));
    await runner.run(request(), signal());
    const next = calls[1] as SpawnCall;
    expect(next.args[next.args.indexOf('--fsize') + 1]).toBe(String(LIMITS.fsizeBytes));
    expect((next.options.env as Record<string, string>).LANDLOCK_EXEC_RWX).toBe(workspace);
  });

  it('counts directories and empty files toward the entry limit', async () => {
    for (let i = 0; i < 6; i++) {
      fs.mkdirSync(path.join(workspace, `d${i}`));
      fs.writeFileSync(path.join(workspace, `e${i}`), '');
    }
    const usage = new WorkspaceUsage({ quotaBytes: 1_000_000, maxEntries: 10 });
    await makeRunner({ workspaceUsage: usage }).run(request(), signal());
    const args = calls[0]?.args ?? [];
    expect(args[args.indexOf('--fsize') + 1]).toBe('0');
  });

  it('stops a run that takes the workspace over quota while it runs', async () => {
    const usage = new WorkspaceUsage({ quotaBytes: 100_000, maxEntries: 1000 });
    behave = (child) => {
      child.onKill = (sig) => {
        if (sig === 'SIGTERM') child.exit(137);
      };
      fs.writeFileSync(path.join(workspace, 'grown.bin'), Buffer.alloc(200_000));
    };
    const run = makeRunner({ workspaceUsage: usage }).run(request(), signal());
    await expect(run).rejects.toBeInstanceOf(SandboxRequestError);
    await expect(run).rejects.toMatchObject({
      statusCode: 507,
      message: expect.stringMatching(/^the command was stopped: the workspace is full/),
    });
    expect(calls[0]?.child.signals).toEqual(['SIGTERM']);
  });

  it('counts the TMPDIR of a run while it runs', async () => {
    const usage = new WorkspaceUsage({ quotaBytes: 1_000_000, maxEntries: 10 });
    behave = (child) => {
      child.onKill = (sig) => {
        if (sig === 'SIGTERM') child.exit(137);
      };
      const tmp = ((calls.at(-1) as SpawnCall).options.env as Record<string, string>)
        .TMPDIR as string;
      for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(tmp, `t${i}`), '');
    };
    await expect(
      makeRunner({ workspaceUsage: usage }).run(request(), signal()),
    ).rejects.toMatchObject({ statusCode: 507, message: expect.stringMatching(/too many files/) });
  });

  it('settles when the helper exits but left processes hold its pipes', async () => {
    behave = (child) => {
      child.stdout.emit('data', Buffer.from('partial'));
      child.exitKeepingPipes(null, 'SIGKILL');
    };
    const result = await makeRunner({ drainMs: 20 }).run(request(), signal());
    expect(result).toMatchObject({ exitCode: null, signal: 'SIGKILL', output: 'partial' });
    expect(calls[0]?.child.stdout.destroyed).toBe(true);
    expect(fs.readdirSync(runTmpRoot)).toEqual([]);
  });

  it('queues runs beyond the concurrency limit within their timeout', async () => {
    const firstSpawned = new Promise<FakeChild>((resolve) => {
      behave = (child) => {
        if (calls.length === 1) resolve(child);
        else child.exit(0);
      };
    });
    const runner = makeRunner({ maxConcurrentRuns: 1 });
    const first = runner.run(request(), signal());
    const firstChild = await firstSpawned;
    const queuedTooLong = await runner.run(request({ timeoutMs: 20 }), signal());
    expect(queuedTooLong).toMatchObject({ timedOut: true, killedReason: 'timeout', output: '' });
    const second = runner.run(request(), signal());
    expect(calls).toHaveLength(1);
    firstChild.exit(0);
    await first;
    await second;
    expect(calls).toHaveLength(2);
  });
});

// The real helper under Landlock. Needs Linux with Landlock enabled and gcc; elsewhere the
// suite is skipped and native/test.sh documents the same checks. CI must have Landlock, so there
// a failing probe fails the suite instead.
const helperSource = path.resolve(import.meta.dirname, '../native/landlock-exec.c');
const nativeTest = path.resolve(import.meta.dirname, '../native/test.sh');
const linuxWithGcc = process.platform === 'linux' && spawnSync('gcc', ['--version']).status === 0;

describe.runIf(linuxWithGcc)('LandlockRunner on Linux', () => {
  let buildDir: string;
  let helper: string;
  let abi = 0;
  let root: string;

  beforeAll(() => {
    buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-helper-'));
    helper = path.join(buildDir, 'landlock-exec');
    execFileSync('gcc', ['-O2', '-Wall', '-Wextra', '-Werror', '-o', helper, helperSource]);
    const probe = spawnSync(helper, ['--probe', '--min-abi', '2']);
    abi = probe.status === 0 ? Number(probe.stdout.toString().trim()) : 0;
  });

  afterAll(() => {
    fs.rmSync(buildDir, { recursive: true, force: true });
  });

  beforeEach(({ skip }) => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'eku-ll-')));
    skip(abi === 0 && !process.env.CI, 'the kernel has no usable Landlock');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function workspaces(): { a: string; b: string; shared: string } {
    const a = path.join(root, ENTITY);
    const b = path.join(root, 'ent_fedcba9876543210');
    const shared = path.join(root, 'shared');
    for (const dir of [a, b, shared]) fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(path.join(shared, 'note.txt'), 'for everybody\n', { mode: 0o600 });
    fs.writeFileSync(path.join(b, 'secret'), 'TOP_SECRET_B\n');
    fs.writeFileSync(path.join(a, 'a.txt'), 'hello\n');
    return { a, b, shared };
  }

  function runner(
    procAccess: 'none' | 'ro' = 'none',
    usage = new WorkspaceUsage({ quotaBytes: 100_000_000, maxEntries: 100_000 }),
  ): LandlockRunner {
    return new LandlockRunner({
      isolation: { ...AVAILABLE, landlockAbi: abi, tcpPorts: abi >= 4, signalScope: abi >= 6 },
      helperPath: helper,
      minAbi: 2,
      egressTcpPorts: [80, 443],
      procAccess,
      maxConcurrentRuns: 4,
      limits: { nproc: 4096, fsizeBytes: 10_000_000 },
      workspaceUsage: usage,
      runTmpRoot: path.join(root, '.run-tmp'),
      quotaCheckIntervalMs: 100,
      onSupervisorKilled: () => {},
    });
  }

  function req(cwd: string, command: string, extra: Partial<BashRunRequest> = {}): BashRunRequest {
    return {
      entityId: ENTITY,
      workspaceReal: cwd,
      sharedReal: path.join(root, 'shared'),
      cwdReal: cwd,
      command,
      timeoutMs: 10_000,
      maxOutputBytes: 65_536,
      ...extra,
    };
  }

  /** Processes whose command line is exactly `sleep <seconds>`. */
  function sleepers(seconds: readonly number[]): number[] {
    const wanted = new Set(seconds.map((s) => `sleep\0${s}\0`));
    const found: number[] = [];
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        if (wanted.has(fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8')))
          found.push(Number(entry));
      } catch {
        // The process exited while listing.
      }
    }
    return found;
  }

  const signal = () => new AbortController().signal;

  it('has Landlock', () => {
    expect(abi).toBeGreaterThanOrEqual(2);
  });

  it('passes the startup probe', async () => {
    const status = await probeIsolation({
      helperPath: helper,
      minAbi: 2,
      workspacesRoot: root,
      daemonPort: 4100,
      egressTcpPorts: [80, 443],
      limits: { nproc: 4096, fsizeBytes: 10_000_000 },
    });
    expect(status).toMatchObject({ available: true, landlockAbi: abi });
  });

  it('denies reading another workspace', async () => {
    const { a } = workspaces();
    const result = await runner().run(
      req(a, 'cat ../ent_fedcba9876543210/secret; echo "rc=$?"'),
      signal(),
    );
    expect(result.output).toContain('Permission denied');
    expect(result.output).not.toContain('TOP_SECRET_B');
  });

  // Perl's truncate goes by the path, while the shell opens the file for writing first.
  const CHANGE_SHARED = [
    'echo x > ../shared/new.txt',
    'mkdir ../shared/folder',
    'echo x >> ../shared/note.txt',
    ': > ../shared/note.txt',
    'perl -e \'truncate("../shared/note.txt", 0) or die "$!\\n"\'',
    'ln ../shared/note.txt linked.txt',
    'mv ../shared/note.txt moved.txt',
    'rm -f ../shared/note.txt',
  ];

  it.each([
    ['within its quota', 100_000_000],
    ['over its quota', 1],
  ])('a run %s reads the shared folder and cannot change it', async (_name, quotaBytes) => {
    const { a, shared } = workspaces();
    const before = fs.statSync(path.join(shared, 'note.txt'));
    const attempts = CHANGE_SHARED.map((command) => `${command} && echo changed`);
    const usage = new WorkspaceUsage({ quotaBytes, maxEntries: 100_000 });
    const result = await runner('none', usage).run(
      req(a, ['cat ../shared/note.txt', 'ls ../shared', ...attempts].join('\n')),
      signal(),
    );
    expect(result.output).toMatch(/^for everybody\nnote\.txt\n/);
    expect(result.output).not.toContain('changed');
    expect(fs.readdirSync(shared)).toEqual(['note.txt']);
    expect(fs.readFileSync(path.join(shared, 'note.txt'), 'utf8')).toBe('for everybody\n');
    expect(fs.statSync(path.join(shared, 'note.txt'))).toMatchObject({
      ino: before.ino,
      nlink: 1,
      mtimeMs: before.mtimeMs,
    });
  });

  it('gives the shared files their modes back', async () => {
    const { a, shared } = workspaces();
    const note = path.join(shared, 'note.txt');
    await runner().run(req(a, 'chmod 000 ../shared/note.txt ../shared'), signal());
    expect(fs.statSync(shared).mode & 0o7777).toBe(0o700);
    expect(fs.statSync(note).mode & 0o7777).toBe(0o600);
  });

  it("denies the daemon's /proc environ even with /proc granted", async () => {
    const { a } = workspaces();
    const result = await runner('ro').run(
      req(a, `cat /proc/${process.pid}/environ >/dev/null && echo readable || echo denied`),
      signal(),
    );
    expect(result.output.trim().split('\n').at(-1)).toBe('denied');
  });

  it('kills background processes when the run ends', async () => {
    const { a } = workspaces();
    const result = await runner().run(
      req(
        a,
        'sleep 3001 & setsid sleep 3002 & (sleep 3003 &); nohup sleep 3004 >/dev/null 2>&1 & echo started',
      ),
      signal(),
    );
    expect(result).toMatchObject({ exitCode: 0, output: 'started\n' });
    expect(sleepers([3001, 3002, 3003, 3004])).toEqual([]);
  });

  it('kills the whole tree at the timeout', async () => {
    const { a } = workspaces();
    const started = Date.now();
    const result = await runner().run(
      req(a, 'sleep 3011 & sleep 3012', { timeoutMs: 1000 }),
      signal(),
    );
    expect(result).toMatchObject({ timedOut: true, killedReason: 'timeout' });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(sleepers([3011, 3012])).toEqual([]);
  });

  it('kills the process at the output limit', async () => {
    const { a } = workspaces();
    const started = Date.now();
    const result = await runner().run(req(a, 'yes', { maxOutputBytes: 1024 }), signal());
    expect(result).toMatchObject({ truncated: true, killedReason: 'output_limit' });
    expect(result.output).toHaveLength(1024);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('keeps stdout and stderr in order and writes inside the workspace', async () => {
    const { a } = workspaces();
    const result = await runner().run(
      req(a, 'echo one; echo two >&2; mkdir -p d && echo x > d/f && mv d/f e && cat e; echo three'),
      signal(),
    );
    expect(result.output).toBe('one\ntwo\nx\nthree\n');
  });

  it('over quota lets a run delete but not create', async () => {
    const { a } = workspaces();
    fs.writeFileSync(path.join(a, 'big.bin'), Buffer.alloc(200_000));
    const usage = new WorkspaceUsage({ quotaBytes: 100_000, maxEntries: 1000 });
    const result = await runner('none', usage).run(
      req(
        a,
        'touch new; mkdir dir; ln -s a.txt link; echo x > "$TMPDIR/t"; rm big.bin && echo removed',
      ),
      signal(),
    );
    expect(result.output).toContain('removed');
    expect(result.output.match(/Permission denied/g)).toHaveLength(4);
    expect(fs.readdirSync(a).sort()).toEqual(['a.txt']);
  });

  it('stops a run that fills the workspace past the quota', async () => {
    const { a } = workspaces();
    const usage = new WorkspaceUsage({ quotaBytes: 5_000_000, maxEntries: 100_000 });
    const started = Date.now();
    await expect(
      runner('none', usage).run(
        req(a, 'i=0; while :; do head -c 100000 /dev/zero > "f$i"; i=$((i+1)); done'),
        signal(),
      ),
    ).rejects.toMatchObject({ statusCode: 507 });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('passes native/test.sh', () => {
    const out = execFileSync('bash', [nativeTest, helperSource], { encoding: 'utf8' });
    expect(out).toContain('all native checks passed');
  }, 60_000);
});
