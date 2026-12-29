import type { Hono } from 'hono';
import { z } from 'zod';
import type { AppSettingsService } from '../settings/app-settings.js';
import {
  UPLOAD_CHUNK_BYTES,
  type UploadPurpose,
  type UploadStore,
} from '../uploads/upload-store.js';
import { HttpError } from '../util/http-error.js';
import { readJson, readSizedBody } from './http.js';

const openUploadSchema = z.strictObject({
  purpose: z.enum(['sticker', 'sticker_pack', 'workspace_file']),
  name: z.string().max(1000),
  size: z.int().min(0),
  lastModified: z.number(),
});

/** Files the pages send in pieces, before a request names one by its id. */
export function registerUploadRoutes(
  app: Hono,
  deps: { uploads: UploadStore; settings: AppSettingsService },
): void {
  const maxBytes = (purpose: UploadPurpose): number => {
    const { maxStickerBytes, maxZipBytes, maxWorkspaceFileBytes } =
      deps.settings.get().importExport;
    return {
      sticker: maxStickerBytes,
      sticker_pack: maxZipBytes,
      workspace_file: maxWorkspaceFileBytes,
    }[purpose];
  };

  app.post('/api/uploads', async (c) => {
    const info = openUploadSchema.parse(await readJson(c));
    const max = maxBytes(info.purpose);
    if (info.size > max) throw new HttpError(413, `文件不能超过 ${max / 1_000_000} MB`);
    return c.json({ ...(await deps.uploads.open(info)), chunkBytes: UPLOAD_CHUNK_BYTES });
  });

  app.put('/api/uploads/:id/chunks/:index{[0-9]+}', async (c) => {
    const id = c.req.param('id');
    const index = Number(c.req.param('index'));
    const bytes = await readSizedBody(c, deps.uploads.chunkBytes(id, index));
    await deps.uploads.putChunk(id, index, bytes);
    return c.body(null, 204);
  });

  app.delete('/api/uploads/:id', async (c) => {
    await deps.uploads.discard(c.req.param('id'));
    return c.body(null, 204);
  });
}
