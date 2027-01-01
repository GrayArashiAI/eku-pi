import { REPOSITORY, type SandboxHealthStatus } from '@eku-pi/shared';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AlertRepository } from '../db/alerts.js';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { FakeGithub } from '../test-harness/fake-github.js';
import { FakeUpdater } from '../test-harness/fake-updater.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { SandboxVersionCheck } from './sandbox-version.js';
import { UpdateChecker } from './update-checker.js';
import { UpdateInstaller } from './update-installer.js';

const MINUTE = 60_000;
const TITLE = '沙盒和程序的版本不一样，有的功能可能用不了';
const COMMAND = 'docker compose pull && docker compose up -d';
const SOURCE = '从源码构建时，改为运行 docker compose up -d --build。';
const ASK = 'POST updater:8080/v1/update';

let handle: DatabaseHandle;
let alerts: AlertRepository;
let clock: VirtualClock;
let github: FakeGithub;
let updater: FakeUpdater;
let status: SandboxHealthStatus;
let running: SandboxVersionCheck[];

const sandbox = (version: string | null): SandboxHealthStatus => ({
  reachable: true,
  isolation: { available: true, reason: null, landlockAbi: 6, tcpPorts: true, signalScope: true },
  version,
  browser: true,
  commandBrowser: false,
  memoryLimitBytes: null,
  checkedAt: 0,
});

/** Starts the check as the server of version 0.1.9 does. */
function start({ withUpdater = true } = {}): SandboxVersionCheck {
  const logger = pino({ level: 'silent' });
  const check = new SandboxVersionCheck({
    health: { get: async () => status },
    updates: new UpdateChecker({ version: '0.1.9', alerts, fetch: github.fetch, clock, logger }),
    installer: withUpdater
      ? new UpdateInstaller({ token: 'token', fetch: updater.fetch, clock })
      : null,
    alerts,
    clock,
    logger,
  });
  running.push(check);
  check.start();
  return check;
}
const asked = () => updater.calls.filter((c) => c === ASK).length;
const unread = () =>
  alerts.list({ acknowledged: false }).filter((a) => a.code !== 'UPDATE_AVAILABLE');
const fixes = () => unread().map((a) => (JSON.parse(a.detailJson) as { fix: string }).fix);

beforeEach(() => {
  handle = openDatabase(':memory:');
  alerts = new AlertRepository(handle);
  clock = new VirtualClock();
  github = new FakeGithub();
  github.releases.set(REPOSITORY, 'v0.1.9');
  updater = new FakeUpdater('token');
  running = [];
});
afterEach(() => {
  for (const check of running) check.stop();
  handle.close();
});

describe('SandboxVersionCheck', () => {
  it('leaves an update the time to replace both containers', async () => {
    status = sandbox('0.1.8');
    start();
    await clock.advanceBy(MINUTE);
    status = { reachable: false, error: 'starting', checkedAt: 0 };
    await clock.advanceBy(2 * MINUTE);
    status = sandbox('0.1.9');
    await clock.advanceBy(30 * MINUTE);
    expect(updater.calls).toEqual([]);
    expect(alerts.list()).toEqual([]);
  });

  it('updates a sandbox that an update left behind', async () => {
    status = sandbox('0.1.8');
    start();
    await clock.advanceBy(2 * MINUTE);
    expect(asked()).toBe(1);
    // Still downloading.
    await clock.advanceBy(10 * MINUTE);
    expect(asked()).toBe(1);
    updater.finish(clock.now(), { updated: 1 });
    status = sandbox('0.1.9');
    await clock.advanceBy(10 * MINUTE);
    expect(asked()).toBe(1);
    expect(alerts.list()).toEqual([]);
  });

  it('tries three times, then tells the owner once until the versions agree', async () => {
    status = sandbox('0.1.8');
    start();
    for (const n of [1, 2, 3]) {
      await clock.advanceBy(n === 1 ? 2 * MINUTE : 5 * MINUTE);
      expect(asked()).toBe(n);
      expect(unread()).toEqual([]);
      updater.finish(clock.now(), {
        containers: [{ name: 'eku-pi-sandbox', error: 'no space left on device' }],
      });
    }
    await clock.advanceBy(30 * MINUTE);
    expect(asked()).toBe(3);
    expect(unread().map((a) => a.title)).toEqual([TITLE]);
    expect(fixes()).toEqual([
      `程序是 0.1.9，沙盒是 0.1.8。自动更新没有成功。更新失败，eku-pi-sandbox：no space left on device。可以在「系统设置」的「更新」里更新，也可以在服务器上运行 ${COMMAND}。${SOURCE}`,
    ]);

    status = sandbox('0.1.9');
    await clock.advanceBy(5 * MINUTE);
    expect(unread()).toEqual([]);
    // Another update that fails gets its own tries.
    status = sandbox('0.1.10');
    await clock.advanceBy(5 * MINUTE);
    expect(asked()).toBe(4);
  });

  it('counts a try that GitHub or the updater refuses', async () => {
    status = sandbox('0.1.8');
    github.answer = () => new Response(null, { status: 500 });
    start();
    await clock.advanceBy(2 * MINUTE);
    expect(asked()).toBe(0);
    github.answer = null;
    updater.answer = () => new Response(null, { status: 401 });
    await clock.advanceBy(10 * MINUTE);
    expect(asked()).toBe(2);
    expect(unread()).toEqual([]);
    await clock.advanceBy(5 * MINUTE);
    expect(asked()).toBe(2);
    expect(fixes()[0]).toContain('自动更新没有成功。更新容器不接受 UPDATER_TOKEN，');
  });

  it('never installs a release that the owner has not asked for', async () => {
    status = sandbox('0.1.8');
    github.releases.set(REPOSITORY, 'v0.1.10');
    start();
    await clock.advanceBy(30 * MINUTE);
    expect(asked()).toBe(0);
    expect(fixes()).toEqual([
      `程序是 0.1.9，沙盒是 0.1.8。可以在「系统设置」的「更新」里更新，也可以在服务器上运行 ${COMMAND}。${SOURCE}`,
    ]);
    // The owner then updates, and only the sandbox is replaced.
    status = sandbox('0.1.10');
    await clock.advanceBy(5 * MINUTE);
    expect(asked()).toBe(1);
  });

  it('only tells the owner without an updater', async () => {
    status = sandbox(null);
    start({ withUpdater: false });
    await clock.advanceBy(30 * MINUTE);
    expect(github.calls).toEqual([]);
    expect(unread()).toHaveLength(1);
    expect(fixes()).toEqual([
      `程序是 0.1.9，沙盒是更早的版本。在服务器上运行 ${COMMAND}，就能更新到同一个版本。${SOURCE}`,
    ]);
    // Another version that differs as well replaces what was said about this one.
    status = sandbox('0.1.8');
    await clock.advanceBy(5 * MINUTE);
    expect(unread()).toHaveLength(1);
    expect(fixes()[0]).toContain('沙盒是 0.1.8。');
  });

  it('looks again after the notification could not be saved', async () => {
    status = sandbox('0.1.8');
    handle.sqlite.pragma('query_only = ON');
    start({ withUpdater: false });
    await clock.advanceBy(2 * MINUTE);
    handle.sqlite.pragma('query_only = OFF');
    expect(alerts.list()).toEqual([]);
    await clock.advanceBy(5 * MINUTE);
    expect(unread()).toHaveLength(1);
  });

  it('is quiet once stopped', async () => {
    status = sandbox('0.1.8');
    start().stop();
    await clock.advanceBy(30 * MINUTE);
    expect(updater.calls).toEqual([]);
    expect(alerts.list()).toEqual([]);
  });
});
