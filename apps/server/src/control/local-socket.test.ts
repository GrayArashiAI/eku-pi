import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buffer as readAll } from 'node:stream/consumers';
import { serve } from '@hono/node-server';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { openRequest } from '../cli/eku-client.js';
import { harness } from '../test-harness/api-fixture.js';
import { listenOnLocalSocket, localSocketPath } from './local-socket.js';

const quiet = pino({ level: 'silent' });
const statusOf = async (socketPath: string, route: string) => {
  const response = await openRequest(socketPath, { method: 'GET', path: route });
  await readAll(response);
  return response.statusCode;
};

describe('the local socket', () => {
  it('asks for no login, while the network does', async () => {
    const h = await harness();
    const socketPath = localSocketPath(h.config.dataDir);
    const local = listenOnLocalSocket(h.app, socketPath, quiet);
    await vi.waitFor(() => expect(local.listening).toBe(true));
    expect(await statusOf(socketPath, '/api/settings')).toBe(200);

    const address = await new Promise<string>((resolve) => {
      const network = serve({ fetch: h.app.fetch, port: 0, hostname: '127.0.0.1' }, ({ port }) =>
        resolve(`http://127.0.0.1:${port}`),
      );
      local.once('close', () => network.close());
    });
    expect((await fetch(`${address}/api/settings`)).status).toBe(401);
    await new Promise((resolve) => local.close(resolve));
  });

  it.skipIf(process.platform === 'win32')(
    'is for this user alone and replaces a dead one',
    async () => {
      const h = await harness();
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-pi-socket-'));
      const socketPath = path.join(dir, 'x.sock');
      fs.writeFileSync(socketPath, '');
      const umask = process.umask(0o077);
      try {
        const server = listenOnLocalSocket(h.app, socketPath, quiet);
        await vi.waitFor(() => expect(server.listening).toBe(true));
        expect(fs.statSync(socketPath).mode & 0o077).toBe(0);
        expect(await statusOf(socketPath, '/api/settings')).toBe(200);
        await new Promise((resolve) => server.close(resolve));
        expect(fs.existsSync(socketPath)).toBe(false);
      } finally {
        process.umask(umask);
        fs.rmSync(dir, { recursive: true });
      }
    },
  );

  it('is done without where it cannot be made', async () => {
    const h = await harness();
    const warn = vi.fn();
    const logger = { warn } as unknown as typeof quiet;
    listenOnLocalSocket(h.app, path.join(h.config.dataDir, 'none', 'x.sock'), logger);
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
  });
});
