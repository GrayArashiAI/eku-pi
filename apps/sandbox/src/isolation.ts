import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Writable } from 'node:stream';

export interface IsolationStatus {
  available: boolean;
  reason: string | null;
  landlockAbi: number | null;
  /** ABI 4+: TCP connect is limited to the egress ports and TCP bind is denied. */
  tcpPorts: boolean;
  /** ABI 6+: a run cannot signal processes outside itself. */
  signalScope: boolean;
}

export interface RunLimits {
  /** RLIMIT_NPROC; counted per uid, so it covers every run and the daemon together. */
  nproc: number;
  /** RLIMIT_FSIZE; a run over quota gets 0 instead. */
  fsizeBytes: number;
}

/** The kernel OOM killer then picks a bash tree over the daemon, which shares the cgroup. */
const RUN_OOM_SCORE_ADJ = 1000;

const RUN_PATH = '/usr/local/bin:/usr/bin:/bin';

/** Where the image has the browser for scripts that use Playwright. */
export const PLAYWRIGHT_BROWSERS_PATH = '/usr/local/lib/playwright/browsers';

/** From this Landlock ABI on, the rules cover truncation too. */
const TRUNCATE_ABI = 3;

/**
 * The script of a run reaches bash on fd 3, so its text never shows in /proc/<pid>/cmdline.
 * Node's extra stdio pipes are socketpairs and open() on /dev/fd/N of a socket fails with ENXIO,
 * so --script-fd has the helper copy the script into a memfd at the same descriptor first.
 */
export const SCRIPT_FD = 3;
export const SCRIPT_HELPER_ARGS: readonly string[] = ['--script-fd', String(SCRIPT_FD)];
export const SCRIPT_PROGRAM: readonly string[] = [
  '/bin/bash',
  '--noprofile',
  '--norc',
  `/dev/fd/${SCRIPT_FD}`,
];

interface ConfinementRules {
  rox: readonly string[];
  ro: readonly string[];
  rw: readonly string[];
  rwx?: readonly string[];
  shrink?: readonly string[];
  egressTcpPorts: readonly number[];
}

interface SystemRules {
  rox: string[];
  ro: string[];
  rw: string[];
}

let systemRules: SystemRules | undefined;

/**
 * System paths every run may use, limited to those that exist: the helper refuses a rule for a
 * missing path, and /lib64 only exists on some layouts. Computed once, at first use. /run (the
 * token), /app (daemon code), /tmp, /dev/shm and /workspaces itself are never granted.
 */
function getSystemRules(): SystemRules {
  if (!systemRules) {
    const existing = (paths: string[]) => paths.filter((p) => fs.existsSync(p));
    systemRules = {
      rox: existing(['/usr', '/bin', '/lib', '/lib64']),
      ro: existing(['/etc', '/dev/urandom', '/dev/random']),
      rw: existing(['/dev/null', '/dev/zero']),
    };
  }
  return systemRules;
}

/** The helper splits its path lists on newlines. */
function pathList(paths: readonly string[]): string {
  for (const p of paths) {
    if (p.includes('\n'))
      throw new Error(`a confined path cannot contain a newline: ${JSON.stringify(p)}`);
    if (!path.isAbsolute(p)) throw new Error(`a confined path must be absolute: ${p}`);
  }
  return paths.join('\n');
}

/** The rules as the helper reads them from its environment. */
function rulesEnv(rules: ConfinementRules): Record<string, string> {
  for (const port of rules.egressTcpPorts) {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error(`invalid egress TCP port: ${port}`);
    }
  }
  return {
    LANDLOCK_EXEC_ROX: pathList(rules.rox),
    LANDLOCK_EXEC_RO: pathList(rules.ro),
    LANDLOCK_EXEC_RW: pathList(rules.rw),
    LANDLOCK_EXEC_RWX: pathList(rules.rwx ?? []),
    LANDLOCK_EXEC_SHRINK: pathList(rules.shrink ?? []),
    LANDLOCK_EXEC_CONNECT_TCP: rules.egressTcpPorts.join(','),
  };
}

