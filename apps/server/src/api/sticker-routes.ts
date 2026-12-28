import fsp from 'node:fs/promises';
import {
  createStickerPackSchema,
  type StickerUploadResponse,
  updateStickerPackSchema,
  updateStickerSchema,
} from '@eku-pi/shared';
import { asc, count, eq, inArray, max } from 'drizzle-orm';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { DatabaseHandle } from '../db/database.js';
import { newId } from '../db/ids.js';
import { mediaItems, messageMedia, messages, stickerPacks, stickers } from '../db/schema.js';
import { type MediaAnalyzer, storedOf, UPLOAD_REFUSAL_ERRORS } from '../media/analyzer.js';
import { writePreparedMedia } from '../media/commit.js';
import type { MediaLibrary } from '../media/library.js';
import type { LocatedFile, MediaFiles } from '../media/media-files.js';
import type { SendPreparer } from '../media/send-prep.js';
import { isAnimatedWebp, readFileHead, WEBP_ANIMATION_HEAD_BYTES } from '../media/store.js';
import type { MediaStore } from '../media/types.js';
import type { EntitySessionManager } from '../pi/session-manager.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { UploadStore } from '../uploads/upload-store.js';
import type { Clock } from '../util/clock.js';
import { HttpError, requireNoSurroundingSpace } from '../util/http-error.js';
import { readJson } from './http.js';
import {
  requirePictureNotInPack,
  requireStickerCodeFree,
  requireStickerPacks,
} from './sticker-rules.js';

/** The picture a new sticker uses, pinned until its row exists. */
type StickerPicture =
  | { ok: true; contentId: string; convertedFromWebp: boolean; release: () => void }
  | { ok: false; error: string };

const createStickerBodySchema = z
  .strictObject({
    shortCode: z.string().min(1).max(64),
    description: z.string().min(1).max(1000),
    contentId: z.string().min(1).optional(),
    uploadId: z.string().min(1).optional(),
  })
  .refine((b) => (b.contentId === undefined) !== (b.uploadId === undefined), {
    message: '需要提供 contentId 或 uploadId 中的一个',
  });

interface StickerRouteDeps {
  mediaLibrary: MediaLibrary;
  handle: DatabaseHandle;
  sessionManager: EntitySessionManager;
  settings: AppSettingsService;
  mediaStore: MediaStore;
  mediaFiles: MediaFiles;
  mediaAnalyzer: MediaAnalyzer;
  sendPrep: SendPreparer;
  uploads: UploadStore;
  clock: Clock;
}

