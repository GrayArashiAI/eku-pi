import type { SandboxHealthStatus } from '@eku-pi/shared';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AlertRepository } from '../db/alerts.js';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { SandboxMemoryNotice } from './sandbox-memory.js';

const MB = 2 ** 20;
const LOOK_MS = 300_000;

let handle: DatabaseHandle;
let alerts: AlertRepository;
let clock: VirtualClock;
let status: SandboxHealthStatus;

const up = (memoryLimitBytes: number | null, browser = true): SandboxHealthStatus => ({
  reachable: true,
  isolation: { available: true, reason: null, landlockAbi: 6, tcpPorts: true, signalScope: true },
  version: null,
  browser,
  commandBrowser: false,
  memoryLimitBytes,
  checkedAt: 0,
});
const logger = pino({ level: 'silent' });
const notice = () =>
  new SandboxMemoryNotice({ alerts, clock, logger, health: { get: async () => status } });
const unread = () => alerts.list({ acknowledged: false }).map((a) => a.title);
const TITLE = '沙盒的内存上限只有 512 MB，角色用浏览器打开网页时可能失败';

beforeEach(() => {
  handle = openDatabase(':memory:');
  alerts = new AlertRepository(handle);
  clock = new VirtualClock();
});
afterEach(() => handle.close());

describe('SandboxMemoryNotice', () => {
  it('tells the owner once, until the limit is raised', async () => {
    status = { reachable: false, error: 'starting', checkedAt: 0 };
    const first = notice();
    first.start();
    await clock.advanceBy(0);
    expect(unread()).toEqual([]);
    status = up(512 * MB);
    await clock.advanceBy(LOOK_MS);
    await clock.advanceBy(LOOK_MS);
    expect(unread()).toEqual([TITLE]);
    const [alert] = alerts.list();
    expect(JSON.parse(alert?.detailJson ?? '')).toEqual({
      fix: '在服务器上把 compose.yaml 里 sandbox 的 mem_limit 改成 1g，把 tmpfs 里 /tmp 的 size=64m 改成 size=256m，再运行 docker compose up -d。',
    });

    // Read and left as it is: no reminder, not after another start either.
    alerts.acknowledge(alert?.id ?? '', clock.now());
    first.stop();
    const second = notice();
    second.start();
    await clock.advanceBy(LOOK_MS);
    expect(alerts.list()).toHaveLength(1);
    status = up(600 * MB);
    await clock.advanceBy(LOOK_MS);
    expect(unread()).toEqual([TITLE.replace('512', '600')]);
    status = up(1024 * MB);
    await clock.advanceBy(LOOK_MS);
    expect(unread()).toEqual([]);
    second.stop();
  });

  it('looks again after the notification could not be saved', async () => {
    status = up(512 * MB);
    handle.sqlite.pragma('query_only = ON');
    const kept = notice();
    kept.start();
    await clock.advanceBy(0);
    expect(unread()).toEqual([]);
    handle.sqlite.pragma('query_only = OFF');
    await clock.advanceBy(LOOK_MS);
    expect(unread()).toEqual([TITLE]);
    kept.stop();
  });

  it('says nothing without a limit or without a browser', async () => {
    for (const fine of [up(null), up(1024 * MB), up(512 * MB, false)]) {
      status = fine;
      const quiet = notice();
      quiet.start();
      await clock.advanceBy(0);
      quiet.stop();
    }
    expect(alerts.list()).toEqual([]);
  });

  it('is quiet once stopped', async () => {
    status = up(512 * MB);
    const stopped = notice();
    stopped.start();
    stopped.stop();
    await clock.advanceBy(LOOK_MS);
    expect(alerts.list()).toEqual([]);
  });
});
