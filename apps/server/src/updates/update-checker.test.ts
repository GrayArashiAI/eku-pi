import { REPOSITORY } from '@eku-pi/shared';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AlertRepository } from '../db/alerts.js';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { FakeGithub } from '../test-harness/fake-github.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { UpdateChecker } from './update-checker.js';

const DAY_MS = 86_400_000;

let handle: DatabaseHandle;
let alerts: AlertRepository;
let clock: VirtualClock;
let github: FakeGithub;

function checker(version: string): UpdateChecker {
  const logger = pino({ level: 'silent' });
  return new UpdateChecker({ version, alerts, fetch: github.fetch, clock, logger });
}

const unread = () => alerts.list({ acknowledged: false }).map((a) => a.title);

beforeEach(() => {
  handle = openDatabase(':memory:');
  alerts = new AlertRepository(handle);
  clock = new VirtualClock(Date.parse('2026-12-30T00:00:00Z'));
  github = new FakeGithub();
});

afterEach(() => handle.close());

describe('UpdateChecker', () => {
  it('notifies about a newer release once', async () => {
    const updates = checker('0.1.5');
    expect(updates.status()).toEqual({ current: '0.1.5', available: null, checkedAt: null });
    github.releases.set(REPOSITORY, 'v0.1.10');
    const found = { current: '0.1.5', available: '0.1.10', checkedAt: clock.now() };
    expect(await updates.check()).toEqual(found);
    expect(updates.status()).toEqual(found);
    expect(unread()).toEqual(['有新版本 0.1.10，正在使用的是 0.1.5']);

    const [alert] = alerts.list();
    alerts.acknowledge(alert?.id ?? '', clock.now());
    await updates.check();
    // Another start of the same version.
    await checker('0.1.5').check();
    expect(alerts.list()).toHaveLength(1);
    expect(unread()).toEqual([]);
  });

  it('says nothing about the running version or an older one', async () => {
    for (const tag of ['v0.1.5', 'v0.1.4', 'v0.0.9']) {
      github.releases.set(REPOSITORY, tag);
      expect((await checker('0.1.5').check()).available, tag).toBeNull();
    }
    for (const tag of ['v0.2.0', 'v1.0.0']) {
      github.releases.set(REPOSITORY, tag);
      expect((await checker('0.1.5').check()).available, tag).toBe(tag.slice(1));
    }
  });

  it('tells patch releases from the ones that need changes by hand', async () => {
    const isPatch = async (version: string, tag: string) => {
      const updates = checker(version);
      expect(updates.isPatchRelease()).toBe(false);
      github.releases.set(REPOSITORY, tag);
      await updates.check();
      return updates.isPatchRelease();
    };
    expect(await isPatch('0.1.5', 'v0.1.10')).toBe(true);
    expect(await isPatch('0.1.5', 'v0.1.5')).toBe(false);
    expect(await isPatch('0.1.5', 'v0.2.0')).toBe(false);
    expect(await isPatch('0.1.5', 'v1.1.6')).toBe(false);
  });

  it('marks the notification as read once the release is followed or installed', async () => {
    github.releases.set(REPOSITORY, 'v0.1.6');
    await checker('0.1.5').check();
    github.releases.set(REPOSITORY, 'v0.1.7');
    await checker('0.1.5').check();
    expect(unread()).toEqual(['有新版本 0.1.7，正在使用的是 0.1.5']);
    await checker('0.1.7').check();
    expect(unread()).toEqual([]);
    expect(alerts.list()).toHaveLength(2);
  });

  it('keeps what it knew when GitHub does not answer', async () => {
    const updates = checker('0.1.5');
    github.releases.set(REPOSITORY, 'v0.1.6');
    const found = await updates.check();
    await clock.advanceBy(1000);
    github.answer = () => Promise.reject(new TypeError('fetch failed'));
    await expect(updates.check()).rejects.toThrow('连不上 GitHub');
    github.answer = () => Response.json({ tag_name: 'nightly' });
    await expect(updates.check()).rejects.toThrow('nightly');
    expect(updates.status()).toEqual(found);
  });

  it('asks at the start and once a day, also after a failure, until it stops', async () => {
    const updates = checker('0.1.5');
    updates.start();
    // The request of the start, which has no release to answer with.
    await expect(updates.check()).rejects.toThrow('HTTP 404');
    await clock.advanceBy(DAY_MS - 1);
    expect(github.calls).toHaveLength(1);
    expect(updates.status().checkedAt).toBeNull();
    github.releases.set(REPOSITORY, 'v0.1.6');
    await clock.advanceBy(1);
    expect(github.calls).toHaveLength(2);
    expect(unread()).toHaveLength(1);
    updates.stop();
    await clock.advanceBy(3 * DAY_MS);
    expect(github.calls).toHaveLength(2);
  });

  it('sends one request for checks at the same time', async () => {
    const updates = checker('0.1.5');
    github.releases.set(REPOSITORY, 'v0.1.6');
    await Promise.all([updates.check(), updates.check()]);
    expect(github.calls).toHaveLength(1);
  });

  it('writes nothing after it stopped', async () => {
    const updates = checker('0.1.5');
    github.releases.set(REPOSITORY, 'v0.1.6');
    const check = updates.check();
    updates.stop();
    await check;
    expect(alerts.list()).toEqual([]);
  });
});
