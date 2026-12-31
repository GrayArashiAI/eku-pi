import crypto from 'node:crypto';
import {
  SANDBOX_BROWSER_HEADER,
  SANDBOX_MEMORY_HEADER,
  SANDBOX_VERSION_HEADER,
  type SandboxErrorResponse,
  sandboxAccessRequestSchema,
  sandboxBashRequestSchema,
  sandboxHealthResponseSchema,
  sandboxListRequestSchema,
  sandboxMkdirRequestSchema,
  sandboxPageReplyRequestSchema,
  sandboxPageRequestSchema,
  sandboxReadRequestSchema,
  sandboxRemoveRequestSchema,
  sandboxWriteRequestSchema,
} from '@eku-pi/shared';
import { type Context, Hono } from 'hono';
import { ZodError, type z } from 'zod';
import { BrowserError, type PageBrowser } from './browser.js';
import { EntityLock } from './entity-lock.js';
import {
  ensureEntityWorkspace,
  resolveJailedDirectory,
  SandboxRequestError,
  SandboxSecurityError,
  sandboxAccess,
  sandboxList,
  sandboxMkdir,
  sandboxReadFile,
  sandboxRemove,
  sandboxWriteFile,
  type WorkspaceUsage,
} from './fs-ops.js';
import { type BashRunner, SandboxUnavailableError } from './runner.js';
import { VERSION } from './version.js';

// Re-exported so the package entry (dist/server.js, and the vitest alias to this file) gives
// index.ts, tests and the server everything they need.
export {
  BrowserError,
  ChromeBrowser,
  type ChromeBrowserOptions,
  type PageBrowser,
} from './browser.js';
export { EntityLock } from './entity-lock.js';
export { type WorkspaceLimits, type WorkspaceMeasure, WorkspaceUsage } from './fs-ops.js';
export {
  buildConfinement,
  type IsolationStatus,
  type ProbeConfig,
  probeIsolation,
  type RunLimits,
} from './isolation.js';
export {
  type BashRunner,
  type BashRunRequest,
  clearRunTmpRoot,
  createUnavailableRunner,
  LandlockRunner,
  type LandlockRunnerOptions,
  SandboxUnavailableError,
} from './runner.js';

export interface SandboxAppOptions {
  workspacesRoot: string;
  authToken: string;
  runner: BashRunner;
  maxReadBytes: number;
  /** Write and mkdir that would add data are refused over quota when set; index.ts always sets it. */
  workspaceUsage?: WorkspaceUsage;
  /** Absent where no page can be opened. */
  browser?: PageBrowser;
  /** Null without a limit. */
  memoryLimitBytes?: number | null;
}

class BadRequestError extends Error {}

function timingSafeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function errnoCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return undefined;
}

async function parseBody<T extends z.ZodType>(c: Context, schema: T): Promise<z.output<T>> {
  let json: unknown;
  try {
    json = await c.req.json();
  } catch {
    throw new BadRequestError('request body is not valid JSON');
  }
  return schema.parse(json);
}

