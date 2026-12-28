import { DEFAULT_PERSONA_CAPABILITIES } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { DatabaseHandle } from '../db/database.js';
import { insertPersona, personaConfigColumns } from '../db/new-persona.js';
import { personas } from '../db/schema.js';
import type { MediaAnalyzer } from '../media/analyzer.js';
import type { MediaFiles } from '../media/media-files.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import { exportPersona, jsonFileText, parsePersonaFile } from '../transfer/persona.js';
import { exportStickerPack, importStickerPack } from '../transfer/sticker-pack.js';
import type { UploadStore } from '../uploads/upload-store.js';
import type { Clock } from '../util/clock.js';
import { HttpError } from '../util/http-error.js';
import { readJson, readSizedBody } from './http.js';

export interface TransferRouteDeps {
  handle: DatabaseHandle;
  settings: AppSettingsService;
  mediaFiles: MediaFiles;
  mediaAnalyzer: Pick<MediaAnalyzer, 'prepareUpload' | 'uploadProbeError'>;
  uploads: UploadStore;
  logger: Logger;
  clock: Clock;
}

const importStickerPackSchema = z.strictObject({ uploadId: z.string() });

/**
 * A download named `{name}{ext}`, with `fallback` for clients that read only the ASCII name.
 * encodeURIComponent leaves ' ( ) * as they are, which the RFC 5987 value form does not allow.
 */
function attachment(fallback: string, name: string, ext: string): string {
  const encoded = encodeURIComponent(`${name}${ext}`).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function parseJsonBody(bytes: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    throw new HttpError(400, '请求体必须是 JSON');
  }
}

/** The 导出/导入 buttons of the persona and sticker-pack pages. */
export function registerTransferRoutes(app: Hono, deps: TransferRouteDeps): void {
  app.get('/api/personas/:id/export', (c) => {
    const row = deps.handle.db
      .select()
      .from(personas)
      .where(eq(personas.id, c.req.param('id')))
      .get();
    if (!row) return c.json({ error: '角色不存在' }, 404);
    return new Response(jsonFileText(exportPersona(row)), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': attachment('persona.json', row.name, '.json'),
      },
    });
  });

  // Imported personas use no sticker pack: pack ids are local, and packs travel as their own zips.
  app.post('/api/personas/import', async (c) => {
    const bytes = await readSizedBody(c, deps.settings.get().importExport.maxJsonBytes);
    const persona = parsePersonaFile(parseJsonBody(bytes));
    const id = insertPersona(
      deps.handle,
      {
        name: persona.name,
        aliases: persona.aliases,
        systemPrompt: persona.systemPrompt,
        background: persona.background,
        judgmentRules: persona.judgmentRules,
        ...personaConfigColumns(persona),
        stickerPackIds: [],
      },
      deps.clock.now(),
    );
    // A file someone else wrote can give the character more than a new one gets.
    const { workspace, preSendInjectionCheck } = {
      ...DEFAULT_PERSONA_CAPABILITIES,
      ...persona.capabilities,
    };
    return c.json({ id, workspace, preSendInjectionCheck }, 201);
  });

  app.get('/api/sticker-packs/:id/export', async (c) => {
    const exported = await exportStickerPack(
      { handle: deps.handle, files: deps.mediaFiles, analyzer: deps.mediaAnalyzer },
      c.req.param('id'),
    );
    if (exported === null) return c.json({ error: '表情包不存在' }, 404);
    return new Response(exported.zip, {
      headers: {
        'content-type': 'application/zip',
        'content-disposition': attachment('sticker-pack.zip', exported.name, '.zip'),
      },
    });
  });

  app.post('/api/sticker-packs/import', async (c) => {
    const { uploadId } = importStickerPackSchema.parse(await readJson(c));
    const imported = await deps.uploads.use(uploadId, 'sticker_pack', 'import', (file) =>
      importStickerPack(
        {
          handle: deps.handle,
          files: deps.mediaFiles,
          analyzer: deps.mediaAnalyzer,
          settings: deps.settings,
          logger: deps.logger,
          clock: deps.clock,
        },
        file,
      ),
    );
    return imported === null ? c.json({ pending: true }, 202) : c.json(imported, 201);
  });
}
