import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configWarnings, loadConfig, loadToolConfig, prepareDataDirs } from './env.js';

const TOKEN = 'env-test-sandbox-token-0123456789';
const KEY = Buffer.alloc(32, 7).toString('base64');
const BASE = {
  NODE_ENV: 'test',
  SANDBOX_TOKEN_FILE: '/token',
  LOCAL_ADMIN_PASSWORD: 'env-test-password',
};

const load = (env: Record<string, string | undefined> = {}) =>
  loadConfig({ ...BASE, ...env }, () => TOKEN);

describe('loadConfig problems', () => {
  it('names every missing value at once', () => {
    const start = () => loadConfig({ NODE_ENV: 'production' }, () => TOKEN);
    expect(start).toThrow(/LOCAL_ADMIN_PASSWORD.*\n.*SANDBOX_TOKEN_FILE.*\n.*EKU_MASTER_KEY/);
  });

  it('refuses an address without http:// or https://', () => {
    for (const address of ['localhost:3000', 'bot.example.com', 'ftp://bot.example.com']) {
      expect(() => load({ PUBLIC_ORIGIN: address }), address).toThrow(/PUBLIC_ORIGIN: must be/);
    }
    expect(load({ PUBLIC_ORIGIN: 'https://bot.example.com/' }).publicOrigin).toBe(
      'https://bot.example.com',
    );
  });
});