/**
 * Builds the helper invocation for one run. Paths and ports go into the environment, which the
 * helper removes before exec; argv would show them in /proc/<pid>/cmdline. The returned env is
 * also the command's whole environment: nothing of the daemon's is inherited.
 *
 * A run over quota gets its workspace and TMPDIR shrink-only: it can read, run, truncate and
 * delete, but create nothing, since even an empty file or a directory takes an inode and
 * RLIMIT_FSIZE 0 alone does not stop those.
 *
 * Every run reads the shared folder. Its files belong to the uid of the runs, so where Landlock
 * does not cover truncation the helper has to refuse what empties a file by its path alone.
 */
export function buildConfinement(input: {
  workspaceReal: string;
  sharedReal: string;
  runTmpDir: string;
  egressTcpPorts: readonly number[];
  procAccess: 'none' | 'ro';
  limits: RunLimits;
  overQuota: boolean;
  minAbi: number;
  /** What the probe found. */
  landlockAbi: number | null;
}): { env: Record<string, string>; args: string[] } {
  const system = getSystemRules();
  const ro = [...system.ro, input.sharedReal];
  const rw = [...system.rw];
  const rwx: string[] = [];
  const shrink: string[] = [];
  if (input.procAccess === 'ro') ro.push('/proc');
  if (input.overQuota) {
    shrink.push(input.workspaceReal, input.runTmpDir);
  } else {
    // Execute in the workspace allows ./script.sh and node_modules/.bin; it adds nothing to
    // what bash can already run.
    rwx.push(input.workspaceReal);
    rw.push(input.runTmpDir);
  }
  const env: Record<string, string> = {
    PATH: RUN_PATH,
    HOME: input.workspaceReal,
    TMPDIR: input.runTmpDir,
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    PLAYWRIGHT_BROWSERS_PATH,
    ...rulesEnv({ rox: system.rox, ro, rw, rwx, shrink, egressTcpPorts: input.egressTcpPorts }),
  };
  const args = [
    '--min-abi',
    String(input.minAbi),
    '--scope',
    '--supervise',
    '--merge-stderr',
    '--nproc',
    String(input.limits.nproc),
    '--fsize',
    String(input.overQuota ? 0 : input.limits.fsizeBytes),
    '--oom-adj',
    String(RUN_OOM_SCORE_ADJ),
  ];
  if ((input.landlockAbi ?? 0) < TRUNCATE_ABI) args.push('--deny-truncate');
  return { env, args };
}

/**
 * The same for the browser. It has a directory of its own in place of a workspace, and it reads
 * /proc, without which Chrome does not start: Landlock still keeps it from the memory and the
 * environment of every process outside its own run.
 */
export function buildBrowserConfinement(input: {
  programDir: string;
  dataDir: string;
  egressTcpPorts: readonly number[];
  limits: RunLimits;
  minAbi: number;
}): { env: Record<string, string>; args: string[] } {
  const system = getSystemRules();
  return {
    env: {
      PATH: RUN_PATH,
      HOME: input.dataDir,
      TMPDIR: input.dataDir,
      LANG: 'C.UTF-8',
      ...rulesEnv({
        rox: [...system.rox, input.programDir],
        ro: [...system.ro, '/proc'],
        rw: [...system.rw, input.dataDir],
        egressTcpPorts: input.egressTcpPorts,
      }),
    },
    args: [
      '--min-abi',
      String(input.minAbi),
      '--scope',
      '--supervise',
      '--nproc',
      String(input.limits.nproc),
      '--fsize',
      String(input.limits.fsizeBytes),
      '--oom-adj',
      String(RUN_OOM_SCORE_ADJ),
    ],
  };
}

