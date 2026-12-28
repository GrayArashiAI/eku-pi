import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@eku-pi/shared': path.resolve(import.meta.dirname, 'packages/shared/src/index.ts'),
      '@eku-pi/sandbox': path.resolve(import.meta.dirname, 'apps/sandbox/src/server.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['packages/**/*.test.ts', 'apps/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', 'local/**'],
    // Every test runs offline: name lookups and non-loopback connections fail.
    setupFiles: ['apps/server/src/test-harness/no-network.ts'],
    testTimeout: 15_000,
    // The default time zone is the system's, so the tests name one.
    env: { TZ: 'Asia/Shanghai' },
  },
});
