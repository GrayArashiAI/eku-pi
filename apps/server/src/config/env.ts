import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sandboxTokenSchema } from '@eku-pi/shared';
import { z } from 'zod';
import { isLoopbackHost } from '../auth/loopback.js';
import { errorText } from '../util/error-text.js';

/**
 * The repository root: this module sits at apps/server/src/config (tsx) or
 * apps/server/dist/config (build), four levels down either way. Defaults resolve against it, so
 * `pnpm dev:server`, which runs in apps/server, finds the same data as a run from the root.
 */
const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');

/** Something the person running the server has to change; its message alone says what. */
export class StartupError extends Error {}

const SHORT_PASSWORD_CHARS = 12;

/** A program's path; a line left empty in .env means the name on PATH, like no line at all. */
const programPath = (name: string) =>
  z
    .string()
    .default('')
    .transform((value) => value || name);

/** Without the protocol check, "localhost:3000" passes as a URL whose scheme is "localhost". */
const httpUrl = () =>
  z.url({ protocol: /^https?$/, error: 'must be an address starting with http:// or https://' });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default(''),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATA_DIR: z.string().default(path.join(REPO_ROOT, 'data')),
  PUBLIC_ORIGIN: httpUrl().default('http://localhost:3000'),
  EKU_MASTER_KEY: z.string().optional(),
  SANDBOX_URL: httpUrl().default('http://127.0.0.1:4100'),
  SANDBOX_TOKEN_FILE: z.string().min(1).optional(),
  SANDBOX_TOKEN: z.string().optional(),
  AUTH_MODE: z.enum(['oidc', 'local', 'dev_bypass']).default('local'),
  LOCAL_ADMIN_PASSWORD: z.string().optional(),
  OIDC_ISSUER: z.string().optional(),
  OIDC_CLIENT_ID: z.string().optional(),
  OIDC_CLIENT_SECRET: z.string().optional(),
  OIDC_SCOPES: z.string().default('openid profile'),
  OIDC_ALLOWED_ROLES: z.string().default(''),
  OIDC_ALLOWED_SUBJECTS: z.string().default(''),
  OIDC_ALLOW_ANY_ACCOUNT: z.enum(['true', 'false', '']).default(''),
  OIDC_PROVIDER_NAME: z.string().trim().max(40).default(''),
  UPDATER_TOKEN: z.string().trim().default(''),
  WEB_DIST_DIR: z.string().optional(),
  FFMPEG_PATH: programPath('ffmpeg'),
  FFPROBE_PATH: programPath('ffprobe'),
  YT_DLP_PATH: programPath('yt-dlp'),
});

export interface AppConfig {
  port: number;
  host: string;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  dataDir: string;
  dbPath: string;
  sessionsDir: string;
  mediaDir: string;
  /** The skills added from GitHub. */
  skillsDir: string;
  /** Files on their way in; emptied at every start. */
  uploadsDir: string;
  webDistDir: string;
  /** Video transcoding; a bare name is looked up on PATH. */
  ffmpegPath: string;
  /** Video probing; a bare name is looked up on PATH. */
  ffprobePath: string;
  /** The Bilibili tools' only way to Bilibili; a bare name is looked up on PATH. */
  ytDlpPath: string;
  publicOrigin: string;
  masterKey: Buffer;
  sandboxUrl: string;
  sandboxToken: string;
  /** What the updater container asks for; empty without one. */
  updaterToken: string;
  authMode: 'oidc' | 'local' | 'dev_bypass';
  localAdminPassword: string | undefined;
  oidc: {
    issuer: string | undefined;
    clientId: string | undefined;
    clientSecret: string | undefined;
    scopes: string;
    allowedRoles: string[];
    allowedSubjects: string[];
    /** What the login button calls the provider; empty when the owner named none. */
    providerName: string;
  };
}

/** One line per variable that does not parse; zod's own error is a JSON dump of its issues. */
function parseEnv<T>(schema: z.ZodType<T>, env: NodeJS.ProcessEnv): T {
  const result = schema.safeParse(env);
  if (result.success) return result.data;
  const lines = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
  throw new StartupError(['Invalid environment variables:', ...lines].join('\n'));
}

function isBlank(value: string | undefined): boolean {
  return value === undefined || value.trim() === '';
}

