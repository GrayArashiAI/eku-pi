import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Hono } from 'hono';
import type { AppConfig } from '../config/env.js';
import { WEB_APP_HEADERS } from './http.js';

interface StaticAppDeps {
  config: AppConfig;
}

/** The web console; unknown paths get its page, unknown API paths a 404. */
export function registerStaticApp(app: Hono, deps: StaticAppDeps): void {
  app.all('/api/*', (c) =>
    // Not what a route says when the object is gone.
    c.json({ error: `没有这个接口：${c.req.method} ${c.req.path}` }, 404),
  );
  app.get('*', async (c) => {
    const distDir = deps.config.webDistDir;
    if (!fs.existsSync(distDir)) {
      return c.text(
        'Eku π API is running. Build apps/web to serve the WebUI.',
        200,
        WEB_APP_HEADERS,
      );
    }
    const reqRel = c.req.path === '/' ? 'index.html' : c.req.path.replace(/^\/+/, '');
    const resolved = path.resolve(distDir, reqRel);
    const safeFile =
      resolved.startsWith(distDir + path.sep) &&
      fs.existsSync(resolved) &&
      fs.statSync(resolved).isFile()
        ? resolved
        : path.join(distDir, 'index.html');
    if (!fs.existsSync(safeFile)) {
      return c.text('WebUI bundle not found', 404, WEB_APP_HEADERS);
    }
    const ext = path.extname(safeFile).toLowerCase();
    const contentTypes: Record<string, string> = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.ico': 'image/x-icon',
      '.json': 'application/json',
      '.woff2': 'font/woff2',
      '.md': 'text/plain; charset=utf-8',
      '.txt': 'text/plain; charset=utf-8',
    };
    const buf = await fsp.readFile(safeFile);
    return new Response(buf, {
      status: 200,
      headers: {
        ...WEB_APP_HEADERS,
        'content-type': contentTypes[ext] ?? 'application/octet-stream',
      },
    });
  });
}