export function createSandboxApp(opts: SandboxAppOptions): Hono {
  const app = new Hono();
  const lock = new EntityLock();
  const root = opts.workspacesRoot;

  app.get('/health', (c) =>
    c.json(sandboxHealthResponseSchema.parse({ ok: true, isolation: opts.runner.isolation }), 200, {
      [SANDBOX_VERSION_HEADER]: VERSION,
      ...(opts.browser && { [SANDBOX_BROWSER_HEADER]: 'ready' }),
      ...(opts.memoryLimitBytes && { [SANDBOX_MEMORY_HEADER]: String(opts.memoryLimitBytes) }),
    }),
  );

  app.use('/rpc/*', async (c, next) => {
    const header = c.req.header('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token || !timingSafeTokenEquals(token, opts.authToken)) {
      return c.json({ error: 'Unauthorized' } satisfies SandboxErrorResponse, 401);
    }
    await next();
  });

  app.onError((err, c) => {
    const body = (error: string): SandboxErrorResponse => ({ error });
    if (err instanceof SandboxUnavailableError) {
      const unavailable: SandboxErrorResponse = { error: err.message };
      if (err.reason !== null) unavailable.reason = err.reason;
      return c.json(unavailable, 503);
    }
    if (err instanceof BrowserError) return c.json(body(err.message), 502);
    if (err instanceof SandboxSecurityError) return c.json(body(err.message), 403);
    if (err instanceof SandboxRequestError) return c.json(body(err.message), err.statusCode);
    if (err instanceof ZodError) {
      const issues = err.issues.map((i) => `${i.path.join('.') || '(body)'}: ${i.message}`);
      return c.json(body(`invalid request: ${issues.join('; ')}`), 400);
    }
    if (err instanceof BadRequestError) return c.json(body(err.message), 400);
    switch (errnoCode(err)) {
      case 'ENOENT':
      case 'ENOTDIR':
        return c.json(body('file or directory not found'), 404);
      case 'ELOOP':
      case 'EACCES':
      case 'EPERM':
        return c.json(body('permission denied'), 403);
      case 'EISDIR':
        return c.json(body('is a directory'), 400);
      case 'EEXIST':
        return c.json(body('a file is in the way'), 400);
    }
    return c.json(body(err instanceof Error ? err.message : 'internal sandbox error'), 500);
  });

  app.post('/rpc/read', async (c) => {
    const req = await parseBody(c, sandboxReadRequestSchema);
    const result = await lock.run(req.entityId, () =>
      sandboxReadFile(root, req.entityId, req.path, req.encoding, opts.maxReadBytes),
    );
    return c.json(result);
  });

  app.post('/rpc/write', async (c) => {
    const req = await parseBody(c, sandboxWriteRequestSchema);
    const result = await lock.run(req.entityId, () =>
      sandboxWriteFile(root, req.entityId, req.path, req.data, req.encoding, opts.workspaceUsage),
    );
    return c.json(result);
  });

  app.post('/rpc/access', async (c) => {
    const req = await parseBody(c, sandboxAccessRequestSchema);
    const result = await lock.run(req.entityId, () =>
      sandboxAccess(root, req.entityId, req.path, req.mode),
    );
    return c.json(result);
  });

  app.post('/rpc/list', async (c) => {
    const req = await parseBody(c, sandboxListRequestSchema);
    const result = await lock.run(req.entityId, () => sandboxList(root, req.entityId, req.path));
    return c.json(result);
  });

  app.post('/rpc/mkdir', async (c) => {
    const req = await parseBody(c, sandboxMkdirRequestSchema);
    const result = await lock.run(req.entityId, () =>
      sandboxMkdir(root, req.entityId, req.path, opts.workspaceUsage),
    );
    return c.json(result);
  });

  app.post('/rpc/remove', async (c) => {
    const req = await parseBody(c, sandboxRemoveRequestSchema);
    const result = await lock.run(req.entityId, () =>
      sandboxRemove(root, req.entityId, req.path, opts.workspaceUsage),
    );
    return c.json(result);
  });

  app.post('/rpc/bash', async (c) => {
    const req = await parseBody(c, sandboxBashRequestSchema);
    if (!opts.runner.isolation.available) {
      throw new SandboxUnavailableError(opts.runner.isolation.reason);
    }
    const signal = c.req.raw.signal;
    const result = await lock.run(req.entityId, () => {
      const workspaceReal = ensureEntityWorkspace(root, req.entityId);
      const cwdReal =
        req.cwd === undefined ? workspaceReal : resolveJailedDirectory(root, req.entityId, req.cwd);
      return opts.runner.run(
        {
          entityId: req.entityId,
          workspaceReal,
          cwdReal,
          command: req.command,
          timeoutMs: req.timeoutMs,
          maxOutputBytes: req.maxOutputBytes,
        },
        signal,
      );
    });
    return c.json(result);
  });

  const browser = (): PageBrowser => {
    if (!opts.browser) throw new BrowserError('the sandbox has no browser');
    return opts.browser;
  };

  app.post('/rpc/page', async (c) => {
    const req = await parseBody(c, sandboxPageRequestSchema);
    return c.json(await browser().page(req, c.req.raw.signal));
  });

  app.post('/rpc/page-reply', async (c) => {
    const req = await parseBody(c, sandboxPageReplyRequestSchema);
    return c.json(await browser().reply(req, c.req.raw.signal));
  });

  return app;
}
