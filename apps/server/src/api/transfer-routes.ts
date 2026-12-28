import { DEFAULT_PERSONA_CAPABILITIES } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import type { Context, Env, Hono } from 'hono';
import type { Logger } from 'pino';
import type { DatabaseHandle } from '../db/database.js';
import { insertPersona, personaConfigColumns } from '../db/new-persona.js';
import { personas } from '../db/schema.js';
import type { MediaAnalyzer } from '../media/analyzer.js';
import type { MediaFiles } from '../media/media-files.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import { exportPersona, jsonFileText, parsePersonaFile } from '../transfer/persona.js';
import { exportStickerPack, importStickerPack } from '../transfer/sticker-pack.js';
import type { Clock } from '../util/clock.js';
import { HttpError } from '../util/http-error.js';

export interface TransferRouteDeps {
  handle: DatabaseHandle;
  settings: AppSettingsService;
  mediaFiles: MediaFiles;
  mediaAnalyzer: Pick<MediaAnalyzer, 'prepareUpload' | 'uploadProbeError'>;
  logger: Logger;
  clock: Clock;
}

/** Digits only: no sign, no spaces, no leading zero. */
const CONTENT_LENGTH = /^(0|[1-9][0-9]{0,15})$/;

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

/**
 * The raw body, refused by its declared length before any of it is read: Content-Length is
 * required and at most `maxBytes`, and the body must have exactly that many bytes.
 */
async function readSizedBody(c: Context, maxBytes: number): Promise<Buffer> {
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

function parseJsonBody(bytes: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    throw new HttpError(400, '请求体必须是 JSON');
  }
}

/** The 导出/导入 buttons of the persona and sticker-pack pages. */
export function registerTransferRoutes<E extends Env>(app: Hono<E>, deps: TransferRouteDeps): void {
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
    const bytes = await readSizedBody(c, deps.settings.get().importExport.maxZipBytes);
    const imported = await importStickerPack(
      {
        handle: deps.handle,
        files: deps.mediaFiles,
        analyzer: deps.mediaAnalyzer,
        settings: deps.settings,
        logger: deps.logger,
        clock: deps.clock,
      },
      bytes,
    );
    return c.json(imported, 201);
  });
}