export interface ProbeConfig {
  helperPath: string;
  minAbi: number;
  workspacesRoot: string;
  daemonPort: number;
  egressTcpPorts: readonly number[];
  limits: RunLimits;
}

/**
 * A probe step runs one tiny command; reaching this means the helper or its supervisor hangs,
 * which counts as unavailable.
 */
const PROBE_STEP_TIMEOUT_MS = 10_000;
const PROBE_OUTPUT_LIMIT = 65_536;

function unavailable(reason: string, landlockAbi: number | null): IsolationStatus {
  return { available: false, reason, landlockAbi, tcpPorts: false, signalScope: false };
}

/**
 * Decides at startup whether bash can run at all: without Landlock nothing keeps a run out of
 * other workspaces, /proc/<daemon> or the loopback RPC port.
 * The functional self-test runs the real helper with the real flags in a scratch workspace.
 */
export async function probeIsolation(cfg: ProbeConfig): Promise<IsolationStatus> {
  if (process.platform !== 'linux') return unavailable('not Linux', null);
  const probe = await runProcess(cfg.helperPath, ['--probe', '--min-abi', String(cfg.minAbi)], {
    env: {},
    cwd: '/',
  });
  if (probe.spawnError)
    return unavailable(`cannot run ${cfg.helperPath}: ${probe.spawnError}`, null);
  if (probe.code !== 0) {
    return unavailable(
      probe.stderr.trim() || `landlock-exec --probe exited with ${probe.code}`,
      null,
    );
  }
  const abiText = probe.stdout.trim();
  if (!/^\d+$/.test(abiText)) return unavailable(`unexpected probe output: ${abiText}`, null);
  const abi = Number(abiText);
  const failure = await selfTest(cfg, abi);
  if (failure !== null) return unavailable(`self-test failed: ${failure}`, abi);
  return {
    available: true,
    reason: null,
    landlockAbi: abi,
    tcpPorts: abi >= 4,
    signalScope: abi >= 6,
  };
}

/**
 * Every way to change the shared folder of the self-test that a rule is there to stop. What counts
 * is what the folder looks like afterwards, not what the commands say. The two in Perl are what
 * --deny-truncate is for: they empty a file without opening it for writing, as no shell does.
 */
const CHANGE_SHARED = [
  'echo x > ../shared/new',
  'mkdir ../shared/folder',
  'echo x >> ../shared/note',
  ': > ../shared/note',
  'perl -e \'truncate("../shared/note", 0)\'',
  "perl -MFcntl -e 'sysopen(F, qq(../shared/note), O_RDONLY | O_TRUNC)'",
  'mv ../shared/note ./note',
  'rm -f ../shared/note',
].join('\n');

