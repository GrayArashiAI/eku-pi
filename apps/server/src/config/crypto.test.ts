import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SecretCipher } from './crypto.js';

describe('SecretCipher', () => {
  it('encrypts and decrypts secrets using AES-256-GCM and rejects tampering', () => {
    const key = crypto.randomBytes(32);
    const cipher = new SecretCipher(key);
    const ciphertext = cipher.encrypt('sk-super-secret-value');

    expect(ciphertext.startsWith('v1:')).toBe(true);
    expect(ciphertext).not.toContain('sk-super-secret');
    expect(cipher.decrypt(ciphertext)).toBe('sk-super-secret-value');

    const tampered = `${ciphertext.slice(0, -2)}AA`;
    expect(() => cipher.decrypt(tampered)).toThrow();
    expect(SecretCipher.mask('sk-1234567890abc')).toBe('sk-1…0abc');
    expect(SecretCipher.mask('sk-1234567890ab')).toBe('****');
  });
});
