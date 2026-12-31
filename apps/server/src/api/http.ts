import type { Context, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { HttpError } from '../util/http-error.js';

export async function readJson(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw new HttpError(400, '请求体必须是 JSON');
  }
}

/** Digits only: no sign, no spaces, no leading zero. */
const CONTENT_LENGTH = /^(0|[1-9][0-9]{0,15})$/;

/**
 * The raw body, refused by its declared length before any of it is read: Content-Length is
 * required and at most `maxBytes`, and the body must have exactly that many bytes.
 */
export async function readSizedBody(c: Context, maxBytes: number): Promise<Buffer> {
  const header = c.req.header('content-length');
  if (header === undefined) throw new HttpError(411, '请求缺少 Content-Length');
  if (!CONTENT_LENGTH.test(header)) throw new HttpError(400, 'Content-Length 无效');
  const declared = Number(header);
  if (declared > maxBytes) throw new HttpError(413, `文件超过 ${maxBytes} 字节`);
  const chunks: Uint8Array[] = [];
  let received = 0;
  const body = c.req.raw.body;
  if (body !== null) {
    for await (const chunk of body) {
      received += chunk.byteLength;
      // Leaving the loop cancels the rest of the body.
      if (received > declared) break;
      chunks.push(chunk);
    }
  }
  if (received !== declared) throw new HttpError(400, '收到的字节数和 Content-Length 不一致');
  return Buffer.concat(chunks, received);
}

/**
 * Refuses state-changing requests that another website's page makes. SameSite=Lax alone lets a
 * page on another port or a sibling subdomain send the session cookie, and dev_bypass has no
 * cookie to keep back. Browsers send Sec-Fetch-Site only over HTTPS or to localhost, so a plain
 * http:// address is judged by Origin. A client that sends neither is not a browser.
 */
export function sameOriginOnly(publicOrigin: string): MiddlewareHandler {
  const ownOrigin = new URL(publicOrigin).origin;
  const allowed = (c: Context): boolean => {
    const site = c.req.header('sec-fetch-site');
    if (site !== undefined) return site === 'same-origin' || site === 'none';
    const origin = c.req.header('origin');
    if (origin === undefined || origin === ownOrigin) return true;
    return URL.canParse(origin) && new URL(origin).host === c.req.header('host')?.toLowerCase();
  };
  return async (c, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && !allowed(c)) {
      return c.json(
        {
          error:
            '已拒绝来自其他网站的请求。如果这是控制台自己的页面，请检查 PUBLIC_ORIGIN 是不是浏览器里打开的地址',
        },
        403,
      );
    }
    await next();
  };
}

/**
 * Keeps JSON answers out of caches: they hold chats and prompts. Files and event streams are
 * not JSON and say themselves how they may be cached.
 */
export const noStoreJson: MiddlewareHandler = async (c, next) => {
  await next();
  const { headers } = c.res;
  if (
    headers.get('content-type')?.startsWith('application/json') &&
    !headers.has('cache-control')
  ) {
    c.header('Cache-Control', 'no-store');
  }
};

/** The content-disposition of a download named `name`. */
export function attachment(fallback: string, name: string): string {
  return `attachment; ${fileName(fallback, name)}`;
}

/** Of a file that is shown: `name` is what it is called when it is saved from there. */
export function inline(fallback: string, name: string): string {
  return `inline; ${fileName(fallback, name)}`;
}

/**
 * `fallback` is for clients that read only the ASCII name. encodeURIComponent leaves ' ( ) * as
 * they are, which the RFC 5987 value form does not allow.
 */
function fileName(fallback: string, name: string): string {
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/**
 * The bytes a Range header asks of a file of `size` bytes, inclusive: null when there is no
 * header or it names a unit other than bytes (HTTP has the whole file served then), and
 * 'unsatisfiable' unless it is one range that starts inside the file. Browsers play and seek a
 * video through these requests; Safari plays none that is served without them.
 */
export function parseByteRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | null | 'unsatisfiable' {
  if (header === undefined || !header.startsWith('bytes=')) return null;
  const match = /^bytes=([0-9]*)-([0-9]*)$/.exec(header);
  if (match === null || size === 0) return 'unsatisfiable';
  const [, first = '', last = ''] = match;
  if (first === '') {
    // A suffix: the last n bytes.
    const n = Number(last);
    return last === '' || n === 0
      ? 'unsatisfiable'
      : { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(first);
  const end = last === '' ? size - 1 : Number(last);
  if (start >= size || end < start) return 'unsatisfiable';
  return { start, end: Math.min(end, size - 1) };
}

/**
 * Sent with the web app's files. React and the components set inline styles; pictures chosen for
 * an upload are shown from blob: URLs and the page's icon is a data: URL. There is no HSTS: it
 * would also bind the owner's other services on the same host name to HTTPS.
 */
export const WEB_APP_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    // The build inlines font files under 4 KB as data: URLs.
    "font-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; '),
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

/**
 * The query string with one value per key. `c.req.query()` keeps only the first value of a
 * repeated key, which would let the schema accept a query it never saw whole, so a repeat is
 * refused instead.
 */
export function readQuery(c: Context): Record<string, string> {
  const query: Record<string, string> = {};
  for (const [key, values] of Object.entries(c.req.queries())) {
    const [value, ...rest] = values ?? [];
    if (value === undefined) continue;
    if (rest.length > 0) throw new HttpError(400, `查询参数 ${key} 重复`);
    query[key] = value;
  }
  return query;
}

/**
 * A positive integer query parameter. Query strings are digits only: no sign, no spaces, no
 * leading zero, which z.coerce would accept as ' 5', '5.0' or '1e3'.
 */
export const positiveIntParam = z
  .string()
  .regex(/^[1-9][0-9]{0,15}$/, '必须是正整数')
  .transform(Number);
