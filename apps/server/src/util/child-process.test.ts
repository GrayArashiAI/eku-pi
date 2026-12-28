import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  childProcessEnv,
  createProcessRunner,
  PROCESS_KILL_GRACE_MS,
  type RunProcessOptions,
  stripAnsi,
} from './child-process.js';
import { VirtualClock } from './virtual-clock.js';

describe('childProcessEnv', () => {
  const server = {
    PATH: '/usr/local/bin:/usr/bin',
    HOME: '/home/eku',
    LANG: 'C.UTF-8',
    TZ: 'Asia/Tokyo',
    TEMP: '/tmp',
    EKU_MASTER_KEY: 'master-key',
    GEMINI_API_KEY: 'gemini-key',
    NODE_OPTIONS: '--max-old-space-size=4096',
  };

  it('keeps PATH, TZ and LANG on Linux, and nothing else of the server', () => {
    expect(childProcessEnv(server, 'linux')).toEqual({
      PATH: '/usr/local/bin:/usr/bin',
      LANG: 'C.UTF-8',
      TZ: 'Asia/Tokyo',
    });
    // Linux names keep their case.
    expect(childProcessEnv({ Path: '/usr/bin', lang: 'C' }, 'linux')).toEqual({});
  });

  it('adds SystemRoot, TEMP and TMP on Windows, matching names in any case', () => {
    expect(
      childProcessEnv(
        {
          Path: 'C:\\Windows\\system32',
          SystemRoot: 'C:\\Windows',
          TEMP: 'C:\\Temp',
          tmp: 'C:\\Temp',
          USERPROFILE: 'C:\\Users\\eku',
          EKU_MASTER_KEY: 'master-key',
          OPENAI_API_KEY: 'openai-key',
        },
        'win32',
      ),
    ).toEqual({
      Path: 'C:\\Windows\\system32',
      SystemRoot: 'C:\\Windows',
      TEMP: 'C:\\Temp',
      tmp: 'C:\\Temp',
    });
  });

  it('leaves out a variable that is not set', () => {
    expect(childProcessEnv({ PATH: '/usr/bin', TZ: undefined }, 'linux')).toEqual({
      PATH: '/usr/bin',
    });
  });
});

describe('stripAnsi', () => {
  it('removes colour, cursor and title sequences and keeps the text', () => {
    expect(stripAnsi('\u001b[0;31mERROR:\u001b[0m bad\u001b[2K')).toBe('ERROR: bad');
    expect(stripAnsi('\u001b]0;yt-dlp\u0007done')).toBe('done');
    expect(stripAnsi('plain 中文')).toBe('plain 中文');
  });
});

