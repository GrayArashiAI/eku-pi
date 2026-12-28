import { describe, expect, it } from 'vitest';
import { isLoopbackAddress, isLoopbackHostHeader } from './loopback.js';

describe('loopback checks', () => {
  it('knows loopback addresses and nothing else', () => {
    for (const ip of ['127.0.0.1', '127.8.9.10', '::1', '::ffff:127.0.0.1', '::FFFF:127.0.0.1']) {
      expect(isLoopbackAddress(ip), ip).toBe(true);
    }
    for (const ip of [
      undefined,
      '',
      '192.168.1.5',
      '::',
      '::ffff:10.0.0.1',
      '127.0.0.1.evil.com',
    ]) {
      expect(isLoopbackAddress(ip), ip).toBe(false);
    }
  });

  it('reads the name in a Host header with or without its port', () => {
    for (const host of [
      'localhost',
      'LOCALHOST:5173',
      'eku.localhost:3000',
      '127.0.0.1:3000',
      '127.1.2.3',
      '[::1]:3000',
      '[::1]',
    ]) {
      expect(isLoopbackHostHeader(host), host).toBe(true);
    }
    for (const host of [
      undefined,
      '',
      'evil.example.com:3000',
      'localhost.example.com',
      'notlocalhost',
      '127.0.0.1.example.com',
      '192.168.1.5:3000',
      '[::]:3000',
    ]) {
      expect(isLoopbackHostHeader(host), host).toBe(false);
    }
  });
});