function splitCsv(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * The token the sandbox daemon also reads. A file keeps it out of the environment, which every
 * child process inherits; the inline variable is a convenience for local development only.
 */
function readSandboxToken(
  parsed: z.infer<typeof envSchema>,
  readFile: (filePath: string) => string,
): string {
  const file = parsed.SANDBOX_TOKEN_FILE;
  const inline = parsed.SANDBOX_TOKEN;
  if (inline !== undefined && parsed.NODE_ENV !== 'development') {
    throw new StartupError(
      'SANDBOX_TOKEN is accepted only with NODE_ENV=development; use SANDBOX_TOKEN_FILE',
    );
  }
  if (inline !== undefined && file !== undefined) {
    throw new StartupError('Set either SANDBOX_TOKEN or SANDBOX_TOKEN_FILE, not both');
  }
  let token: string;
  let source: string;
  if (file !== undefined) {
    source = `SANDBOX_TOKEN_FILE ${file}`;
    try {
      token = readFile(file);
    } catch (err) {
      throw new StartupError(`Cannot read SANDBOX_TOKEN_FILE ${file}: ${errorText(err)}`);
    }
  } else if (inline !== undefined) {
    source = 'SANDBOX_TOKEN';
    token = inline;
  } else {
    throw new StartupError(
      parsed.NODE_ENV === 'development'
        ? 'SANDBOX_TOKEN_FILE or SANDBOX_TOKEN is required'
        : 'SANDBOX_TOKEN_FILE is required',
    );
  }
  if (!sandboxTokenSchema.safeParse(token).success) {
    throw new StartupError(
      `${source}: the token must be 16-4096 printable ASCII characters with no whitespace or trailing newline`,
    );
  }
  return token;
}

function readMasterKey(
  parsed: Pick<z.infer<typeof envSchema>, 'NODE_ENV' | 'EKU_MASTER_KEY'>,
): Buffer {
  if (parsed.EKU_MASTER_KEY && parsed.EKU_MASTER_KEY.trim().length > 0) {
    const masterKey = Buffer.from(parsed.EKU_MASTER_KEY.trim(), 'base64');
    if (masterKey.length !== 32) {
      throw new StartupError(
        `EKU_MASTER_KEY must decode to exactly 32 bytes (got ${masterKey.length} bytes)`,
      );
    }
    return masterKey;
  }
  // The key below can be computed from the source, so it may only protect test data.
  if (parsed.NODE_ENV !== 'test') {
    throw new StartupError(
      'EKU_MASTER_KEY is required: a random key of 32 bytes, encoded as base64',
    );
  }
  return crypto.createHash('sha256').update('eku-pi-dev-master-key').digest();
}

/** The results of all steps, or one error that names every problem: a new .env lacks several values. */
function allOrEveryProblem<T extends unknown[]>(...steps: { [K in keyof T]: () => T[K] }): T {
  const problems: string[] = [];
  const results = steps.map((step) => {
    try {
      return step();
    } catch (err) {
      if (!(err instanceof StartupError)) throw err;
      problems.push(err.message);
      return undefined;
    }
  });
  if (problems.length > 0) throw new StartupError(problems.join('\n'));
  return results as T;
}

/** Every login is an administrator, so an incomplete credential stops the start. */
function checkAuth(parsed: z.infer<typeof envSchema>, host: string): void {
  switch (parsed.AUTH_MODE) {
    case 'dev_bypass':
      if (parsed.NODE_ENV === 'production') {
        throw new StartupError('AUTH_MODE=dev_bypass needs no login and is refused in production');
      }
      if (!isLoopbackHost(host)) {
        throw new StartupError(
          `AUTH_MODE=dev_bypass needs no login, so the server may only listen on this machine; set HOST=127.0.0.1 (now ${host})`,
        );
      }
      return;
    case 'local':
      if (isBlank(parsed.LOCAL_ADMIN_PASSWORD)) {
        throw new StartupError('LOCAL_ADMIN_PASSWORD is required with AUTH_MODE=local');
      }
      return;
    case 'oidc':
      if (isBlank(parsed.OIDC_ISSUER)) {
        throw new StartupError('OIDC_ISSUER is required with AUTH_MODE=oidc');
      }
      if (isBlank(parsed.OIDC_CLIENT_ID)) {
        throw new StartupError('OIDC_CLIENT_ID is required with AUTH_MODE=oidc');
      }
      if (
        splitCsv(parsed.OIDC_ALLOWED_ROLES).length === 0 &&
        splitCsv(parsed.OIDC_ALLOWED_SUBJECTS).length === 0 &&
        parsed.OIDC_ALLOW_ANY_ACCOUNT !== 'true'
      ) {
        throw new StartupError(
          'OIDC_ALLOWED_ROLES or OIDC_ALLOWED_SUBJECTS is required with AUTH_MODE=oidc; without them every account of the OIDC provider would be an administrator here, which OIDC_ALLOW_ANY_ACCOUNT=true accepts',
        );
      }
  }
}

/** Settings the server starts with although they weaken the login; index.ts logs them. */
export function configWarnings(config: AppConfig): string[] {
  const { authMode, localAdminPassword, oidc } = config;
  if (authMode === 'local' && (localAdminPassword ?? '').length < SHORT_PASSWORD_CHARS) {
    return [`LOCAL_ADMIN_PASSWORD is shorter than ${SHORT_PASSWORD_CHARS} characters`];
  }
  if (authMode === 'oidc' && oidc.allowedRoles.length === 0 && oidc.allowedSubjects.length === 0) {
    return [
      'OIDC_ALLOWED_ROLES and OIDC_ALLOWED_SUBJECTS are both empty: every account of the OIDC provider is an administrator here',
    ];
  }
  return [];
}

function dataPaths(
  dataDirSetting: string,
): Pick<AppConfig, 'dataDir' | 'dbPath' | 'sessionsDir' | 'mediaDir' | 'skillsDir' | 'uploadsDir'> {
  const dataDir = path.resolve(dataDirSetting);
  return {
    dataDir,
    dbPath: path.join(dataDir, 'eku-pi.db'),
    sessionsDir: path.join(dataDir, 'sessions'),
    mediaDir: path.join(dataDir, 'media'),
    skillsDir: path.join(dataDir, 'skills'),
    uploadsDir: path.join(dataDir, 'uploads'),
  };
}

/**
 * Creates the data directories and checks that the server can write them. A folder Docker created
 * for a bind mount belongs to root, and the bare EACCES names neither the setting nor the owner.
 */
export function prepareDataDirs(config: AppConfig): void {
  const { dataDir, sessionsDir, mediaDir, dbPath } = config;
  try {
    for (const dir of [dataDir, sessionsDir, mediaDir]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    }
    if (fs.existsSync(dbPath)) {
      fs.accessSync(dbPath, fs.constants.R_OK | fs.constants.W_OK);
    }
  } catch (err) {
    const uid = process.getuid?.();
    const owner =
      uid === undefined ? 'the user the server runs as' : `uid ${uid}, which the server runs as`;
    throw new StartupError(
      `Cannot write to DATA_DIR ${dataDir}; the folder and everything in it must belong to ${owner} (${errorText(err)})`,
    );
  }
}

/** Where the server of this environment keeps its data. */
export function dataDirOf(env: NodeJS.ProcessEnv = process.env): string {
  return dataPaths(parseEnv(envSchema.pick({ DATA_DIR: true }), env).DATA_DIR).dataDir;
}

/** What the command line tools need: the data they read and the key of the provider secrets. */
export interface ToolConfig {
  dbPath: string;
  mediaDir: string;
  masterKey: Buffer;
}

const toolEnvSchema = envSchema.pick({ NODE_ENV: true, DATA_DIR: true, EKU_MASTER_KEY: true });

/**
 * The server's data paths and master key without the rest of its configuration, so a tool runs
 * next to a live server without the sandbox token or the auth settings. NODE_ENV only decides
 * whether the test key may stand in for a missing EKU_MASTER_KEY, as for the server.
 */
export function loadToolConfig(env: NodeJS.ProcessEnv = process.env): ToolConfig {
  const parsed = parseEnv(toolEnvSchema, env);
  const { dbPath, mediaDir } = dataPaths(parsed.DATA_DIR);
  return { dbPath, mediaDir, masterKey: readMasterKey(parsed) };
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  readFile: (filePath: string) => string = (filePath) => fs.readFileSync(filePath, 'utf8'),
): AppConfig {
  const parsed = parseEnv(envSchema, env);
  // The page is plain HTTP, so other machines reach it only where HOST says so, as in the image.
  const host = parsed.HOST || '127.0.0.1';
  const [, sandboxToken, masterKey] = allOrEveryProblem(
    () => checkAuth(parsed, host),
    () => readSandboxToken(parsed, readFile),
    () => readMasterKey(parsed),
  );

  return {
    port: parsed.PORT,
    host,
    logLevel: parsed.LOG_LEVEL,
    ...dataPaths(parsed.DATA_DIR),
    webDistDir: path.resolve(parsed.WEB_DIST_DIR ?? path.join(REPO_ROOT, 'apps/web/dist')),
    ffmpegPath: parsed.FFMPEG_PATH,
    ffprobePath: parsed.FFPROBE_PATH,
    ytDlpPath: parsed.YT_DLP_PATH,
    publicOrigin: parsed.PUBLIC_ORIGIN.replace(/\/+$/, ''),
    masterKey,
    sandboxUrl: parsed.SANDBOX_URL.replace(/\/+$/, ''),
    sandboxToken,
    updaterToken: parsed.UPDATER_TOKEN,
    authMode: parsed.AUTH_MODE,
    localAdminPassword: parsed.LOCAL_ADMIN_PASSWORD,
    oidc: {
      issuer: parsed.OIDC_ISSUER?.replace(/\/+$/, ''),
      clientId: parsed.OIDC_CLIENT_ID,
      clientSecret: parsed.OIDC_CLIENT_SECRET,
      scopes: parsed.OIDC_SCOPES,
      allowedRoles: splitCsv(parsed.OIDC_ALLOWED_ROLES),
      allowedSubjects: splitCsv(parsed.OIDC_ALLOWED_SUBJECTS),
      providerName: parsed.OIDC_PROVIDER_NAME,
    },
  };
}