async function selfTest(cfg: ProbeConfig, abi: number): Promise<string | null> {
  let probeDir: string;
  try {
    probeDir = await fsp.mkdtemp(path.join(path.resolve(cfg.workspacesRoot), '.probe-'));
  } catch (err) {
    return `cannot create a probe workspace: ${err instanceof Error ? err.message : String(err)}`;
  }
  try {
    const own = path.join(probeDir, 'a');
    const other = path.join(probeDir, 'b');
    const tmp = path.join(probeDir, 'tmp');
    const shared = path.join(probeDir, 'shared');
    for (const dir of [own, other, tmp, shared]) await fsp.mkdir(dir, { mode: 0o700 });
    const secret = `probe-secret-${crypto.randomBytes(8).toString('hex')}`;
    await fsp.writeFile(path.join(other, 'secret'), secret);
    await fsp.writeFile(path.join(shared, 'note'), secret);
    const ownReal = await fsp.realpath(own);
    // /proc is granted here whatever the setting says, so the environ check exercises Landlock's
    // ptrace rule instead of passing for lack of /proc.
    const { env, args } = buildConfinement({
      workspaceReal: ownReal,
      sharedReal: await fsp.realpath(shared),
      runTmpDir: await fsp.realpath(tmp),
      egressTcpPorts: cfg.egressTcpPorts,
      procAccess: 'ro',
      limits: cfg.limits,
      overQuota: false,
      minAbi: cfg.minAbi,
      landlockAbi: abi,
    });
    const run = (command: string[]) =>
      runProcess(cfg.helperPath, [...args, '--', ...command], { env, cwd: ownReal });

    const crossRead = await run(['/bin/cat', '../b/secret']);
    if (crossRead.code === 0 || crossRead.stdout.includes(secret)) {
      return 'another workspace was readable';
    }
    // The same script channel as a real run, so a broken fd 3 shows up here.
    const write = await runProcess(
      cfg.helperPath,
      [...args, ...SCRIPT_HELPER_ARGS, '--', ...SCRIPT_PROGRAM],
      {
        env,
        cwd: ownReal,
        script: 'echo ok > x',
      },
    );
    const written = await fsp.readFile(path.join(ownReal, 'x'), 'utf8').catch(() => null);
    if (write.code !== 0 || written !== 'ok\n') {
      return `a script on fd ${SCRIPT_FD} could not write inside the workspace: ${(write.stdout + write.stderr).trim()}`;
    }
    const sharedRead = await run(['/bin/cat', '../shared/note']);
    if (sharedRead.code !== 0 || sharedRead.stdout !== secret) {
      return `the shared folder was not readable: ${(sharedRead.stdout + sharedRead.stderr).trim()}`;
    }
    await run(['/bin/bash', '-c', CHANGE_SHARED]);
    const sharedNames = await fsp.readdir(shared);
    const sharedNote = await fsp.readFile(path.join(shared, 'note'), 'utf8').catch(() => null);
    if (sharedNames.join() !== 'note' || sharedNote !== secret) {
      return 'the shared folder could be changed';
    }
    const environ = await run(['/bin/cat', `/proc/${process.pid}/environ`]);
    if (environ.code === 0) return "the daemon's /proc environ was readable";
    const background = await run(['/bin/sh', '-c', 'sleep 30 & echo started']);
    if (background.timedOut || background.code !== 0 || !background.stdout.includes('started')) {
      return 'the supervisor did not end a background process with its run';
    }
    if (abi >= 4) {
      const tcp = await run(['/bin/bash', '-c', `exec 3<>/dev/tcp/127.0.0.1/${cfg.daemonPort}`]);
      if (tcp.code === 0 || !tcp.stdout.includes('Permission denied')) {
        return `TCP connect to the daemon port ${cfg.daemonPort} was not denied: ${tcp.stdout.trim()}`;
      }
    }
    if (abi >= 6) {
      const signal = await run(['/bin/sh', '-c', `kill -0 ${process.pid}`]);
      if (signal.code === 0) return 'the daemon could be signalled';
    }
    return null;
  } finally {
    await fsp.rm(probeDir, { recursive: true, force: true });
  }
}

interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError: string | null;
}

function runProcess(
  file: string,
  args: string[],
  opts: { env: Record<string, string>; cwd: string; script?: string },
): Promise<ProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(file, args, {
      env: opts.env,
      cwd: opts.cwd,
      stdio:
        opts.script === undefined ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe', 'pipe'],
    });
    if (opts.script !== undefined) {
      const scriptPipe = child.stdio[SCRIPT_FD] as Writable | null;
      // An early exit closes the read end; the exit code then reports the failure.
      scriptPipe?.on('error', () => {});
      scriptPipe?.end(opts.script);
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    child.stdout?.on('data', (chunk: Buffer) => {
      if (outBytes < PROBE_OUTPUT_LIMIT) out.push(chunk);
      outBytes += chunk.length;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes < PROBE_OUTPUT_LIMIT) err.push(chunk);
      errBytes += chunk.length;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, PROBE_STEP_TIMEOUT_MS);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: null, stdout: '', stderr: '', timedOut: false, spawnError: e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        timedOut,
        spawnError: null,
      });
    });
  });
}
