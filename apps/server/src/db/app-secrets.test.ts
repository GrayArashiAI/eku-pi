import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SecretCipher } from '../config/crypto.js';
import { AppSecretRepository } from './app-secrets.js';
import { type DatabaseHandle, openDatabase } from './database.js';
import { appSecrets } from './schema.js';

const NOW = 1_797_000_000_000;
const VALUE = 'abcd1234%2C1797000000%2Cwxyz*00';

let handle: DatabaseHandle;
let secrets: AppSecretRepository;

beforeEach(() => {
  handle = openDatabase(':memory:');
  secrets = new AppSecretRepository(handle, new SecretCipher(crypto.randomBytes(32)));
});

afterEach(() => {
  handle.close();
});

describe('AppSecretRepository', () => {
  it('stores the value encrypted and describes it by its mask only', () => {
    expect(secrets.get('bilibili_sessdata')).toBeNull();
    expect(secrets.describe('bilibili_sessdata')).toBeNull();
    secrets.set('bilibili_sessdata', VALUE, NOW);
    const [row] = handle.db.select().from(appSecrets).all();
    expect(row?.secretEnc).not.toContain(VALUE);
    expect(row).toMatchObject({ key: 'bilibili_sessdata', createdAt: NOW, updatedAt: NOW });
    const info = { mask: SecretCipher.mask(VALUE), updatedAt: NOW, invalidAt: null };
    expect(secrets.describe('bilibili_sessdata')).toEqual(info);
    expect(secrets.get('bilibili_sessdata')).toEqual({ secret: VALUE, ...info });
  });

  it('marks a value invalid once, and a new value clears the mark', () => {
    expect(secrets.markInvalid('bilibili_sessdata', NOW, NOW)).toBe(false);
    secrets.set('bilibili_sessdata', VALUE, NOW);
    expect(secrets.markInvalid('bilibili_sessdata', NOW, NOW + 10)).toBe(true);
    expect(secrets.markInvalid('bilibili_sessdata', NOW, NOW + 20)).toBe(false);
    expect(secrets.describe('bilibili_sessdata')).toMatchObject({
      updatedAt: NOW,
      invalidAt: NOW + 10,
    });

    secrets.set('bilibili_sessdata', `${VALUE}new`, NOW + 30);
    expect(secrets.get('bilibili_sessdata')).toMatchObject({
      secret: `${VALUE}new`,
      updatedAt: NOW + 30,
      invalidAt: null,
    });
    expect(handle.db.select().from(appSecrets).all()).toMatchObject([{ createdAt: NOW }]);
  });

  it('leaves a value set after the refused one alone', () => {
    secrets.set('bilibili_sessdata', VALUE, NOW);
    secrets.set('bilibili_sessdata', `${VALUE}new`, NOW + 30);
    expect(secrets.markInvalid('bilibili_sessdata', NOW, NOW + 40)).toBe(false);
    expect(secrets.describe('bilibili_sessdata')).toMatchObject({
      updatedAt: NOW + 30,
      invalidAt: null,
    });
  });

  it('deletes a stored value', () => {
    expect(secrets.delete('bilibili_sessdata')).toBe(false);
    secrets.set('bilibili_sessdata', VALUE, NOW);
    expect(secrets.delete('bilibili_sessdata')).toBe(true);
    expect(secrets.get('bilibili_sessdata')).toBeNull();
  });

  it('refuses a value encrypted under another master key', () => {
    secrets.set('bilibili_sessdata', VALUE, NOW);
    const other = new AppSecretRepository(handle, new SecretCipher(crypto.randomBytes(32)));
    expect(() => other.get('bilibili_sessdata')).toThrow();
    expect(other.describe('bilibili_sessdata')?.mask).toBe(SecretCipher.mask(VALUE));
  });
});
