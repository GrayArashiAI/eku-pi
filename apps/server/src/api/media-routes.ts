import { mediaListQuerySchema, updateMediaSchema } from '@eku-pi/shared';
import type { Env, Hono } from 'hono';
import { z } from 'zod';
import type { DescribeAgainResult } from '../media/describe/service.js';
import { ImageProcessError, imageLimits, PixelLimitError, viewImage } from '../media/image-ops.js';
import type { MediaLibrary } from '../media/library.js';
import type { LocatedFile, MediaFiles } from '../media/media-files.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import { HttpError } from '../util/http-error.js';
import { positiveIntParam, readJson, readQuery } from './http.js';

export interface MediaRouteDeps {
  files: MediaFiles;
  library: MediaLibrary;
  settings: AppSettingsService;
}

const SAFE_INLINE_MEDIA_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'video/mp4',
  'audio/wav',
  'audio/mpeg',
]);

const fileQuerySchema = z.strictObject({
  rendition: z.literal('frame_sheet').optional(),
});

const thumbQuerySchema = z.strictObject({
  size: positiveIntParam.pipe(z.number().min(32).max(512)),
});

const NO_FILE = '媒体文件不存在';

/**
 * A picture is named by the hash of its bytes, so a browser may keep it without asking again. A
 * rendition can be made anew under the same address and keeps the short default.
 */
const PICTURE_CACHE = { 'cache-control': 'private, max-age=604800, immutable' };

const DESCRIBE_AGAIN_REFUSALS: Readonly<Record<Exclude<DescribeAgainResult, 'queued'>, string>> = {
  described: '它已经有描述了',
  unavailable: '文件已清理，没法描述',
  no_entity: '没有启用中的接入收到过它',
  no_model: '收到它的接入没有可用的看图模型',
};

const REMOVE_REFUSALS = {
  sticker: '表情包在用这张图，先到「表情包」里删除那个表情',
  busy: '正在处理它，过一会儿再删除',
} as const;

function parseCursor(cursor: string): { lastSeenAt: number; contentId: string } {
  const at = cursor.indexOf(':');
  const lastSeenAt = Number(cursor.slice(0, at));
  if (!Number.isSafeInteger(lastSeenAt)) throw new HttpError(400, '翻页位置无效');
  return { lastSeenAt, contentId: cursor.slice(at + 1) };
}

/**
 * The bytes a Range header asks of a file of `size` bytes, inclusive: null when there is no
 * header or it names a unit other than bytes (HTTP has the whole file served then), and
 * 'unsatisfiable' unless it is one range that starts inside the file. Browsers play and seek a
 * video through these requests; Safari plays none that is served without them.
 */