describe('createProcessRunner', () => {
  // Node stands in for the external binaries.
  const node = process.execPath;

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function options(script: string, extra: Partial<RunProcessOptions> = {}): RunProcessOptions {
    return {
      args: ['-e', script],
      cwd: os.tmpdir(),
      env: childProcessEnv(process.env, process.platform),
      timeoutMs: 60_000,
      maxStdoutBytes: 1_000_000,
      maxStderrBytes: 1_000_000,
      ...extra,
    };
  }

  it('returns stdout, stderr and the exit code of a process that ends by itself', async () => {
    const run = createProcessRunner(new VirtualClock());
    const res = await run(
      node,
      options(
        "process.stdout.write('第一行\\n'); process.stderr.write('\\u001b[33mWARNING:\\u001b[0m 注意\\n'); process.exitCode = 3;",
      ),
    );
    expect(res).toMatchObject({
      exitCode: 3,
      signal: null,
      stderr: 'WARNING: 注意\n',
      timedOut: false,
      aborted: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      spawnError: null,
    });
    expect(res.stdout.toString('utf8')).toBe('第一行\n');
  });

  it('starts the process in cwd with the given environment only', async () => {
    vi.stubEnv('EKU_MASTER_KEY', 'master-key');
    const run = createProcessRunner(new VirtualClock());
    const cwd = path.resolve(os.tmpdir());
    const res = await run(
      node,
      options('process.stdout.write(JSON.stringify({ cwd: process.cwd(), env: process.env }))', {
        cwd,
        env: { ...childProcessEnv(process.env, process.platform), EKU_CHILD_MARK: 'x' },
      }),
    );
    const seen = JSON.parse(res.stdout.toString('utf8')) as {
      cwd: string;
      env: Record<string, string>;
    };
    expect(path.resolve(seen.cwd).toLowerCase()).toBe(cwd.toLowerCase());
    expect(seen.env.EKU_CHILD_MARK).toBe('x');
    expect(Object.keys(seen.env)).not.toContain('EKU_MASTER_KEY');
    expect(Object.values(seen.env)).not.toContain('master-key');
  });

  it('keeps the first bytes of stdout and stops the process once it writes more', async () => {
    const run = createProcessRunner(new VirtualClock());
    const res = await run(
      node,
      options(
        "process.stdout.write('a'.repeat(100)); setInterval(() => process.stdout.write('b'), 5);",
        {
          maxStdoutBytes: 64,
        },
      ),
    );
    expect(res.stdoutTruncated).toBe(true);
    expect(res.stdout.toString('latin1')).toBe('a'.repeat(64));
    expect(res.exitCode === 0).toBe(false);
    expect(res.timedOut).toBe(false);
  });

  it('keeps the last bytes of stderr', async () => {
    const run = createProcessRunner(new VirtualClock());
    const res = await run(
      node,
      options("process.stderr.write('x'.repeat(5000) + 'ERROR: end')", { maxStderrBytes: 100 }),
    );
    expect(res.stderrTruncated).toBe(true);
    expect(res.stderr).toHaveLength(100);
    expect(res.stderr.endsWith('ERROR: end')).toBe(true);
  });

  it('ends the process when the timeout passes on the clock', async () => {
    const clock = new VirtualClock();
    const run = createProcessRunner(clock);
    const running = run(node, options('setInterval(() => {}, 1000)', { timeoutMs: 5000 }));
    await clock.advanceBy(4999);
    await clock.advanceBy(1);
    const res = await running;
    expect(res.timedOut).toBe(true);
    expect(res.aborted).toBe(false);
    expect(res.exitCode === 0).toBe(false);
  });

  it.runIf(process.platform !== 'win32')(
    'kills a process that ignores SIGTERM after the grace period',
    async () => {
      const clock = new VirtualClock();
      const run = createProcessRunner(clock);
      let settled = false;
      const running = run(
        node,
        options(
          "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000)",
          { timeoutMs: 1000 },
        ),
      ).finally(() => {
        settled = true;
      });
      // The handler must be installed before the signal arrives.
      await new Promise((resolve) => setTimeout(resolve, 500));
      await clock.advanceBy(1000);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(settled).toBe(false);
      await clock.advanceBy(PROCESS_KILL_GRACE_MS);
      const res = await running;
      expect(res).toMatchObject({ timedOut: true, signal: 'SIGKILL' });
    },
  );

  it('ends the process when the signal aborts, and does not start one for an aborted signal', async () => {
    const run = createProcessRunner(new VirtualClock());
    const abort = new AbortController();
    const running = run(node, options('setInterval(() => {}, 1000)', { signal: abort.signal }));
    abort.abort(new Error('halt'));
    expect(await running).toMatchObject({ aborted: true, timedOut: false });

    const missing = path.join(os.tmpdir(), 'eku-no-such-dir', 'never-started');
    expect(await run(missing, options('', { signal: abort.signal }))).toMatchObject({
      aborted: true,
      spawnError: null,
      exitCode: null,
    });
  });

  it('reports a binary that cannot be started', async () => {
    const run = createProcessRunner(new VirtualClock());
    const missing = path.join(os.tmpdir(), 'eku-no-such-dir', 'yt-dlp-missing');
    const res = await run(missing, options(''));
    expect(res.spawnError?.code).toBe('ENOENT');
    expect(res.exitCode).toBeNull();
  });
});
