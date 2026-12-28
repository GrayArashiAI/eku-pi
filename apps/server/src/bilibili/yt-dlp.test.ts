import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { SecretCipher } from '../config/crypto.js';
import { AlertRepository } from '../db/alerts.js';
import { AppSecretRepository } from '../db/app-secrets.js';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { DEFAULT_SETTINGS, type RuntimeSettings } from '../settings/runtime-settings.js';
import {
  CWD,
  type FakeProcessCall,
  FakeProcessRunner,
  type FakeProcessScript,
  recordedRun,
  replay,
} from '../test-harness/fake-process.js';
import { childProcessEnv, createProcessRunner } from '../util/child-process.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { searchArgs } from './search.js';
import { SessdataStore } from './sessdata.js';
import { parseYtDlpJson, YTDLP_DIR_PREFIX, type YtDlpExit, YtDlpRunner } from './yt-dlp.js';

/** A made-up value in the cookie's format. */
const SESS_VALUE = 'f4k3s3ss%2C1767225600%2Cab*cd';
const PREFIX = [
  '--ignore-config',
  '--no-cache-dir',
  '--no-progress',
  '--encoding',
  'utf-8',
  '--sleep-requests',
  '0.5',
];
const COOKIES = ['--cookies', `${CWD}/cookies.txt`];
const VIDEO_ARGS = [
  '-J',
  '--no-playlist',
  '--skip-download',
  'https://www.bilibili.com/video/BV1FakeVidA1',
];
const SEARCH_ARGS = searchArgs('纸箱猫', 6);
const COOKIE_JAR = `# Netscape HTTP Cookie File\n.bilibili.com\tTRUE\t/\tTRUE\t0\tSESSDATA\t${SESS_VALUE}\n`;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

const idSchema = z.looseObject({ id: z.string() });
const readId = async (exit: YtDlpExit) => parseYtDlpJson(exit.stdout, idSchema).id;
const searchSchema = z.looseObject({ entries: z.array(idSchema) });
const readEntries = async (exit: YtDlpExit) =>
  parseYtDlpJson(exit.stdout, searchSchema).entries.map((e) => e.id);

