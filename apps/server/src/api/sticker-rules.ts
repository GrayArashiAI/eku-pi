import { and, eq, inArray, ne } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import { personaStickerPacks, stickerPacks, stickers } from '../db/schema.js';
import { HttpError } from '../util/http-error.js';

export function requireStickerPacks(handle: DatabaseHandle, packIds: readonly string[]): void {
  if (new Set(packIds).size !== packIds.length) {
    throw new HttpError(400, '表情包不能重复选择');
  }
  for (const packId of packIds) {
    const pack = handle.db
      .select({ id: stickerPacks.id })
      .from(stickerPacks)
      .where(eq(stickerPacks.id, packId))
      .get();
    if (!pack) throw new HttpError(400, `表情包 ${packId} 不存在`);
  }
  const shared = sharedStickerCodes(handle, packIds);
  if (shared.length > 0) {
    throw new HttpError(
      409,
      `所选表情包里有相同的表情编号：${shared.join('、')}。角色按编号发送表情，请先把编号改成不同的`,
    );
  }
}

/**
 * A persona's prompt lists the stickers of all its packs, and send_message finds a sticker by
 * its code alone, so a code may appear in only one of those packs.
 */
function sharedStickerCodes(handle: DatabaseHandle, packIds: readonly string[]): string[] {
  if (packIds.length < 2) return [];
  const rows = handle.db
    .select({ shortCode: stickers.shortCode })
    .from(stickers)
    .where(inArray(stickers.packId, [...packIds]))
    .all();
  // Codes are unique within a pack, so a repeat comes from another pack.
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const { shortCode } of rows) (seen.has(shortCode) ? shared : seen).add(shortCode);
  return [...shared];
}

/** `stickerId`: the sticker being renamed or moved, whose own code is no clash. */
export function requireStickerCodeFree(
  handle: DatabaseHandle,
  packId: string,
  shortCode: string,
  stickerId?: string,
): void {
  const same = handle.db
    .select({ id: stickers.id })
    .from(stickers)
    .where(and(eq(stickers.packId, packId), eq(stickers.shortCode, shortCode)))
    .get();
  if (same && same.id !== stickerId) {
    throw new HttpError(409, `这个表情包里已经有编号 ${shortCode} 了，请换一个编号`);
  }
  const personaIds = handle.db
    .select({ personaId: personaStickerPacks.personaId })
    .from(personaStickerPacks)
    .where(eq(personaStickerPacks.packId, packId))
    .all()
    .map((r) => r.personaId);
  if (personaIds.length === 0) return;
  const otherPackIds = handle.db
    .select({ packId: personaStickerPacks.packId })
    .from(personaStickerPacks)
    .where(
      and(
        inArray(personaStickerPacks.personaId, personaIds),
        ne(personaStickerPacks.packId, packId),
      ),
    )
    .all()
    .map((r) => r.packId);
  if (otherPackIds.length === 0) return;
  const clash = handle.db
    .select({ id: stickers.id })
    .from(stickers)
    .where(
      and(
        inArray(stickers.packId, otherPackIds),
        eq(stickers.shortCode, shortCode),
        stickerId === undefined ? undefined : ne(stickers.id, stickerId),
      ),
    )
    .get();
  if (clash) {
    throw new HttpError(
      409,
      `编号 ${shortCode} 已在同一个角色使用的另一个表情包里，角色按编号发送表情，请换一个编号`,
    );
  }
}

export function requirePictureNotInPack(
  handle: DatabaseHandle,
  packId: string,
  contentId: string,
): void {
  const same = handle.db
    .select({ shortCode: stickers.shortCode })
    .from(stickers)
    .where(and(eq(stickers.packId, packId), eq(stickers.contentId, contentId)))
    .get();
  if (same) {
    throw new HttpError(409, `这张图已经在这个表情包里了，编号是 ${same.shortCode}`);
  }
}