describe('loadConfig defaults', () => {
  // `pnpm dev:server` runs in apps/server; the defaults must not depend on that directory.
  it('resolves the data and web directories against the repository root', () => {
    const cwd = process.cwd();
    process.chdir(path.resolve(import.meta.dirname, '../..'));
    let config: ReturnType<typeof loadConfig>;
    try {
      config = load();
    } finally {
      process.chdir(cwd);
    }
    const root = path.dirname(config.dataDir);

    expect(path.basename(config.dataDir)).toBe('data');
    expect(fs.existsSync(path.join(root, 'pnpm-workspace.yaml'))).toBe(true);
    expect(config.dbPath).toBe(path.join(root, 'data', 'eku-pi.db'));
    expect(config.webDistDir).toBe(path.join(root, 'apps', 'web', 'dist'));
  });

  it('uses the data directory it is given', () => {
    const config = load({ DATA_DIR: '/srv/eku/data' });
    expect(config.dataDir).toBe(path.resolve('/srv/eku/data'));
    expect(config.skillsDir).toBe(path.resolve('/srv/eku/data/skills'));
  });

  it('finds ffmpeg and ffprobe on PATH unless their paths are given', () => {
    const defaults = load();
    expect(defaults).toMatchObject({ ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe' });
    expect(load({ FFMPEG_PATH: '/opt/ff/ffmpeg', FFPROBE_PATH: '/opt/ff/ffprobe' })).toMatchObject({
      ffmpegPath: '/opt/ff/ffmpeg',
      ffprobePath: '/opt/ff/ffprobe',
    });
  });

  it('finds yt-dlp on PATH unless its path is given', () => {
    expect(load().ytDlpPath).toBe('yt-dlp');
    expect(load({ YT_DLP_PATH: '/opt/yt-dlp_linux' }).ytDlpPath).toBe('/opt/yt-dlp_linux');
  });

  it('reads an empty program path as unset', () => {
    expect(load({ FFMPEG_PATH: '', FFPROBE_PATH: '', YT_DLP_PATH: '' })).toMatchObject({
      ffmpegPath: 'ffmpeg',
      ffprobePath: 'ffprobe',
      ytDlpPath: 'yt-dlp',
    });
  });

  it('names each invalid variable on a line of its own', () => {
    let message = '';
    try {
      load({ PORT: 'abc', AUTH_MODE: 'none', PUBLIC_ORIGIN: 'nas' });
    } catch (err) {
      message = err instanceof Error ? err.message : '';
    }
    const [title, ...lines] = message.split('\n');
    expect(title).toBe('Invalid environment variables:');
    expect(lines.map((line) => line.trim().split(':')[0]).sort()).toEqual([
      'AUTH_MODE',
      'PORT',
      'PUBLIC_ORIGIN',
    ]);
  });
});

describe('login settings', () => {
  const production = { NODE_ENV: 'production', EKU_MASTER_KEY: KEY };
  const oidc = {
    ...production,
    AUTH_MODE: 'oidc',
    LOCAL_ADMIN_PASSWORD: undefined,
    OIDC_ISSUER: 'https://auth.example.com',
    OIDC_CLIENT_ID: 'eku',
    OIDC_ALLOWED_ROLES: 'admin',
  };

  it('keeps dev_bypass on this machine and out of production', () => {
    const bypass = { AUTH_MODE: 'dev_bypass', LOCAL_ADMIN_PASSWORD: undefined };
    expect(load(bypass).host).toBe('127.0.0.1');
    expect(load({ ...bypass, HOST: '' }).host).toBe('127.0.0.1');
    for (const host of ['localhost', '127.0.0.2', '::1']) {
      expect(load({ ...bypass, HOST: host }).host).toBe(host);
    }
    for (const host of ['0.0.0.0', '::', '192.168.1.5', 'nas.localhost.example.com']) {
      expect(() => load({ ...bypass, HOST: host })).toThrow(/HOST=127\.0\.0\.1/);
    }
    expect(() => load({ ...bypass, ...production })).toThrow(/production/);
  });

  it('listens beyond this machine only when HOST says so', () => {
    expect(load().host).toBe('127.0.0.1');
    expect(load({ ...oidc, HOST: '' }).host).toBe('127.0.0.1');
    expect(load({ HOST: '0.0.0.0' }).host).toBe('0.0.0.0');
    expect(load({ ...oidc, HOST: '192.168.1.5' }).host).toBe('192.168.1.5');
  });

  it('needs a password for local login', () => {
    for (const password of [undefined, '', '   ']) {
      expect(() => load({ LOCAL_ADMIN_PASSWORD: password })).toThrow(/LOCAL_ADMIN_PASSWORD/);
    }
    expect(configWarnings(load({ LOCAL_ADMIN_PASSWORD: 'elevenchars' }))).toEqual([
      expect.stringContaining('shorter than 12'),
    ]);
    expect(configWarnings(load({ LOCAL_ADMIN_PASSWORD: 'twelve-chars' }))).toEqual([]);
  });

  it('needs an issuer and a client id for OIDC', () => {
    expect(() => load({ ...oidc, OIDC_ISSUER: '' })).toThrow(/OIDC_ISSUER/);
    expect(() => load({ ...oidc, OIDC_CLIENT_ID: undefined })).toThrow(/OIDC_CLIENT_ID/);
  });

  it('lets every account of the OIDC provider in only when told to', () => {
    const open = { ...oidc, OIDC_ALLOWED_ROLES: ' , ' };
    expect(() => load(open)).toThrow(/OIDC_ALLOWED_SUBJECTS/);
    expect(() => load({ ...open, OIDC_ALLOW_ANY_ACCOUNT: 'false' })).toThrow(/ANY_ACCOUNT=true/);
    expect(configWarnings(load({ ...open, OIDC_ALLOW_ANY_ACCOUNT: 'true' }))).toEqual([
      expect.stringContaining('administrator'),
    ]);
    expect(configWarnings(load(oidc))).toEqual([]);
    expect(configWarnings(load({ ...open, OIDC_ALLOWED_SUBJECTS: 'sub-1' }))).toEqual([]);
  });

  it('needs the master key outside tests', () => {
    for (const NODE_ENV of ['development', 'production', undefined]) {
      expect(() => load({ NODE_ENV })).toThrow(/EKU_MASTER_KEY/);
      expect(load({ NODE_ENV, EKU_MASTER_KEY: KEY }).masterKey).toEqual(Buffer.alloc(32, 7));
    }
  });
});

describe('prepareDataDirs', () => {
  const dir = path.join(os.tmpdir(), `eku-env-${process.pid}`);

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('creates the data folder with its subfolders', () => {
    const config = load({ DATA_DIR: dir });
    prepareDataDirs(config);
    expect(fs.statSync(config.sessionsDir).isDirectory()).toBe(true);
    expect(fs.statSync(config.mediaDir).isDirectory()).toBe(true);
  });

  it('names the folder and the needed uid when it cannot write there', () => {
    vi.spyOn(fs, 'mkdirSync').mockImplementation(() => {
      throw new Error('EACCES: permission denied');
    });
    // Windows has no uids.
    const original = process.getuid;
    process.getuid = () => 1000;
    try {
      const config = load({ DATA_DIR: dir });
      expect(() => prepareDataDirs(config)).toThrow(
        `Cannot write to DATA_DIR ${config.dataDir}; the folder and everything in it must belong to uid 1000`,
      );
    } finally {
      if (original) process.getuid = original;
      else delete process.getuid;
    }
  });

  it('refuses a folder that exists but cannot be written', () => {
    vi.spyOn(fs, 'accessSync').mockImplementation(() => {
      throw new Error('EACCES: permission denied');
    });
    expect(() => prepareDataDirs(load({ DATA_DIR: dir }))).toThrow(/Cannot write to DATA_DIR/);
  });
});

describe('loadToolConfig', () => {
  it('reads the data paths and the master key without the server-only settings', () => {
    const config = loadToolConfig({
      NODE_ENV: 'production',
      DATA_DIR: '/srv/eku/data',
      EKU_MASTER_KEY: KEY,
    });
    expect(config).toEqual({
      dbPath: path.join(path.resolve('/srv/eku/data'), 'eku-pi.db'),
      mediaDir: path.join(path.resolve('/srv/eku/data'), 'media'),
      masterKey: Buffer.alloc(32, 7),
    });
  });

  it('needs the master key outside tests, as the server does', () => {
    expect(() => loadToolConfig({ NODE_ENV: 'production' })).toThrow(/EKU_MASTER_KEY/);
    expect(() => loadToolConfig({})).toThrow(/EKU_MASTER_KEY/);
    expect(() => loadToolConfig({ NODE_ENV: 'test', EKU_MASTER_KEY: 'c2hvcnQ=' })).toThrow(
      /32 bytes/,
    );
    expect(loadToolConfig({ NODE_ENV: 'test' }).masterKey).toHaveLength(32);
  });
});