function setup(
  opts: {
    scripts?: FakeProcessScript[];
    sessdata?: 'valid' | 'expired';
    /** Spawns for real, a binary that does not exist. */
    realSpawn?: boolean;
  } = {},
) {
  const handle: DatabaseHandle = openDatabase(':memory:');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-test-ytdlp-root-'));
  cleanups.push(() => {
    handle.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
  const clock = new VirtualClock();
  const settings = new AppSettingsService(handle, clock);
  const alerts = new AlertRepository(handle);
  const logLines: string[] = [];
  const logger = pino({ level: 'trace' }, { write: (line: string) => logLines.push(line) });
  const sessdata = new SessdataStore({
    secrets: new AppSecretRepository(handle, new SecretCipher(crypto.randomBytes(32))),
    alerts,
    clock,
    logger,
  });
  if (opts.sessdata) sessdata.set(SESS_VALUE);
  if (opts.sessdata === 'expired') sessdata.markExpired(clock.now());
  const proc = new FakeProcessRunner(clock, opts.scripts ?? []);
  const runner = new YtDlpRunner({
    binary: opts.realSpawn ? path.join(tmpRoot, 'no-yt-dlp-here') : 'yt-dlp',
    run: opts.realSpawn ? createProcessRunner(clock) : proc.run,
    sessdata,
    settings,
    clock,
    logger,
    alerts,
    tmpRoot,
  });
  const setBilibili = (patch: Partial<RuntimeSettings['bilibili']>) =>
    settings.override({
      ...DEFAULT_SETTINGS,
      bilibili: { ...DEFAULT_SETTINGS.bilibili, ...patch },
    });
  const codes = () => alerts.list().map((a) => a.code);
  const single = (args = VIDEO_ARGS, extra: { signal?: AbortSignal; useLogin?: boolean } = {}) =>
    runner.run(
      {
        args,
        mode: 'video',
        useLogin: extra.useLogin ?? false,
        timeoutMs: 60_000,
        ...(extra.signal ? { signal: extra.signal } : {}),
      },
      readId,
    );
  const search = (args: readonly string[] = SEARCH_ARGS) =>
    runner.run({ args, mode: 'search', useLogin: false, timeoutMs: 60_000 }, readEntries);
  return {
    clock,
    settings,
    alerts,
    logLines,
    sessdata,
    proc,
    runner,
    tmpRoot,
    setBilibili,
    codes,
    single,
    search,
  };
}

/** What the cookie file holds while the fake process runs, or null when there is none. */
function cookieSeen(call: FakeProcessCall): string | null {
  const file = path.join(call.opts.cwd, 'cookies.txt');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

describe('YtDlpRunner', () => {
  it('starts yt-dlp without config or cache, in a private directory with a minimal environment', async () => {
    vi.stubEnv('EKU_MASTER_KEY', 'master-key-must-stay-home');
    vi.stubEnv('GEMINI_API_KEY', 'gemini-key-must-stay-home');
    cleanups.push(() => vi.unstubAllEnvs());
    const t = setup({ scripts: [replay('video-single', [...PREFIX, ...VIDEO_ARGS])] });
    t.setBilibili({ stderrMaxBytes: 70_000, outputMaxBytes: 2_000_000 });

    expect(await t.single()).toEqual({ ok: true, value: 'BV1FakeVidA1' });

    const [call] = t.proc.calls;
    if (!call) throw new Error('no run');
    expect(call.file).toBe('yt-dlp');
    expect(call.args.slice(0, 2)).toEqual(['--ignore-config', '--no-cache-dir']);
    const dir = call.opts.cwd;
    expect(path.dirname(dir)).toBe(t.tmpRoot);
    expect(path.basename(dir).startsWith(YTDLP_DIR_PREFIX)).toBe(true);
    expect(call.opts.env).toEqual({
      ...childProcessEnv(process.env, process.platform),
      HOME: dir,
      PYTHONIOENCODING: 'utf-8',
    });
    const values = Object.values(call.opts.env);
    expect(values).not.toContain('master-key-must-stay-home');
    expect(values).not.toContain('gemini-key-must-stay-home');
    expect(call.opts.timeoutMs).toBe(60_000);
    expect(call.opts.maxStderrBytes).toBe(70_000);
    expect(call.opts.maxStdoutBytes).toBe(2_000_000);
    // The run's directory is gone once the result is back.
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('writes the cookie file only while the process runs, and deletes it however the run ends', async () => {
    const seen: Array<string | null> = [];
    const modes: number[] = [];
    const during = (call: FakeProcessCall) => {
      seen.push(cookieSeen(call));
      modes.push(fs.statSync(path.join(call.opts.cwd, 'cookies.txt')).mode & 0o777);
    };
    const withLogin = [...PREFIX, ...COOKIES, ...VIDEO_ARGS];
    const t = setup({
      sessdata: 'valid',
      scripts: [
        replay('video-single', withLogin, { during }),
        replay('not-found', withLogin, { during }),
        { args: withLogin, hang: true, during },
        { args: withLogin, hang: true, during },
        replay('video-single', withLogin, { during }),
      ],
    });
    const login = { useLogin: true };
    const storedAt = t.clock.now();

    expect((await t.single(VIDEO_ARGS, login)).ok).toBe(true);
    expect(await t.single(VIDEO_ARGS, login)).toMatchObject({ ok: false, failure: 'not_found' });

    const timedOut = t.single(VIDEO_ARGS, login);
    await vi.waitFor(() => expect(t.proc.calls).toHaveLength(3));
    await t.clock.advanceBy(60_000);
    expect(await timedOut).toMatchObject({ ok: false, failure: 'timeout' });
    expect(t.proc.calls[2]?.killedBy).toBe('timeout');

    const controller = new AbortController();
    const aborted = t.single(VIDEO_ARGS, { ...login, signal: controller.signal });
    await vi.waitFor(() => expect(t.proc.calls).toHaveLength(4));
    controller.abort(new Error('halt'));
    expect(await aborted).toMatchObject({ ok: false, failure: 'aborted' });
    expect(t.proc.calls[3]?.killedBy).toBe('signal');

    let cookieAtRead: boolean | null = null;
    let loginAtRead: YtDlpExit['login'] | null = null;
    await expect(
      t.runner.run(
        { args: VIDEO_ARGS, mode: 'video', useLogin: true, timeoutMs: 60_000 },
        async (exit) => {
          cookieAtRead = fs.existsSync(path.join(exit.dir, 'cookies.txt'));
          loginAtRead = exit.login;
          throw new Error('reader failed');
        },
      ),
    ).rejects.toThrow('reader failed');
    expect(cookieAtRead).toBe(false);
    // The run names the value it sent by the time it was stored.
    expect(loginAtRead).toEqual({ state: 'sent', updatedAt: storedAt });

    expect(seen).toEqual(Array(5).fill(COOKIE_JAR));
    if (process.platform !== 'win32') expect(modes).toEqual(Array(5).fill(0o600));
    for (const call of t.proc.calls) {
      expect(fs.existsSync(call.opts.cwd)).toBe(false);
    }
    // The value reaches no argv, environment or log line.
    for (const call of t.proc.calls) {
      expect(call.args.join(' ')).not.toContain(SESS_VALUE);
      expect(Object.values(call.opts.env).join(' ')).not.toContain(SESS_VALUE);
    }
    expect(t.logLines.join('')).not.toContain(SESS_VALUE);
  });

  it('passes no cookie without a stored value, with an expired one, or without useLogin', async () => {
    const seen: Array<string | null> = [];
    const during = (call: FakeProcessCall) => {
      seen.push(cookieSeen(call));
    };
    const plain = [...PREFIX, ...VIDEO_ARGS];
    const missing = setup({ scripts: [replay('video-single', plain, { during })] });
    const expired = setup({
      sessdata: 'expired',
      scripts: [replay('video-single', plain, { during })],
    });
    const notAsked = setup({
      sessdata: 'valid',
      scripts: [replay('video-single', plain, { during })],
    });
    const logins: string[] = [];
    const readLogin = async (exit: YtDlpExit) => {
      logins.push(exit.login.state);
      return null;
    };
    const req = { args: VIDEO_ARGS, mode: 'video' as const, timeoutMs: 60_000 };
    await missing.runner.run({ ...req, useLogin: true }, readLogin);
    await expired.runner.run({ ...req, useLogin: true }, readLogin);
    await notAsked.runner.run({ ...req, useLogin: false }, readLogin);
    expect(logins).toEqual(['missing', 'expired', 'missing']);
    expect(seen).toEqual([null, null, null]);
  });

  it('runs one at a time with maxConcurrentRuns 1, and an aborted wait is aborted', async () => {
    const plain = [...PREFIX, ...VIDEO_ARGS];
    const t = setup({
      scripts: [{ args: plain, hang: true }, replay('video-single', plain)],
    });
    t.setBilibili({ maxConcurrentRuns: 1 });
    const first = t.single();
    await vi.waitFor(() => expect(t.proc.calls).toHaveLength(1));

    const waitAbort = new AbortController();
    const waiting = t.single(VIDEO_ARGS, { signal: waitAbort.signal });
    const second = t.single();
    await new Promise((resolve) => setImmediate(resolve));
    expect(t.proc.calls).toHaveLength(1);
    waitAbort.abort(new Error('halt'));
    expect(await waiting).toMatchObject({ ok: false, failure: 'aborted' });

    await t.clock.advanceBy(60_000);
    expect(await first).toMatchObject({ ok: false, failure: 'timeout' });
    expect(await second).toEqual({ ok: true, value: 'BV1FakeVidA1' });
    expect(t.proc.calls).toHaveLength(2);
  });

  it('reports a spawn failure after a good probe as unavailable, without changing the probe result', async () => {
    const enoent = Object.assign(new Error('spawn yt-dlp ENOENT'), { code: 'ENOENT' });
    const t = setup({
      scripts: [
        { args: ['--version'], stdout: '2026.12.01\n' },
        { args: [...PREFIX, ...VIDEO_ARGS], spawnError: enoent, repeat: true },
      ],
    });
    expect(await t.runner.probe()).toMatchObject({
      available: true,
      version: '2026.12.01',
      error: null,
      lastSpawnError: null,
    });

    expect(await t.single()).toEqual({
      ok: false,
      failure: 'unavailable',
      message: 'spawn yt-dlp ENOENT',
    });
    expect(await t.single()).toMatchObject({ ok: false, failure: 'unavailable' });
    expect(t.runner.status()).toMatchObject({
      available: true,
      lastSpawnError: 'spawn yt-dlp ENOENT',
    });
    expect(t.codes()).toEqual(['YTDLP_UNAVAILABLE']);
  });

  it('fails a run whose arguments spawn refuses, without taking the binary for missing', async () => {
    const t = setup({ realSpawn: true });
    expect(await t.search(searchArgs('猫\u0000狗', 5))).toEqual({
      ok: false,
      failure: 'failed',
      message: 'yt-dlp 没能启动',
    });
    expect(t.runner.status().lastSpawnError).toBeNull();
    expect(t.codes()).toEqual([]);
    expect(t.logLines.some((l) => l.includes('"code":"ERR_INVALID_ARG_VALUE"'))).toBe(true);
    // The run's directory is gone.
    expect(fs.readdirSync(t.tmpRoot)).toEqual([]);
  });

  it('records a failed probe once and clears the last spawn error on the next probe', async () => {
    const enoent = Object.assign(new Error('spawn yt-dlp ENOENT'), { code: 'ENOENT' });
    const t = setup({
      scripts: [
        { args: ['--version'], spawnError: enoent },
        { args: ['--version'], spawnError: enoent },
        { args: ['--version'], stdout: '2026.12.01\n' },
      ],
    });
    expect(await t.runner.probe()).toMatchObject({
      available: false,
      version: null,
      error: 'spawn yt-dlp ENOENT',
    });
    await t.runner.probe();
    expect(t.codes()).toEqual(['YTDLP_UNAVAILABLE']);
    expect(await t.runner.probe()).toMatchObject({ available: true, version: '2026.12.01' });
    const [probe] = t.proc.calls;
    expect(probe?.opts.cwd).toBe(t.tmpRoot);
  });

  it('pauses after a 412, refuses without spawning during the cooldown, and alerts once per streak', async () => {
    const plain = [...PREFIX, ...VIDEO_ARGS];
    const t = setup({
      scripts: [
        replay('blocked-412-http', plain),
        replay('blocked-412-server', plain),
        replay('video-single', plain),
        replay('blocked-412-http', plain),
      ],
    });
    t.setBilibili({ blockedCooldownSec: 600 });
    const start = t.clock.now();

    expect(await t.single()).toMatchObject({ ok: false, failure: 'blocked' });
    expect(t.runner.status().blockedUntil).toBe(start + 600_000);
    expect(await t.single()).toEqual({
      ok: false,
      failure: 'cooling_down',
      message: expect.any(String),
      cooldownUntil: start + 600_000,
    });
    expect(t.proc.calls).toHaveLength(1);
    expect(t.codes()).toEqual(['BILIBILI_BLOCKED']);
    expect(t.alerts.list()[0]?.title).toBe('B 站拦截了请求（412），B 站工具暂停 10 分钟');

    // Still the same streak: the second 412 alerts no more.
    await t.clock.advanceBy(600_000);
    expect(t.runner.status().blockedUntil).toBeNull();
    expect(await t.single()).toMatchObject({ ok: false, failure: 'blocked' });
    expect(t.codes()).toEqual(['BILIBILI_BLOCKED']);

    // A run without a 412 ends the streak; the next 412 alerts again.
    await t.clock.advanceBy(600_000);
    expect((await t.single()).ok).toBe(true);
    expect(await t.single()).toMatchObject({ ok: false, failure: 'blocked' });
    expect(t.codes()).toEqual(['BILIBILI_BLOCKED', 'BILIBILI_BLOCKED']);
  });

  it('classifies a single video run as not_found, members_only, output_too_large or failed', async () => {
    const plain = [...PREFIX, ...VIDEO_ARGS];
    const t = setup({
      scripts: [
        replay('not-found', plain),
        replay('members-only', plain),
        { args: plain, stdout: Buffer.alloc(1_000_001, 0x20) },
        { args: plain, exitCode: 2, stderr: 'ERROR: [BiliBili] BV1FakeVidA1: Unsupported URL\n' },
        { args: plain, exitCode: 1 },
        { args: plain, stdout: 'not json' },
        { args: plain, stdout: '{"title":"no id"}' },
      ],
    });
    t.setBilibili({ outputMaxBytes: 1_000_000 });
    expect(await t.single()).toEqual({
      ok: false,
      failure: 'not_found',
      message: recordedRun('not-found').stderr.trim(),
    });
    expect(await t.single()).toMatchObject({ ok: false, failure: 'members_only' });
    expect(await t.single()).toEqual({
      ok: false,
      failure: 'output_too_large',
      message: 'yt-dlp 的输出超过了 1000000 字节',
    });
    expect(await t.single()).toEqual({
      ok: false,
      failure: 'failed',
      message: 'ERROR: [BiliBili] BV1FakeVidA1: Unsupported URL',
    });
    expect(await t.single()).toEqual({ ok: false, failure: 'failed', message: 'yt-dlp 退出码 1' });
    for (let i = 0; i < 2; i++) {
      expect(await t.single()).toEqual({
        ok: false,
        failure: 'failed',
        message: 'yt-dlp 的输出格式和预期不一致',
      });
    }
    // The output is never logged; the field path is.
    expect(t.logLines.join('')).not.toContain('no id');
    expect(t.logLines.some((l) => l.includes('"path":"id"'))).toBe(true);
  });

  it('pauses searches alone after a refused one, and alerts once per streak', async () => {
    const search = [...PREFIX, ...SEARCH_ARGS];
    const t = setup({
      scripts: [
        // The search plugin's words for a captcha, printed with an empty list.
        replay('search-refused', search),
        replay('video-single', [...PREFIX, ...VIDEO_ARGS]),
        {
          args: search,
          exitCode: 1,
          stdout: '{"entries":[]}',
          stderr: 'ERROR: 纸箱猫: Unable to search: HTTP Error 412: Precondition Failed\n',
        },
        replay('search', search),
        replay('search-refused', search),
      ],
    });
    expect(await t.search()).toEqual({
      ok: false,
      failure: 'blocked',
      message: 'ERROR: Request is blocked by server (captcha wanted)',
    });
    expect(t.runner.status()).toMatchObject({
      blockedUntil: null,
      searchBlockedUntil: t.clock.now() + 600_000,
    });
    expect(await t.search()).toMatchObject({ ok: false, failure: 'cooling_down' });
    // A video still answers, which says nothing about searches.
    expect((await t.single()).ok).toBe(true);

    await t.clock.advanceBy(600_000);
    expect(await t.search()).toMatchObject({ ok: false, failure: 'blocked' });
    expect(t.alerts.list().map((a) => a.title)).toEqual(['B 站拒绝了搜索，B 站搜索暂停 10 分钟']);

    await t.clock.advanceBy(600_000);
    expect((await t.search()).ok).toBe(true);
    expect(await t.search()).toMatchObject({ ok: false, failure: 'blocked' });
    expect(t.codes()).toEqual(['BILIBILI_BLOCKED', 'BILIBILI_BLOCKED']);
  });

  it('fails a search by its exit code, never as a missing or paid video', async () => {
    const line = 'ERROR: Video unavailable: Unable to search: HTTP Error 404: Not Found';
    const args = searchArgs('Video unavailable', 6);
    const t = setup({
      scripts: [
        // yt-dlp prints an empty list with its errors.
        { args: [...PREFIX, ...args], exitCode: 1, stdout: '{"entries":[]}', stderr: `${line}\n` },
        { args: [...PREFIX, ...args], stdout: 'not json' },
      ],
    });
    expect(await t.search(args)).toEqual({ ok: false, failure: 'failed', message: line });
    expect(await t.search(args)).toEqual({
      ok: false,
      failure: 'failed',
      message: 'yt-dlp 的输出格式和预期不一致',
    });
  });

  it('takes a 412 in a search query for the query, not for a block', async () => {
    const args = searchArgs('SCP 412', 6);
    // yt-dlp names a search by its query in the error line.
    const line =
      'ERROR: [BiliWbiSearch] SCP 412: Unable to search: HTTP Error 500: Internal Server Error';
    const t = setup({
      scripts: [{ args: [...PREFIX, ...args], exitCode: 1, stderr: `${line}\n` }],
    });
    expect(await t.search(args)).toEqual({ ok: false, failure: 'failed', message: line });
    expect(t.runner.status().searchBlockedUntil).toBeNull();
    expect(t.codes()).toEqual([]);
  });

  it('refuses a run whose capped timeout is used up without spawning', async () => {
    const t = setup();
    expect(
      await t.runner.run(
        { args: VIDEO_ARGS, mode: 'video', useLogin: false, timeoutMs: 0 },
        readId,
      ),
    ).toMatchObject({ ok: false, failure: 'timeout' });
    expect(t.proc.calls).toHaveLength(0);
  });

  it('sweeps the run directories a crash left behind', async () => {
    const t = setup();
    fs.mkdirSync(path.join(t.tmpRoot, `${YTDLP_DIR_PREFIX}leftover1`));
    fs.writeFileSync(path.join(t.tmpRoot, `${YTDLP_DIR_PREFIX}leftover1`, 'cookies.txt'), 'x');
    fs.mkdirSync(path.join(t.tmpRoot, `${YTDLP_DIR_PREFIX}leftover2`));
    fs.mkdirSync(path.join(t.tmpRoot, 'someone-else'));
    fs.writeFileSync(path.join(t.tmpRoot, `${YTDLP_DIR_PREFIX}file`), 'not a directory');

    expect(await t.runner.sweepStaleDirs()).toBe(2);
    expect(fs.readdirSync(t.tmpRoot).sort()).toEqual([`${YTDLP_DIR_PREFIX}file`, 'someone-else']);
  });
});
