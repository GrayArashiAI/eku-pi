import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createAdaptorServer } from '@hono/node-server';
import type { Context, Hono } from 'hono';
import type { Logger } from 'pino';

/**
 * Where the server that keeps its data in `dataDir` listens for the `eku` command. The temporary
 * folder rather than the data itself, which can be a folder of another system that holds no sockets.
 */
export function localSocketPath(dataDir: string): string {
  const id = crypto.createHash('sha256').update(path.resolve(dataDir)).digest('hex').slice(0, 12);
  const name = `eku-pi-${id}`;
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\${name}`
    : path.join(os.tmpdir(), `${name}.sock`);
}

const LOCAL = Symbol('came through the local socket');

/** Only the socket's own listener below sets it, so no request from the network has it. */
export function cameThroughSocket(c: Context): boolean {
  const env = c.env as { [LOCAL]?: true } | undefined;
  return env?.[LOCAL] === true;
}

/**
 * Serves the app on a socket that only this user can open, without a login: whoever runs commands
 * as this user can read all the data anyway. Under the umask of index.ts nobody else can open it.
 * The server runs on without it when it cannot be made.
 */
export function listenOnLocalSocket(app: Hono, socketPath: string, logger: Logger): Server {
  const server = createAdaptorServer({
    fetch: (request, env) => app.fetch(request, { ...env, [LOCAL]: true }),
  }) as Server;
  const giveUp = (err: unknown) => {
    logger.warn({ err, socketPath }, 'The eku command cannot reach this server');
  };
  server.on('error', giveUp);
  try {
    // A server that was killed leaves its file behind. A pipe of Windows is no file.
    if (process.platform !== 'win32') fs.rmSync(socketPath, { force: true });
    server.listen(socketPath);
  } catch (err) {
    giveUp(err);
  }
  return server;
}