function parseByteRange(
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

function fileResponse(
  buf: Buffer,
  contentType: string,
  status: 200 | 206 = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(buf, {
    status,
    headers: {
      'content-type': contentType,
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'",
      'cache-control': 'private, max-age=3600',
      ...headers,
    },
  });
}

/** The 媒体库 page: list, detail, manual descriptions, describing again, files and thumbnails. */
export function registerMediaRoutes<E extends Env>(app: Hono<E>, deps: MediaRouteDeps): void {
  const { files, library } = deps;

  /**
   * The located file's bytes, read while `pinned` (the item's content id) is pinned, so the cache
   * cannot delete the file or the renditions linked from it meanwhile; null when it is gone.
   */
  const readPinned = async (
    pinned: string,
    locate: () => LocatedFile | null,
  ): Promise<{ file: LocatedFile; buf: Buffer } | null> => {
    const release = files.pin(pinned);
    try {
      const file = locate();
      if (file === null) return null;
      const buf = await files.read(file);
      return buf === null ? null : { file, buf };
    } finally {
      release();
    }
  };

  app.get('/api/media', async (c) => {
    const q = mediaListQuerySchema.parse(readQuery(c));
    return c.json(
      await library.list({
        kind: q.kind ?? null,
        state: q.state ?? null,
        cached: q.cached === undefined ? null : q.cached === 'yes',
        text: q.q ?? null,
        after: q.cursor === undefined ? null : parseCursor(q.cursor),
        limit: q.limit,
      }),
    );
  });

  app.get('/api/media/:contentId', (c) => {
    const detail = library.detail(c.req.param('contentId'));
    if (detail === null) return c.json({ error: '媒体不存在' }, 404);
    return c.json(detail);
  });

  app.patch('/api/media/:contentId', async (c) => {
    const contentId = c.req.param('contentId');
    const body = updateMediaSchema.parse(await readJson(c));
    if (!library.setManualDescription(contentId, body.manualDescription)) {
      return c.json({ error: '媒体不存在' }, 404);
    }
    return c.json(library.detail(contentId));
  });

  app.delete('/api/media/:contentId', async (c) => {
    const result = await library.remove(c.req.param('contentId'));
    if (result === null) return c.json({ error: '媒体不存在' }, 404);
    if (result !== 'removed') return c.json({ error: REMOVE_REFUSALS[result] }, 409);
    return c.json({ ok: true });
  });

  app.post('/api/media/:contentId/describe', (c) => {
    const contentId = c.req.param('contentId');
    const result = library.describeAgain(contentId);
    if (result === null) return c.json({ error: '媒体不存在' }, 404);
    if (result !== 'queued') return c.json({ error: DESCRIBE_AGAIN_REFUSALS[result] }, 409);
    return c.json(library.detail(contentId));
  });

  // Without a rendition: the item's own file, or the video_cache of a video whose original was
  // dropped after transcoding. A Range request gets only the bytes it asks for.
  app.get('/api/media/:contentId/file', async (c) => {
    const contentId = c.req.param('contentId');
    const { rendition } = fileQuerySchema.parse(readQuery(c));
    const range = c.req.header('range');
    const release = files.pin(contentId);
    try {
      const file =
        rendition === undefined
          ? files.locate(contentId, 'original')
          : files.linked(contentId, rendition);
      if (file === null) return c.json({ error: NO_FILE }, 404);
      const size = file.byteSize;
      const mime = SAFE_INLINE_MEDIA_MIMES.has(file.mimeType)
        ? file.mimeType
        : 'application/octet-stream';
      const asked = parseByteRange(range, size);
      if (asked === 'unsatisfiable') {
        return new Response(null, {
          status: 416,
          headers: { 'content-range': `bytes */${size}`, 'accept-ranges': 'bytes' },
        });
      }
      if (asked === null) {
        const buf = await files.read(file);
        if (buf === null) return c.json({ error: NO_FILE }, 404);
        return fileResponse(buf, mime, 200, {
          'accept-ranges': 'bytes',
          ...(rendition === undefined && mime.startsWith('image/') ? PICTURE_CACHE : {}),
        });
      }
      const buf = await files.readRange(file, asked.start, asked.end - asked.start + 1);
      if (buf === null) return c.json({ error: NO_FILE }, 404);
      return fileResponse(buf, mime, 206, {
        'accept-ranges': 'bytes',
        'content-range': `bytes ${asked.start}-${asked.end}/${size}`,
      });
    } finally {
      release();
    }
  });

  // Made per request in memory from the first frame, so the list never loads an original.
  app.get('/api/media/:contentId/thumb', async (c) => {
    const contentId = c.req.param('contentId');
    const { size } = thumbQuerySchema.parse(readQuery(c));
    const item = files.item(contentId);
    if (item === undefined) return c.json({ error: '媒体不存在' }, 404);
    if (item.mediaKind !== 'image' && item.mediaKind !== 'gif') {
      throw new HttpError(400, '只有图片和动图有缩略图');
    }
    const read = await readPinned(contentId, () => files.locate(contentId, 'original'));
    if (read === null) return c.json({ error: NO_FILE }, 404);
    const media = deps.settings.get().media;
    let thumb: Buffer;
    try {
      thumb = await viewImage(
        read.buf,
        { longSide: size, jpegQuality: media.jpegQuality },
        imageLimits(media),
      );
    } catch (err) {
      if (err instanceof PixelLimitError || err instanceof ImageProcessError) {
        return c.json({ error: '图片打不开，无法生成缩略图' }, 422);
      }
      throw err;
    }
    return fileResponse(thumb, 'image/jpeg', 200, PICTURE_CACHE);
  });
}
