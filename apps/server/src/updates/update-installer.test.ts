import { beforeEach, describe, expect, it } from 'vitest';
import { FakeUpdater } from '../test-harness/fake-updater.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { UpdateInstaller } from './update-installer.js';

let clock: VirtualClock;
let updater: FakeUpdater;
let installer: UpdateInstaller;

beforeEach(() => {
  clock = new VirtualClock(Date.parse('2026-12-30T00:00:00Z'));
  updater = new FakeUpdater('token');
  installer = new UpdateInstaller({ token: 'token', fetch: updater.fetch, clock });
});

const IDLE = { installing: false, installError: null };
const RUNNING = { installing: true, installError: null };

describe('UpdateInstaller', () => {
  it('asks once and stays at it until the updater reports the end', async () => {
    expect(await installer.state()).toEqual(IDLE);
    expect(updater.calls).toEqual([]);

    // The result of an earlier update says nothing about this one.
    updater.finish(clock.now() - 1000, { skipped: 2 });
    await installer.start();
    await installer.start();
    expect(updater.calls).toEqual(['POST updater:8080/v1/update']);
    expect(await installer.state()).toEqual(RUNNING);

    await clock.advanceBy(60_000);
    // A lost answer is no result.
    updater.answer = () => Promise.reject(new TypeError('fetch failed'));
    expect(await installer.state()).toEqual(RUNNING);
    updater.answer = () => new Response(null, { status: 429 });
    expect(await installer.state()).toEqual(RUNNING);

    updater.answer = null;
    updater.finish(clock.now());
    const { installing, installError } = await installer.state();
    expect(installing).toBe(false);
    expect(installError).toContain('EKU_VERSION');

    await clock.advanceBy(1);
    await installer.start();
    expect(await installer.state()).toEqual(RUNNING);
  });

  it.each([
    ['新版本下载失败', { skipped: 2 }],
    ['新版本下载失败', { scan_failed: true }],
    [
      '更新失败，eku-pi-app-1：failed to stop container',
      {
        failed: 1,
        containers: [
          { name: 'eku-pi-sandbox-1', state: 'Updated' },
          { name: 'eku-pi-app-1', state: 'Failed', error: 'failed to stop container' },
        ],
      },
    ],
  ])('says why it ended: %s', async (text, result) => {
    await installer.start();
    updater.finish(clock.now(), result);
    expect((await installer.state()).installError).toContain(text);
  });

  it('gives up on an updater that never reports', async () => {
    await installer.start();
    await clock.advanceBy(66 * 60_000);
    expect((await installer.state()).installError).toContain('更新没有完成');
  });

  it('says why the updater did not take the request', async () => {
    updater.answer = () => Promise.reject(new TypeError('fetch failed'));
    await expect(installer.start()).rejects.toThrow('COMPOSE_PROFILES=updater');
    for (const [status, text] of [
      [401, 'UPDATER_TOKEN'],
      [429, '正在忙'],
      [500, 'HTTP 500'],
    ] as const) {
      updater.answer = () => new Response(null, { status });
      await expect(installer.start()).rejects.toThrow(text);
    }
    updater.answer = null;
    expect(await installer.state()).toEqual(IDLE);
  });
});