/** The 表情包 page. */
export function registerStickerRoutes(app: Hono, deps: StickerRouteDeps): void {
  const { clock } = deps;

  /** Uploaded sticker bytes: stored (an animated WebP as its GIF), analysed and committed. */
  const storeUploadedPicture = async (bytes: Buffer): Promise<StickerPicture> => {
    const result = await deps.mediaAnalyzer.prepareUpload(bytes);
    if (!result.ok) return { ok: false, error: UPLOAD_REFUSAL_ERRORS[result.error] };
    const { prepared } = result;
    try {
      writePreparedMedia(deps.handle, prepared, clock.now());
      return {
        ok: true,
        contentId: prepared.stored.contentId,
        convertedFromWebp: prepared.webpSourceId !== null,
        // Taken before the write pin ends, so the file is held throughout.
        release: deps.mediaFiles.pin(prepared.stored.contentId),
      };
    } finally {
      prepared.release();
    }
  };

  /**
   * A stored picture chosen as a sticker, analysed again. An animated WebP is refused: one is
   * stored only when its conversion to a GIF failed.
   */
  const adoptStoredPicture = async (contentId: string): Promise<StickerPicture> => {
    // Pinned before the row is read, so the file cannot be evicted while it is analysed.
    const release = deps.mediaFiles.pin(contentId);
    let handedOver = false;
    try {
      const item = deps.mediaFiles.item(contentId);
      if (!item) return { ok: false, error: `媒体 ${contentId} 不存在` };
      if (item.mediaKind !== 'image' && item.mediaKind !== 'gif') {
        return { ok: false, error: '表情只能使用图片' };
      }
      const filePath = item.filePath;
      if (filePath === null) {
        return { ok: false, error: `媒体 ${contentId} 的文件还没有保存到本地，不能用作表情` };
      }
      const head =
        item.mimeType === 'image/webp'
          ? await readFileHead(deps.mediaStore.resolvePath(filePath), WEBP_ANIMATION_HEAD_BYTES)
          : null;
      if (head !== null && isAnimatedWebp(head)) {
        const why = item.analysisError;
        return {
          ok: false,
          error:
            UPLOAD_REFUSAL_ERRORS[
              why === 'decode_budget' || why === 'pixel_limit' ? why : 'webp_convert_failed'
            ],
        };
      }
      const prepared = await deps.mediaAnalyzer.prepare(storedOf({ ...item, filePath }));
      try {
        writePreparedMedia(deps.handle, prepared, clock.now());
      } finally {
        prepared.release();
      }
      handedOver = true;
      return { ok: true, contentId, convertedFromWebp: false, release };
    } finally {
      if (!handedOver) release();
    }
  };

  /** An animated GIF, which a send over the limit compresses; any other file goes as it is. */
  const compressedOnSend = (file: LocatedFile): boolean =>
    file.mimeType === 'image/gif' && deps.mediaFiles.item(file.contentId)?.mediaKind === 'gif';

  /**
   * What a send of the sticker's picture would upload: its own file or its send_variant. An
   * animated GIF over the limit with no variant has not been compressed, unless a compression
   * found nothing that fits (sendable false); the next send compresses it, so whether it fits is
   * not known yet (sendable null).
   */
  const stickerSendSize = (
    contentId: string,
  ): { sendBytes: number | null; sendable: boolean | null } => {
    const limit = deps.settings.get().media.inlineUploadMaxBytes;
    const own = deps.mediaFiles.locate(contentId, 'original');
    if (own === null) return { sendBytes: null, sendable: false };
    if (own.byteSize <= limit) return { sendBytes: own.byteSize, sendable: true };
    const variant = deps.mediaFiles.linked(contentId, 'send_variant');
    if (variant !== null) return { sendBytes: variant.byteSize, sendable: true };
    const unknown = compressedOnSend(own) && !deps.sendPrep.compressionFailed(contentId);
    return { sendBytes: null, sendable: unknown ? null : false };
  };

  /** A new sticker with the picture that `take` gives, which stays pinned until its row exists. */
  const addSticker = async (
    packId: string,
    fields: { shortCode: string; description: string },
    take: () => Promise<StickerPicture>,
  ): Promise<StickerUploadResponse> => {
    requireStickerCodeFree(deps.handle, packId, fields.shortCode);
    const picture = await take();
    if (!picture.ok) throw new HttpError(400, picture.error);
    let id: string;
    try {
      const { contentId } = picture;
      // Built now, so the new sticker is described and shown from its frames at once.
      await deps.mediaFiles.animationRenditions(contentId, { create: true });
      requirePictureNotInPack(deps.handle, packId, contentId);
      const now = clock.now();
      id = newId('stk');
      deps.handle.db
        .insert(stickers)
        .values({
          id,
          packId,
          contentId,
          shortCode: fields.shortCode,
          description: fields.description,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    } finally {
      picture.release();
    }
    deps.sessionManager.invalidate({ kind: 'stickerPack', packId });

    // A sticker that cannot be sent is kept: it still recognises the same picture in chats.
    const prepared = await deps.sendPrep.prepare(picture.contentId);
    let send: StickerUploadResponse['send'];
    if (prepared.ok) {
      prepared.release();
      send = { ok: true, bytes: prepared.file.byteSize, compressed: prepared.file.compressed };
    } else if (prepared.reason === 'unavailable') {
      throw new Error(`Sticker ${id} lost its file ${picture.contentId} during the upload`);
    } else if (prepared.reason === 'webp_unconvertible') {
      // Both paths above store an animated WebP as its GIF or refuse it.
      throw new Error(`Sticker ${id} uses the animated WebP ${picture.contentId}`);
    } else {
      // The cache never removes a sticker's picture.
      const own = deps.mediaFiles.locate(picture.contentId, 'original');
      if (own === null) {
        throw new Error(`Sticker ${id} lost its file ${picture.contentId} during the upload`);
      }
      send = {
        ok: false,
        reason: prepared.reason,
        bytes: own.byteSize,
        animated: compressedOnSend(own),
      };
    }
    return {
      id,
      contentId: picture.contentId,
      convertedFromWebp: picture.convertedFromWebp,
      send,
    };
  };

  app.get('/api/sticker-packs', (c) => {
    const packs = deps.handle.db
      .select()
      .from(stickerPacks)
      .orderBy(asc(stickerPacks.createdAt), asc(stickerPacks.id))
      .all();
    const allStickers = deps.handle.db
      .select()
      .from(stickers)
      .orderBy(asc(stickers.shortCode))
      .all();
    const contentIds = [...new Set(allStickers.map((s) => s.contentId))];
    const stickerMedia =
      contentIds.length === 0
        ? []
        : deps.handle.db
            .select({
              contentId: mediaItems.contentId,
              byteSize: mediaItems.byteSize,
              mimeType: mediaItems.mimeType,
            })
            .from(mediaItems)
            .where(inArray(mediaItems.contentId, contentIds))
            .all();
    const mediaById = new Map(stickerMedia.map((m) => [m.contentId, m]));
    // Only what she sent has this kind; a member's repost is a picture that matches a sticker.
    const sends = deps.handle.db
      .select({
        contentId: messageMedia.contentId,
        n: count(),
        lastAt: max(messages.createdAt),
      })
      .from(messageMedia)
      .innerJoin(messages, eq(messages.id, messageMedia.messageId))
      .where(eq(messageMedia.kind, 'sticker'))
      .groupBy(messageMedia.contentId)
      .all();
    const sendsById = new Map(sends.map((s) => [s.contentId, s]));
    return c.json({
      stickerPacks: packs.map((pk) => ({
        ...pk,
        stickers: allStickers
          .filter((s) => s.packId === pk.id)
          .map((s) => {
            const media = mediaById.get(s.contentId);
            const sent = sendsById.get(s.contentId);
            return {
              ...s,
              byteSize: media?.byteSize ?? 0,
              mimeType: media?.mimeType ?? null,
              ...stickerSendSize(s.contentId),
              sentCount: sent?.n ?? 0,
              lastSentAt: sent?.lastAt ?? null,
            };
          }),
      })),
    });
  });

  app.post('/api/sticker-packs', async (c) => {
    const body = createStickerPackSchema.parse(await readJson(c));
    requireNoSurroundingSpace(body.name, '表情包名称');
    requireNoSurroundingSpace(body.description, '表情包备注');
    const now = clock.now();
    const id = newId('spk');
    deps.handle.db
      .insert(stickerPacks)
      .values({
        id,
        name: body.name,
        description: body.description,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return c.json({ id }, 201);
  });

  app.patch('/api/sticker-packs/:id', async (c) => {
    const packId = c.req.param('id');
    const existing = deps.handle.db
      .select({ id: stickerPacks.id })
      .from(stickerPacks)
      .where(eq(stickerPacks.id, packId))
      .get();
    if (!existing) return c.json({ error: '表情包不存在' }, 404);
    const body = updateStickerPackSchema.parse(await readJson(c));
    const patch: Partial<typeof stickerPacks.$inferInsert> = { updatedAt: clock.now() };
    if (body.name !== undefined) {
      requireNoSurroundingSpace(body.name, '表情包名称');
      patch.name = body.name;
    }
    if (body.description !== undefined) {
      requireNoSurroundingSpace(body.description, '表情包备注');
      patch.description = body.description;
    }
    deps.handle.db.update(stickerPacks).set(patch).where(eq(stickerPacks.id, packId)).run();
    return c.json({ ok: true });
  });

  app.delete('/api/sticker-packs/:id', (c) => {
    const packId = c.req.param('id');
    const existing = deps.handle.db
      .select({ id: stickerPacks.id })
      .from(stickerPacks)
      .where(eq(stickerPacks.id, packId))
      .get();
    if (!existing) return c.json({ error: '表情包不存在' }, 404);
    const stickerIds = deps.handle.db
      .select({ id: stickers.id })
      .from(stickers)
      .where(eq(stickers.packId, packId))
      .all()
      .map((s) => s.id);
    // Its stickers go with it (on delete cascade).
    deps.mediaLibrary.removeStickers(stickerIds, () =>
      deps.handle.db.delete(stickerPacks).where(eq(stickerPacks.id, packId)).run(),
    );
    deps.sessionManager.invalidate({ kind: 'stickerPack', packId });
    return c.json({ ok: true });
  });

  app.post('/api/sticker-packs/:id/stickers', async (c) => {
    const packId = c.req.param('id');
    const pack = deps.handle.db
      .select({ id: stickerPacks.id })
      .from(stickerPacks)
      .where(eq(stickerPacks.id, packId))
      .get();
    if (!pack) return c.json({ error: '表情包不存在' }, 404);
    const { contentId, uploadId, ...fields } = createStickerBodySchema.parse(await readJson(c));
    requireNoSurroundingSpace(fields.shortCode, '表情编号');
    requireNoSurroundingSpace(fields.description, '表情说明');
    if (uploadId === undefined) {
      const added = await addSticker(packId, fields, () => adoptStoredPicture(contentId ?? ''));
      return c.json(added, 201);
    }
    const key = JSON.stringify([packId, fields.shortCode, fields.description]);
    const added = await deps.uploads.use(uploadId, 'sticker', key, (file) =>
      addSticker(packId, fields, async () => storeUploadedPicture(await fsp.readFile(file))),
    );
    return added === null ? c.json({ pending: true }, 202) : c.json(added, 201);
  });

  app.patch('/api/stickers/:id', async (c) => {
    const id = c.req.param('id');
    const existing = deps.handle.db
      .select({
        packId: stickers.packId,
        contentId: stickers.contentId,
        shortCode: stickers.shortCode,
      })
      .from(stickers)
      .where(eq(stickers.id, id))
      .get();
    if (!existing) return c.json({ error: '表情不存在' }, 404);
    const body = updateStickerSchema.parse(await readJson(c));
    const patch: Partial<typeof stickers.$inferInsert> = { updatedAt: clock.now() };
    const packId = body.packId ?? existing.packId;
    const moved = packId !== existing.packId;
    if (moved) {
      requireStickerPacks(deps.handle, [packId]);
      requirePictureNotInPack(deps.handle, packId, existing.contentId);
      patch.packId = packId;
    }
    if (body.shortCode !== undefined) {
      requireNoSurroundingSpace(body.shortCode, '表情编号');
      patch.shortCode = body.shortCode;
    }
    if (moved || body.shortCode !== undefined) {
      requireStickerCodeFree(deps.handle, packId, body.shortCode ?? existing.shortCode, id);
    }
    if (body.description !== undefined) {
      requireNoSurroundingSpace(body.description, '表情说明');
      patch.description = body.description;
    }
    deps.handle.db.update(stickers).set(patch).where(eq(stickers.id, id)).run();
    deps.sessionManager.invalidate({ kind: 'stickerPack', packId: existing.packId });
    if (moved) deps.sessionManager.invalidate({ kind: 'stickerPack', packId });
    return c.json({ ok: true });
  });

  app.delete('/api/stickers/:id', (c) => {
    const id = c.req.param('id');
    const sticker = deps.handle.db
      .select({ packId: stickers.packId })
      .from(stickers)
      .where(eq(stickers.id, id))
      .get();
    if (!sticker) return c.json({ error: '表情不存在' }, 404);
    deps.mediaLibrary.removeStickers([id], () =>
      deps.handle.db.delete(stickers).where(eq(stickers.id, id)).run(),
    );
    deps.sessionManager.invalidate({ kind: 'stickerPack', packId: sticker.packId });
    return c.json({ ok: true });
  });
}
