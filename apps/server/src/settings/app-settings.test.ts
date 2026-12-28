import { type AppSettings, DEFAULT_APP_SETTINGS } from '@eku-pi/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { appSettings } from '../db/schema.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { AppSettingsService } from './app-settings.js';
import {
  DEFAULT_SETTINGS,
  type RuntimeSettings,
  runtimeSettings,
  systemTimeZone,
} from './runtime-settings.js';

describe('AppSettingsService', () => {
  let handle: DatabaseHandle;
  const clock = new VirtualClock(1_797_000_000_000);
  const store = (value: unknown) =>
    handle.db
      .insert(appSettings)
      .values({ key: 'app', valueJson: JSON.stringify(value), updatedAt: 0 })
      .run();

  beforeEach(() => {
    handle = openDatabase(':memory:');
  });

  afterEach(() => {
    handle.close();
  });

  it('returns the defaults when nothing is stored', () => {
    const service = new AppSettingsService(handle, clock);
    expect(service.owner()).toEqual(DEFAULT_APP_SETTINGS);
    expect(service.get()).toEqual(DEFAULT_SETTINGS);
  });

  it('persists a replacement and notifies listeners with the previous value', () => {
    const service = new AppSettingsService(handle, clock);
    const calls: Array<[RuntimeSettings, RuntimeSettings]> = [];
    const unsubscribe = service.onChange((next, prev) => calls.push([next, prev]));
    const next: AppSettings = { ...DEFAULT_APP_SETTINGS, timeZone: 'Asia/Tokyo' };

    expect(service.replace(next)).toEqual(next);
    expect(service.owner()).toEqual(next);
    expect(calls).toEqual([[runtimeSettings(next), DEFAULT_SETTINGS]]);
    expect(new AppSettingsService(handle, clock).get().timeZone).toBe('Asia/Tokyo');
    expect(handle.db.select().from(appSettings).get()).toMatchObject({
      valueJson: JSON.stringify(next),
      updatedAt: clock.now(),
    });

    unsubscribe();
    service.replace(DEFAULT_APP_SETTINGS);
    expect(calls).toHaveLength(1);
  });

  it('rejects incomplete or invalid input without storing it', () => {
    const service = new AppSettingsService(handle, clock);
    let notified = 0;
    service.onChange(() => {
      notified += 1;
    });
    expect(() => service.replace({ timeZone: 'Asia/Tokyo' })).toThrow();
    expect(() => service.replace({ ...DEFAULT_APP_SETTINGS, timeZone: '+08:00' })).toThrow();
    expect(() => service.replace(DEFAULT_SETTINGS)).toThrow();
    expect(notified).toBe(0);
    expect(handle.db.select().from(appSettings).all()).toHaveLength(0);
  });

  it('throws on a stored row that does not validate', () => {
    store({ timeZone: 'Mars/Base' });
    expect(() => new AppSettingsService(handle, clock).get()).toThrow();
  });

  it('fills missing fields of a stored row and drops unknown ones', () => {
    store({ gateway: { maxDeliveredMessages: 40, turnTimeoutSec: 60 }, sandbox: {} });
    const service = new AppSettingsService(handle, clock);
    expect(service.get()).toEqual({
      ...DEFAULT_SETTINGS,
      gateway: { ...DEFAULT_SETTINGS.gateway, maxDeliveredMessages: 40 },
    });
    expect(service.owner()).toEqual({
      ...DEFAULT_APP_SETTINGS,
      gateway: { ...DEFAULT_APP_SETTINGS.gateway, maxDeliveredMessages: 40 },
    });
  });

  it('overrides any value in memory only, until the next replacement', () => {
    const service = new AppSettingsService(handle, clock);
    const seen: number[] = [];
    service.onChange((next) => seen.push(next.qq.requestTimeoutSec));
    service.override({ ...DEFAULT_SETTINGS, qq: { ...DEFAULT_SETTINGS.qq, requestTimeoutSec: 7 } });
    expect(service.get().qq.requestTimeoutSec).toBe(7);
    expect(service.owner()).toEqual(DEFAULT_APP_SETTINGS);
    expect(handle.db.select().from(appSettings).all()).toHaveLength(0);
    service.replace(DEFAULT_APP_SETTINGS);
    expect(seen).toEqual([7, DEFAULT_SETTINGS.qq.requestTimeoutSec]);
  });

  it('notifies every listener even when one throws', () => {
    const service = new AppSettingsService(handle, clock);
    let second = 0;
    service.onChange(() => {
      throw new Error('listener failed');
    });
    service.onChange(() => {
      second += 1;
    });
    expect(() => service.replace(DEFAULT_APP_SETTINGS)).toThrow('listener failed');
    expect(second).toBe(1);
    expect(service.get()).toEqual(DEFAULT_SETTINGS);
  });
});

describe('system time zone', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('applies until the owner sets one, and is UTC when TZ names no zone', () => {
    vi.stubEnv('TZ', 'Europe/Berlin');
    expect(systemTimeZone()).toBe('Europe/Berlin');
    expect(runtimeSettings(DEFAULT_APP_SETTINGS).timeZone).toBe('Europe/Berlin');
    expect(runtimeSettings({ ...DEFAULT_APP_SETTINGS, timeZone: 'Asia/Tokyo' }).timeZone).toBe(
      'Asia/Tokyo',
    );
    vi.stubEnv('TZ', 'Mars/Base');
    expect(systemTimeZone()).toBe('UTC');
  });
});
