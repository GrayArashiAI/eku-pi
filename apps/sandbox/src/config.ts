import fs from 'node:fs';
import path from 'node:path';
import { sandboxTokenSchema } from '@eku-pi/shared';

/**
 * Directory in the workspaces root that holds every run's TMPDIR, and what the daemon writes until
 * it is complete. No entity id starts with a dot, so it never collides with a workspace; the
 * entrypoint creates it with the same name.
 */
export const RUN_TMP_DIR_NAME = '.run-tmp';

export interface SandboxConfig {
  port: number;
  host: string;
  workspacesRoot: string;
  /** <workspacesRoot>/.run-tmp, absolute. */
  runTmpRoot: string;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  authToken: string;
  helperPath: string;
  /** Chrome's headless shell. Without the file no page is opened. */
  browserPath: string;
  minLandlockAbi: number;
  egressTcpPorts: number[];
  procAccess: 'none' | 'ro';
  maxConcurrentRuns: number;
  nproc: number;
  fsizeBytes: number;
  workspaceQuotaBytes: number;
  workspaceMaxEntries: number;
  quotaCheckIntervalMs: number;
  maxReadBytes: number;
}

export class SandboxConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxConfigError';
  }
}

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

function intVar(
  env: NodeJS.ProcessEnv,
  name: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  const raw = env[name];
  if (raw === undefined) return defaultValue;
  if (!/^\d+$/.test(raw)) throw new SandboxConfigError(`${name} must be a decimal integer: ${raw}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new SandboxConfigError(`${name} must be between ${min} and ${max}: ${raw}`);
  }
  return value;
}

function enumVar<T extends string>(
  env: NodeJS.ProcessEnv,
  name: string,
  values: readonly T[],
  defaultValue: T,
): T {
  const raw = env[name];
  if (raw === undefined) return defaultValue;
  const found = values.find((v) => v === raw);
  if (found === undefined) {
    throw new SandboxConfigError(`${name} must be one of ${values.join(', ')}: ${raw}`);
  }
  return found;
}

function parsePorts(raw: string, daemonPort: number): number[] {
  if (raw === '') return [];
  if (!/^\d{1,5}(,\d{1,5})*$/.test(raw)) {
    throw new SandboxConfigError(`SANDBOX_EGRESS_TCP_PORTS must be comma-separated ports: ${raw}`);
  }
  const ports = raw.split(',').map(Number);
  for (const port of ports) {
    if (port < 1 || port > 65_535) {
      throw new SandboxConfigError(`SANDBOX_EGRESS_TCP_PORTS has an invalid port: ${port}`);
    }
  }
  if (new Set(ports).size !== ports.length) {
    throw new SandboxConfigError(`SANDBOX_EGRESS_TCP_PORTS lists a port twice: ${raw}`);
  }
  // Loopback is always reachable, so allowing this port would hand bash the RPC endpoint.
  if (ports.includes(daemonPort)) {
    throw new SandboxConfigError(
      `SANDBOX_EGRESS_TCP_PORTS must not include the daemon port ${daemonPort}`,
    );
  }
  return ports;
}

function readToken(env: NodeJS.ProcessEnv, readFile: (path: string) => string): string {
  const file = env.SANDBOX_TOKEN_FILE;
  const inline = env.SANDBOX_TOKEN;
  const development = env.NODE_ENV === 'development';
  if (inline !== undefined && !development) {
    throw new SandboxConfigError(
      'SANDBOX_TOKEN is accepted only with NODE_ENV=development; use SANDBOX_TOKEN_FILE',
    );
  }
  if (inline !== undefined && file !== undefined) {
    throw new SandboxConfigError('set either SANDBOX_TOKEN or SANDBOX_TOKEN_FILE, not both');
  }
  let token: string;
  let source: string;
  if (file !== undefined) {
    source = file;
    try {
      token = readFile(file);
    } catch (err) {
      throw new SandboxConfigError(
        `cannot read SANDBOX_TOKEN_FILE ${file}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else if (inline !== undefined) {
    source = 'SANDBOX_TOKEN';
    token = inline;
  } else {
    throw new SandboxConfigError(
      development
        ? 'SANDBOX_TOKEN_FILE or SANDBOX_TOKEN is required'
        : 'SANDBOX_TOKEN_FILE is required',
    );
  }
  const parsed = sandboxTokenSchema.safeParse(token);
  if (!parsed.success) {
    throw new SandboxConfigError(
      `${source}: the token must be 16-4096 printable ASCII characters with no whitespace or trailing newline`,
    );
  }
  return parsed.data;
}

/** The most memory the container may take, or null without a limit. */
export function readMemoryLimit(
  readFile: (path: string) => string = (p) => fs.readFileSync(p, 'utf8'),
): number | null {
  // The first is that of cgroup v2, which says `max` without a limit; v1 says a number past any memory.
  for (const file of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    try {
      const limit = Number(readFile(file).trim());
      return Number.isSafeInteger(limit) ? limit : null;
    } catch {
      // Not this version.
    }
  }
  return null;
}

export function loadSandboxConfig(
  env: NodeJS.ProcessEnv,
  readFile: (path: string) => string = (p) => fs.readFileSync(p, 'utf8'),
): SandboxConfig {
  const port = intVar(env, 'SANDBOX_PORT', 4100, 1, 65_535);
  const helperPath = env.SANDBOX_HELPER_PATH ?? '/usr/local/libexec/eku/landlock-exec';
  if (helperPath === '') throw new SandboxConfigError('SANDBOX_HELPER_PATH must not be empty');
  const host = env.SANDBOX_HOST ?? '0.0.0.0';
  if (host === '') throw new SandboxConfigError('SANDBOX_HOST must not be empty');
  const workspacesRoot = env.WORKSPACES_DIR ?? '/workspaces';
  if (workspacesRoot === '') throw new SandboxConfigError('WORKSPACES_DIR must not be empty');
  return {
    port,
    host,
    workspacesRoot,
    runTmpRoot: path.resolve(workspacesRoot, RUN_TMP_DIR_NAME),
    logLevel: enumVar(env, 'LOG_LEVEL', LOG_LEVELS, 'info'),
    authToken: readToken(env, readFile),
    helperPath,
    browserPath: env.SANDBOX_BROWSER_PATH ?? '/usr/local/lib/headless-shell/headless-shell',
    // ABI 1 denies every rename across directories, which breaks git.
    minLandlockAbi: intVar(env, 'SANDBOX_MIN_LANDLOCK_ABI', 2, 2, 1000),
    egressTcpPorts: parsePorts(env.SANDBOX_EGRESS_TCP_PORTS ?? '80,443', port),
    // Chrome does not start without it.
    procAccess: enumVar(env, 'SANDBOX_BASH_PROC', ['none', 'ro'] as const, 'ro'),
    maxConcurrentRuns: intVar(env, 'SANDBOX_MAX_CONCURRENT_RUNS', 4, 1, 1024),
    // The browser alone takes about a hundred, since threads count too.
    nproc: intVar(env, 'SANDBOX_NPROC', 320, 1, 4_194_304),
    fsizeBytes: intVar(env, 'SANDBOX_FSIZE_BYTES', 256_000_000, 1, Number.MAX_SAFE_INTEGER),
    workspaceQuotaBytes: intVar(
      env,
      'SANDBOX_WORKSPACE_QUOTA_BYTES',
      1_000_000_000,
      1,
      Number.MAX_SAFE_INTEGER,
    ),
    // Bounds the inodes one workspace can take and the length of every walk that measures it.
    workspaceMaxEntries: intVar(env, 'SANDBOX_WORKSPACE_MAX_ENTRIES', 100_000, 1, 100_000_000),
    // A run can write past the quota for about this long, at disk speed, before it is stopped.
    quotaCheckIntervalMs: intVar(env, 'SANDBOX_QUOTA_CHECK_INTERVAL_MS', 1000, 100, 60_000),
    maxReadBytes: intVar(env, 'SANDBOX_MAX_READ_BYTES', 20_000_000, 1, Number.MAX_SAFE_INTEGER),
  };
}
