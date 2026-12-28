import crypto from 'node:crypto';
import pino from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretCipher } from '../config/crypto.js';
import { AlertRepository } from '../db/alerts.js';
import { AppSecretRepository } from '../db/app-secrets.js';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { SessdataStore } from './sessdata.js';

const SESS_VALUE = 'f4k3s3ss%2C1767225600%2Cab*cd';

const handles: DatabaseHandle[] = [];
afterEach(() => {
  for (const h of handles.splice(0)) h.close();
});

function setup() {
  const handle = openDatabase(':memory:');
  handles.push(handle);
  const clock = new VirtualClock();
  const alerts = new AlertRepository(handle);
  const store = new SessdataStore({
    secrets: new AppSecretRepository(handle, new SecretCipher(crypto.randomBytes(32))),
    alerts,
    clock,
    logger: pino({ level: 'silent' }),
  });
  return { clock, alerts, store };
}

describe('SessdataStore', () => {
  it('keeps the value encrypted and describes it by its mask', () => {
    const t = setup();
    expect(t.store.current()).toEqual({ state: 'missing' });
    expect(t.store.loginState()).toBe('missing');
    t.store.set(SESS_VALUE);
    expect(t.store.current()).toEqual({
      state: 'valid',
      value: SESS_VALUE,
      updatedAt: t.clock.now(),
    });
    expect(t.store.loginState()).toBe('valid');
    const info = t.store.describe();
    expect(info).toEqual({
      configured: true,
      mask: expect.any(String),
      updatedAt: t.clock.now(),
      invalidAt: null,
    });
    expect(info.mask).not.toContain(SESS_VALUE);
    t.store.clear();
    expect(t.store.current()).toEqual({ state: 'missing' });
    expect(t.store.describe().configured).toBe(false);
  });

  it('refuses a value that could break the cookie line', () => {
    const t = setup();
    for (const value of ['a\tb', 'a\nb', 'a b', 'a;b', '']) {
      expect(() => t.store.set(value), JSON.stringify(value)).toThrow();
    }
    expect(t.store.current()).toEqual({ state: 'missing' });
  });

  it('alerts once when a valid value expires, and a new value clears the mark', () => {
    const t = setup();
    t.store.markExpired(t.clock.now());
    expect(t.alerts.list()).toEqual([]);

    t.store.set(SESS_VALUE);
    t.store.markExpired(t.clock.now());
    t.store.markExpired(t.clock.now());
    expect(t.store.current()).toEqual({ state: 'expired', invalidAt: t.clock.now() });
    expect(t.store.loginState()).toBe('expired');
    expect(t.alerts.list()).toMatchObject([
      {
        code: 'BILIBILI_LOGIN_EXPIRED',
        severity: 'warn',
        title: 'B 站登录已失效，字幕取不到了，请在设置里换新的 SESSDATA',
      },
    ]);

    t.store.set(`${SESS_VALUE}x`);
    expect(t.store.current()).toEqual({
      state: 'valid',
      value: `${SESS_VALUE}x`,
      updatedAt: t.clock.now(),
    });
  });

  it('leaves a value saved after the refused one valid, and raises no alert for it', () => {
    const t = setup();
    t.store.set(SESS_VALUE);
    const refused = t.clock.now();
    t.clock.setNow(refused + 60_000);
    t.store.set(`${SESS_VALUE}x`);
    t.store.markExpired(refused);
    expect(t.store.current()).toEqual({
      state: 'valid',
      value: `${SESS_VALUE}x`,
      updatedAt: refused + 60_000,
    });
    expect(t.alerts.list()).toEqual([]);
  });
});
