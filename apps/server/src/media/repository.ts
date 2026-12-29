import type { DescribeStatus, MediaKind, RenditionRelation, VisualKind } from '@eku-pi/shared';
import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notExists,
  notInArray,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';
import type { DatabaseHandle } from '../db/database.js';
import {
  mediaItems,
  mediaLinks,
  mediaPendingUpdates,
  messageMedia,
  messages,
  qqFileInfoCache,
  stickers,
} from '../db/schema.js';
import type { MediaAnalysis, Rgb, StoredMedia } from './types.js';

export type MediaItemRow = typeof mediaItems.$inferSelect;

/** A file derived from another item, or the GIF an animated WebP was converted to. */
export type LinkRelation = RenditionRelation | 'gif_of_webp';

const RENDITION_RELATION_SET: Readonly<Record<RenditionRelation, true>> = {
  anim_video: true,
  frame_sheet: true,
  video_cache: true,
  send_variant: true,
};

/** The links whose target belongs to its source's family in the cache. */
export const RENDITION_RELATIONS = Object.keys(RENDITION_RELATION_SET) as RenditionRelation[];

/** One file of a cache family; `familyId` is the source item the family is named after. */
export interface FamilyFile {
  familyId: string;
  contentId: string;
  byteSize: number;
}

/** A source item the cache may evict, with its last_seen_at when the candidates were listed. */
export interface EvictionCandidate {
  contentId: string;
  lastSeenAt: number;
}

/** An item plus whether its content can be read: its own file, or a video_cache with a file. */
export type MediaItemWithFile = MediaItemRow & { hasFile: boolean };

/** The kinds the media library lists: received pictures, animations and videos. */
export const LIBRARY_KINDS = ['image', 'gif', 'video'] as const;
export type LibraryKind = (typeof LIBRARY_KINDS)[number];

/** Which description a library row shows: its source, or why it shows none. */
export type LibraryState = 'manual' | 'auto' | 'pending' | 'failed';

/**
 * A page of the media library. Every condition reads the item's own columns. Whether an item
 * shows a state also depends on matches against stickers and the owner's descriptions, made at
 * render time, so `state` only narrows the rows to those that can show it.
 */
export interface LibraryFilter {
  kind: LibraryKind | null;
  /**
   * manual: its own manual description, or a picture with a signature (a near copy can lend
   * one). auto: an auto description and no manual one. pending: neither, not described yet.
   * failed: neither, and describing failed or is not possible.
   */
  state: LibraryState | null;
  /** Whether its own file or a video_cache is present. */
  cached: boolean | null;
  /** Part of the manual or auto description or of the picture text. */
  text: string | null;
  /** Only rows after this one, in the order last_seen_at DESC, content_id DESC. */
  after: { lastSeenAt: number; contentId: string } | null;
  limit: number;
}

export interface LibraryAppearance {
  messageId: string;
  groupId: string;
  seq: number;
  direction: string;
  createdAt: number;
}

/** LIKE escape character; escaped text matches '%', '_' and itself literally. */
const LIKE_ESCAPE = '!';

function likeContaining(text: string): string {
  return `%${text.replace(/[!%_]/g, (c) => `${LIKE_ESCAPE}${c}`)}%`;
}

export const mediaKindSchema = z.enum([
  'image',
  'gif',
  'video',
  'audio',
  'file',
]) satisfies z.ZodType<MediaKind>;

export const describeStatusSchema = z.enum([
  'none',
  'ok',
  'failed',
  'unsupported',
]) satisfies z.ZodType<DescribeStatus>;

/**
 * describe_error of a video whose transcoded copy is too large to describe. That refusal comes
 * from describing, not from an analysis, so an analysis that later passes leaves it in place.
 */
export const DESCRIBE_TOO_LARGE_ERROR = 'too_large';

export const visualKindSchema = z.enum([
  'screenshot',
  'photo',
  'sticker',
  'meme',
  'other',
]) satisfies z.ZodType<VisualKind>;

const describeHeadsSchema = z.array(z.string().min(1));

const channel = z.number().int().min(0).max(255);
const avgRgbSchema = z.tuple([channel, channel, channel]);

/** avg_rgb_json as stored: [r, g, b] integers, or null when the item has no signature. */
export function parseAvgRgb(json: string | null): Rgb | null {
  if (json === null) return null;
  return avgRgbSchema.parse(JSON.parse(json));
}

/**
 * The describe state after an analysis that passed; null leaves it as it is. Only an
 * 'unsupported' that an analysis set is lifted: a copy too large to describe was refused by
 * describing itself. The state returned is what describing has recorded about the content.
 */
function liftedDescribeStatus(item: {
  describeStatus: string;
  describeError: string | null;
  describeFailedAt: number | null;
  autoDescription: string | null;
}): DescribeStatus | null {
  if (item.describeStatus !== 'unsupported' || item.describeError === DESCRIBE_TOO_LARGE_ERROR) {
    return null;
  }
  if (item.autoDescription !== null) return 'ok';
  return item.describeFailedAt !== null ? 'failed' : 'none';
}

/** media_items: describe state, manual descriptions, and the reads that rendering needs. */
export class MediaItemRepository {
  constructor(private readonly handle: DatabaseHandle) {}

  /**
   * Inserts the item as a source. An existing row becomes a source too (a rendition whose bytes
   * arrived in chat), gets last_seen_at, and gets its file back when the cache had removed it.
   * The caller holds the store's write pin on the content until this commits, so the restored
   * file_path always names a file that exists.
   */
  upsertMediaItem(
    item: StoredMedia & { width?: number | null; height?: number | null; now: number },
  ): { created: boolean } {
    const inserted = this.handle.db
      .insert(mediaItems)
      .values({
        contentId: item.contentId,
        hashType: item.hashType,
        mediaKind: item.mediaKind,
        mimeType: item.mimeType,
        filePath: item.relativePath,
        byteSize: item.byteSize,
        width: item.width ?? null,
        height: item.height ?? null,
        origin: 'source',
        lastSeenAt: item.now,
        createdAt: item.now,
      })
      .onConflictDoNothing({ target: mediaItems.contentId })
      .run();
    if (inserted.changes === 1) return { created: true };
    // SQLite evaluates every SET expression against the row before the update.
    const evicted = sql`${mediaItems.filePath} IS NULL`;
    this.handle.db
      .update(mediaItems)
      .set({
        origin: 'source',
        lastSeenAt: item.now,
        filePath: sql`CASE WHEN ${evicted} THEN ${item.relativePath} ELSE ${mediaItems.filePath} END`,
        byteSize: sql`CASE WHEN ${evicted} THEN ${item.byteSize} ELSE ${mediaItems.byteSize} END`,
        evictedAt: sql`CASE WHEN ${evicted} THEN NULL ELSE ${mediaItems.evictedAt} END`,
      })
      .where(eq(mediaItems.contentId, item.contentId))
      .run();
    return { created: false };
  }

  /**
   * Writes an analysis. Pictures get their kind from the frame count ('gif' iff two or more
   * frames), on the item and on the image/gif message_media rows of the content; her outbound
   * sticker rows keep their kind.
   *
   * Every arrival is analysed again. An analysis that refuses the content makes it
   * 'unsupported'; one that passes lifts an 'unsupported' an earlier analysis set (after a
   * timeout, say), back to what describing has recorded. An analysis deferred to a later start
   * (ffmpeg missing) changes nothing on an analysed item.
   */
  recordAnalysis(contentId: string, analysis: MediaAnalysis, now: number): void {
    this.handle.db.transaction((tx) => {
      const item = tx
        .select({
          mediaKind: mediaItems.mediaKind,
          analyzedAt: mediaItems.analyzedAt,
          describeStatus: mediaItems.describeStatus,
          describeError: mediaItems.describeError,
          describeFailedAt: mediaItems.describeFailedAt,
          autoDescription: mediaItems.autoDescription,
        })
        .from(mediaItems)
        .where(eq(mediaItems.contentId, contentId))
        .get();
      if (!item) throw new Error(`Cannot record the analysis of unknown media ${contentId}`);
      if (analysis.retryAtStartup && item.analyzedAt !== null) return;
      const describeStatus = analysis.unsupported
        ? 'unsupported'
        : analysis.retryAtStartup
          ? null
          : liftedDescribeStatus(item);
      const picture = item.mediaKind === 'image' || item.mediaKind === 'gif';
      const correctedKind =
        picture && analysis.frameCount !== null
          ? analysis.frameCount >= 2
            ? 'gif'
            : 'image'
          : null;
      tx.update(mediaItems)
        .set({
          // A failed probe knows no size, so the size QQ declared stays.
          ...(analysis.width !== null ? { width: analysis.width } : {}),
          ...(analysis.height !== null ? { height: analysis.height } : {}),
          ...(analysis.durationMs !== null ? { durationMs: analysis.durationMs } : {}),
          frameCount: analysis.frameCount,
          dhashHex: analysis.dhashHex,
          avgRgbJson: analysis.avgRgb === null ? null : JSON.stringify(analysis.avgRgb),
          greyStdev: analysis.greyStdev,
          videoCodec: analysis.videoCodec,
          analysisError: analysis.error,
          analyzedAt: analysis.retryAtStartup ? null : now,
          ...(describeStatus !== null ? { describeStatus } : {}),
          ...(correctedKind !== null ? { mediaKind: correctedKind } : {}),
        })
        .where(eq(mediaItems.contentId, contentId))
        .run();
      if (correctedKind !== null) {
        tx.update(messageMedia)
          .set({ kind: correctedKind, updatedAt: now })
          .where(
            and(
              eq(messageMedia.contentId, contentId),
              inArray(messageMedia.kind, ['image', 'gif']),
              sql`${messageMedia.kind} <> ${correctedKind}`,
            ),
          )
          .run();
      }
    });
  }

  get(contentId: string): MediaItemRow | undefined {
    return this.handle.db
      .select()
      .from(mediaItems)
      .where(eq(mediaItems.contentId, contentId))
      .get();
  }

  /** The items among these ids, keyed by content id; one query. */
  listWithFiles(contentIds: readonly string[]): Map<string, MediaItemWithFile> {
    if (contentIds.length === 0) return new Map();
    const cache = alias(mediaItems, 'video_cache_item');
    const rows = this.handle.db
      .select({ item: mediaItems, cacheFilePath: cache.filePath })
      .from(mediaItems)
      .leftJoin(
        mediaLinks,
        and(
          eq(mediaLinks.fromContentId, mediaItems.contentId),
          eq(mediaLinks.relation, 'video_cache'),
        ),
      )
      .leftJoin(cache, eq(cache.contentId, mediaLinks.toContentId))
      .where(inArray(mediaItems.contentId, [...contentIds]))
      .all();
    return new Map(
      rows.map((r) => [
        r.item.contentId,
        { ...r.item, hasFile: r.item.filePath !== null || r.cacheFilePath !== null },
      ]),
    );
  }

  /** null clears it. The text is stored as given; callers validate it. */
  setManualDescription(contentId: string, text: string | null): void {
    const result = this.handle.db
      .update(mediaItems)
      .set({ manualDescription: text })
      .where(eq(mediaItems.contentId, contentId))
      .run();
    if (result.changes !== 1) throw new Error(`Unknown media ${contentId}`);
  }

  /**
   * Inserts a file derived from another item as a rendition. An existing row keeps its origin (a
   * received picture that is also someone's rendition stays a source) and gets its file back when
   * the cache had removed it; the caller holds the write pin until this commits.
   */
  upsertRendition(item: StoredMedia, now: number): void {
    const inserted = this.handle.db
      .insert(mediaItems)
      .values({
        contentId: item.contentId,
        hashType: item.hashType,
        mediaKind: item.mediaKind,
        mimeType: item.mimeType,
        filePath: item.relativePath,
        byteSize: item.byteSize,
        origin: 'rendition',
        lastSeenAt: now,
        createdAt: now,
      })
      .onConflictDoNothing({ target: mediaItems.contentId })
      .run();
    if (inserted.changes === 1) return;
    this.handle.db
      .update(mediaItems)
      .set({ filePath: item.relativePath, byteSize: item.byteSize, evictedAt: null })
      .where(and(eq(mediaItems.contentId, item.contentId), isNull(mediaItems.filePath)))
      .run();
  }

  /** One link per (from, relation): a newer target replaces the older one. */
  upsertLink(
    from: string,
    relation: LinkRelation,
    to: string,
    now: number,
    params: Record<string, unknown> = {},
  ): void {
    const paramsJson = JSON.stringify(params);
    this.handle.db
      .insert(mediaLinks)
      .values({ fromContentId: from, relation, toContentId: to, paramsJson, createdAt: now })
      .onConflictDoUpdate({
        target: [mediaLinks.fromContentId, mediaLinks.relation],
        set: { toContentId: to, paramsJson, createdAt: now },
      })
      .run();
  }

  /** The link target's row and the link's params, whether or not the target has a file. */
  getLink(
    from: string,
    relation: LinkRelation,
  ): { item: MediaItemRow; paramsJson: string } | undefined {
    return this.handle.db
      .select({ item: mediaItems, paramsJson: mediaLinks.paramsJson })
      .from(mediaLinks)
      .innerJoin(mediaItems, eq(mediaItems.contentId, mediaLinks.toContentId))
      .where(and(eq(mediaLinks.fromContentId, from), eq(mediaLinks.relation, relation)))
      .get();
  }

  /** Contents these ones link to, of any relation. */
  linkTargets(froms: readonly string[]): string[] {
    if (froms.length === 0) return [];
    return this.handle.db
      .select({ to: mediaLinks.toContentId })
      .from(mediaLinks)
      .where(inArray(mediaLinks.fromContentId, [...froms]))
      .all()
      .map((r) => r.to);
  }

  /** Contents that link to this one: the sources of a rendition, the WebP of a GIF. */
  linkSources(to: string): string[] {
    return this.handle.db
      .select({ from: mediaLinks.fromContentId })
      .from(mediaLinks)
      .where(eq(mediaLinks.toContentId, to))
      .all()
      .map((r) => r.from);
  }

  /**
   * Whether a rendition's file may go now that no link of its source names it: it was never
   * received itself (origin 'rendition'), still has a file, and no link, message_media row or
   * sticker refers to its content.
   */
  isUnusedRendition(contentId: string): boolean {
    const item = this.get(contentId);
    if (item?.origin !== 'rendition' || item.filePath === null) return false;
    return !this.isReferenced(contentId);
  }

  /** Whether a link, a message_media row or a sticker refers to the content. */
  private isReferenced(contentId: string): boolean {
    const db = this.handle.db;
    const linked = db
      .select({ from: mediaLinks.fromContentId })
      .from(mediaLinks)
      .where(eq(mediaLinks.toContentId, contentId))
      .get();
    const attached = db
      .select({ messageId: messageMedia.messageId })
      .from(messageMedia)
      .where(eq(messageMedia.contentId, contentId))
      .get();
    const sticker = db
      .select({ id: stickers.id })
      .from(stickers)
      .where(eq(stickers.contentId, contentId))
      .get();
    return linked !== undefined || attached !== undefined || sticker !== undefined;
  }

  /**
   * Deletes an item with its descriptions, its logs and the renditions only it has, and returns
   * the files their rows named. Messages keep their attachments, which show as gone from then on.
   */
  deleteItem(contentId: string): Array<{ contentId: string; relativePath: string }> {
    const db = this.handle.db;
    return db.transaction(() => {
      const renditions = this.linkTargets([contentId]);
      const deleted: Array<{ contentId: string; relativePath: string }> = [];
      const remove = (id: string) => {
        const filePath = this.get(id)?.filePath;
        db.delete(mediaItems).where(eq(mediaItems.contentId, id)).run();
        db.delete(qqFileInfoCache).where(eq(qqFileInfoCache.contentId, id)).run();
        if (filePath) deleted.push({ contentId: id, relativePath: filePath });
      };
      db.delete(mediaLinks).where(eq(mediaLinks.fromContentId, contentId)).run();
      db.delete(mediaPendingUpdates).where(eq(mediaPendingUpdates.contentId, contentId)).run();
      // A copy of its description is the copy's own from now on, so that others can reuse it.
      db.update(mediaItems)
        .set({ describedFrom: null })
        .where(eq(mediaItems.describedFrom, contentId))
        .run();
      remove(contentId);
      for (const id of renditions) {
        if (this.get(id)?.origin === 'rendition' && !this.isReferenced(id)) remove(id);
      }
      return deleted;
    });
  }

  /** Received videos not analysed yet that still have a file, oldest first. */
  listUnanalyzedVideos(): string[] {
    return this.handle.db
      .select({ contentId: mediaItems.contentId })
      .from(mediaItems)
      .where(
        and(
          eq(mediaItems.mediaKind, 'video'),
          eq(mediaItems.origin, 'source'),
          isNull(mediaItems.analyzedAt),
          isNotNull(mediaItems.filePath),
        ),
      )
      .orderBy(asc(mediaItems.createdAt), asc(mediaItems.contentId))
      .all()
      .map((r) => r.contentId);
  }

  /** The row stays, with its descriptions; only the file is gone. */
  markEvicted(contentId: string, now: number): void {
    this.handle.db
      .update(mediaItems)
      .set({ filePath: null, evictedAt: now })
      .where(eq(mediaItems.contentId, contentId))
      .run();
  }

  touch(contentId: string, now: number): void {
    this.handle.db
      .update(mediaItems)
      .set({ lastSeenAt: now })
      .where(eq(mediaItems.contentId, contentId))
      .run();
  }

  /** Records that no send_variant fits the item. */
  markSendCompressFailed(contentId: string): void {
    const result = this.handle.db
      .update(mediaItems)
      .set({ sendCompressFailed: true })
      .where(eq(mediaItems.contentId, contentId))
      .run();
    if (result.changes !== 1) throw new Error(`Unknown media ${contentId}`);
  }

  /**
   * A failed attempt to make the item describable. An item that already has an auto
   * description keeps it and its status; any other becomes 'failed'.
   */
  markDescribeFailed(contentId: string, error: string, now: number): void {
    const result = this.handle.db
      .update(mediaItems)
      .set({
        describeStatus: sql`CASE WHEN ${mediaItems.autoDescription} IS NULL THEN 'failed' ELSE ${mediaItems.describeStatus} END`,
        describeError: error,
        describeFailedAt: now,
      })
      .where(eq(mediaItems.contentId, contentId))
      .run();
    if (result.changes !== 1) throw new Error(`Unknown media ${contentId}`);
  }

  /**
   * A model's description: the auto columns are the item's own from now on, and `head` joins
   * the chain heads already tried.
   */
  markDescribed(
    contentId: string,
    d: {
      kind: VisualKind | null;
      description: string;
      ocrText: string;
      describedStep: string;
      head: string;
    },
    now: number,
  ): void {
    this.handle.db.transaction(() => {
      const result = this.handle.db
        .update(mediaItems)
        .set({
          autoKind: d.kind,
          autoDescription: d.description,
          autoOcrText: d.ocrText,
          describedStep: d.describedStep,
          describedFrom: null,
          describeStatus: 'ok',
          describedAt: now,
          describeError: null,
        })
        .where(eq(mediaItems.contentId, contentId))
        .run();
      if (result.changes !== 1) throw new Error(`Unknown media ${contentId}`);
      this.addHead(contentId, d.head);
    });
  }

  /**
   * Copies a near-identical item's own auto description, so a recompressed copy is not
   * described again. `described_step` and the heads tried on the twin come along, joining the
   * copy's own, so the copy is re-described when the original would be.
   */
  copyAutoDescription(contentId: string, twinId: string, now: number): void {
    const twin = this.get(twinId);
    if (twin?.autoDescription == null || twin.describedFrom !== null) {
      throw new Error(`Media ${twinId} has no auto description of its own`);
    }
    const copy = this.get(contentId);
    if (!copy) throw new Error(`Unknown media ${contentId}`);
    const heads = new Set([...this.describeHeads(copy), ...this.describeHeads(twin)]);
    this.handle.db
      .update(mediaItems)
      .set({
        autoKind: twin.autoKind,
        autoDescription: twin.autoDescription,
        autoOcrText: twin.autoOcrText,
        describedStep: twin.describedStep,
        describedFrom: twinId,
        describeStatus: 'ok',
        describedAt: now,
        describeError: null,
        describeHeadsJson: JSON.stringify([...heads]),
      })
      .where(eq(mediaItems.contentId, contentId))
      .run();
  }

  /** Chain heads ('providerId/modelId@level') already tried on the item. */
  describeHeads(item: Pick<MediaItemRow, 'describeHeadsJson'>): string[] {
    return describeHeadsSchema.parse(JSON.parse(item.describeHeadsJson));
  }

  /** Records that the chain with this head ran on the item, whatever its outcome. */
  addHead(contentId: string, head: string): void {
    const item = this.get(contentId);
    if (!item) throw new Error(`Unknown media ${contentId}`);
    const heads = this.describeHeads(item);
    if (heads.includes(head)) return;
    this.handle.db
      .update(mediaItems)
      .set({ describeHeadsJson: JSON.stringify([...heads, head]) })
      .where(eq(mediaItems.contentId, contentId))
      .run();
  }

  /** The item will not be described; `error` says why. */
  markUnsupported(contentId: string, error: string): void {
    const result = this.handle.db
      .update(mediaItems)
      .set({ describeStatus: 'unsupported', describeError: error })
      .where(eq(mediaItems.contentId, contentId))
      .run();
    if (result.changes !== 1) throw new Error(`Unknown media ${contentId}`);
  }

  /** Analysed source videos with a file that are neither failed nor unsupported, oldest first. */
  listTranscodeCandidates(): MediaItemRow[] {
    return this.handle.db
      .select()
      .from(mediaItems)
      .where(
        and(
          eq(mediaItems.mediaKind, 'video'),
          eq(mediaItems.origin, 'source'),
          isNotNull(mediaItems.analyzedAt),
          isNotNull(mediaItems.filePath),
          notInArray(mediaItems.describeStatus, ['failed', 'unsupported']),
        ),
      )
      .orderBy(asc(mediaItems.createdAt), asc(mediaItems.contentId))
      .all();
  }

  /** Bytes of every file the rows name. */
  totalFileBytes(): number {
    const row = this.handle.db
      .select({ total: sql<number>`COALESCE(SUM(${mediaItems.byteSize}), 0)` })
      .from(mediaItems)
      .where(isNotNull(mediaItems.filePath))
      .get();
    return row?.total ?? 0;
  }

  /** Whether an item has this content id, or a link leads from it (a converted WebP). */
  isKnown(contentId: string): boolean {
    if (this.get(contentId)) return true;
    const link = this.handle.db
      .select({ to: mediaLinks.toContentId })
      .from(mediaLinks)
      .where(eq(mediaLinks.fromContentId, contentId))
      .limit(1)
      .get();
    return link !== undefined;
  }

  /** Whether some row names this object as its file. */
  hasFilePath(relativePath: string): boolean {
    const row = this.handle.db
      .select({ contentId: mediaItems.contentId })
      .from(mediaItems)
      .where(eq(mediaItems.filePath, relativePath))
      .get();
    return row !== undefined;
  }

  /** The files the rows name. */
  listFilePaths(): Set<string> {
    const rows = this.handle.db
      .select({ filePath: mediaItems.filePath })
      .from(mediaItems)
      .where(isNotNull(mediaItems.filePath))
      .all();
    return new Set(rows.map((r) => r.filePath).filter((p): p is string => p !== null));
  }

  /**
   * Source items whose family (the item and the targets of its rendition links) has a file,
   * least recently seen first. Sticker contents and the sources that are a sticker's rendition
   * are left out: stickers stay sendable and recognisable however old they are.
   */
  listEvictionCandidates(): EvictionCandidate[] {
    const db = this.handle.db;
    const target = alias(mediaItems, 'rendition_target');
    const rendition = alias(mediaLinks, 'rendition_link');
    const stickerLink = alias(mediaLinks, 'sticker_link');
    return db
      .select({ contentId: mediaItems.contentId, lastSeenAt: mediaItems.lastSeenAt })
      .from(mediaItems)
      .where(
        and(
          eq(mediaItems.origin, 'source'),
          or(
            isNotNull(mediaItems.filePath),
            exists(
              db
                .select({ one: sql`1` })
                .from(rendition)
                .innerJoin(target, eq(target.contentId, rendition.toContentId))
                .where(
                  and(
                    eq(rendition.fromContentId, mediaItems.contentId),
                    inArray(rendition.relation, RENDITION_RELATIONS),
                    isNotNull(target.filePath),
                  ),
                ),
            ),
          ),
          notExists(
            db
              .select({ one: sql`1` })
              .from(stickers)
              .where(eq(stickers.contentId, mediaItems.contentId)),
          ),
          notExists(
            db
              .select({ one: sql`1` })
              .from(stickerLink)
              .innerJoin(stickers, eq(stickers.contentId, stickerLink.fromContentId))
              .where(
                and(
                  eq(stickerLink.toContentId, mediaItems.contentId),
                  inArray(stickerLink.relation, RENDITION_RELATIONS),
                ),
              ),
          ),
        ),
      )
      .orderBy(asc(mediaItems.lastSeenAt), asc(mediaItems.contentId))
      .all();
  }

  /** Targets of the item's rendition links that have a file. */
  renditionFiles(from: string): Array<{ contentId: string; relation: RenditionRelation }> {
    return this.handle.db
      .select({ contentId: mediaLinks.toContentId, relation: mediaLinks.relation })
      .from(mediaLinks)
      .innerJoin(mediaItems, eq(mediaItems.contentId, mediaLinks.toContentId))
      .where(
        and(
          eq(mediaLinks.fromContentId, from),
          inArray(mediaLinks.relation, RENDITION_RELATIONS),
          isNotNull(mediaItems.filePath),
        ),
      )
      .orderBy(asc(mediaLinks.relation))
      .all()
      .map((r) => ({ contentId: r.contentId, relation: r.relation as RenditionRelation }));
  }

  /**
   * Whether a rendition of `from` may go with that family: it was never received itself (origin
   * 'rendition'), no message_media row or sticker refers to it, and every other content linking
   * to it is a source that is not a sticker's picture and comes before `from` in eviction order
   * (last_seen_at, then content id). A rendition several families share thus goes with the
   * last of them in that order.
   */
  mayEvictRendition(from: string, contentId: string): boolean {
    const db = this.handle.db;
    if (this.get(contentId)?.origin !== 'rendition') return false;
    const owner = this.get(from);
    if (owner === undefined) return false;
    const others = db
      .select({
        contentId: mediaLinks.fromContentId,
        origin: mediaItems.origin,
        lastSeenAt: mediaItems.lastSeenAt,
      })
      .from(mediaLinks)
      .leftJoin(mediaItems, eq(mediaItems.contentId, mediaLinks.fromContentId))
      .where(and(eq(mediaLinks.toContentId, contentId), ne(mediaLinks.fromContentId, from)))
      .all();
    const othersBefore = others.every(
      (o) =>
        o.origin === 'source' &&
        o.lastSeenAt !== null &&
        (o.lastSeenAt < owner.lastSeenAt ||
          (o.lastSeenAt === owner.lastSeenAt && o.contentId < from)) &&
        !this.isStickerContent(o.contentId),
    );
    const attached = db
      .select({ messageId: messageMedia.messageId })
      .from(messageMedia)
      .where(eq(messageMedia.contentId, contentId))
      .get();
    return othersBefore && attached === undefined && !this.isStickerContent(contentId);
  }

  isStickerContent(contentId: string): boolean {
    const row = this.handle.db
      .select({ id: stickers.id })
      .from(stickers)
      .where(eq(stickers.contentId, contentId))
      .get();
    return row !== undefined;
  }

  /**
   * Every file with the families it is in: a source item's own family, and the family of each
   * source it is a rendition of. One query.
   */
  familyBytes(): FamilyFile[] {
    const rows = this.handle.db
      .select({
        contentId: mediaItems.contentId,
        byteSize: mediaItems.byteSize,
        origin: mediaItems.origin,
        linkedFrom: mediaLinks.fromContentId,
      })
      .from(mediaItems)
      .leftJoin(
        mediaLinks,
        and(
          eq(mediaLinks.toContentId, mediaItems.contentId),
          inArray(mediaLinks.relation, RENDITION_RELATIONS),
        ),
      )
      .where(isNotNull(mediaItems.filePath))
      .all();
    const files: FamilyFile[] = [];
    const ownListed = new Set<string>();
    for (const r of rows) {
      if (r.origin === 'source' && !ownListed.has(r.contentId)) {
        ownListed.add(r.contentId);
        files.push({ familyId: r.contentId, contentId: r.contentId, byteSize: r.byteSize });
      }
      if (r.linkedFrom !== null) {
        files.push({ familyId: r.linkedFrom, contentId: r.contentId, byteSize: r.byteSize });
      }
    }
    return files;
  }

  /** Contents that are a sticker's picture. */
  listStickerContents(): Set<string> {
    const rows = this.handle.db.select({ contentId: stickers.contentId }).from(stickers).all();
    return new Set(rows.map((r) => r.contentId));
  }

  /**
   * Source pictures, animations and videos, most recently seen first (ties by content id,
   * descending), so a page continues after its last row. One query.
   */
  listLibrary(filter: LibraryFilter): MediaItemWithFile[] {
    const cache = alias(mediaItems, 'video_cache_item');
    const hasFile = sql`(${mediaItems.filePath} IS NOT NULL OR ${cache.filePath} IS NOT NULL)`;
    const conditions: Array<SQL | undefined> = [
      eq(mediaItems.origin, 'source'),
      filter.kind === null
        ? inArray(mediaItems.mediaKind, [...LIBRARY_KINDS])
        : eq(mediaItems.mediaKind, filter.kind),
    ];
    const noText = and(isNull(mediaItems.manualDescription), isNull(mediaItems.autoDescription));
    switch (filter.state) {
      case null:
        break;
      case 'manual':
        conditions.push(
          or(
            isNotNull(mediaItems.manualDescription),
            and(inArray(mediaItems.mediaKind, ['image', 'gif']), isNotNull(mediaItems.dhashHex)),
          ),
        );
        break;
      case 'auto':
        conditions.push(
          isNull(mediaItems.manualDescription),
          isNotNull(mediaItems.autoDescription),
        );
        break;
      case 'pending':
        conditions.push(noText, eq(mediaItems.describeStatus, 'none'));
        break;
      case 'failed':
        conditions.push(noText, inArray(mediaItems.describeStatus, ['failed', 'unsupported']));
        break;
    }
    if (filter.cached !== null) conditions.push(filter.cached ? hasFile : sql`NOT (${hasFile})`);
    if (filter.text !== null) {
      const pattern = likeContaining(filter.text);
      conditions.push(
        or(
          ...[mediaItems.manualDescription, mediaItems.autoDescription, mediaItems.autoOcrText].map(
            (column) => sql`${column} LIKE ${pattern} ESCAPE ${LIKE_ESCAPE}`,
          ),
        ),
      );
    }
    if (filter.after !== null) {
      const { lastSeenAt, contentId } = filter.after;
      conditions.push(
        or(
          lt(mediaItems.lastSeenAt, lastSeenAt),
          and(eq(mediaItems.lastSeenAt, lastSeenAt), lt(mediaItems.contentId, contentId)),
        ),
      );
    }
    return this.handle.db
      .select({ item: mediaItems, cacheFilePath: cache.filePath })
      .from(mediaItems)
      .leftJoin(
        mediaLinks,
        and(
          eq(mediaLinks.fromContentId, mediaItems.contentId),
          eq(mediaLinks.relation, 'video_cache'),
        ),
      )
      .leftJoin(cache, eq(cache.contentId, mediaLinks.toContentId))
      .where(and(...conditions))
      .orderBy(desc(mediaItems.lastSeenAt), desc(mediaItems.contentId))
      .limit(filter.limit)
      .all()
      .map((r) => ({
        ...r.item,
        hasFile: r.item.filePath !== null || r.cacheFilePath !== null,
      }));
  }

  /** Every rendition link of the item with its target, whether or not the file is still there. */
  listRenditions(
    from: string,
  ): Array<{ relation: RenditionRelation; contentId: string; byteSize: number; cached: boolean }> {
    return this.handle.db
      .select({
        relation: mediaLinks.relation,
        contentId: mediaLinks.toContentId,
        byteSize: mediaItems.byteSize,
        filePath: mediaItems.filePath,
      })
      .from(mediaLinks)
      .innerJoin(mediaItems, eq(mediaItems.contentId, mediaLinks.toContentId))
      .where(
        and(eq(mediaLinks.fromContentId, from), inArray(mediaLinks.relation, RENDITION_RELATIONS)),
      )
      .orderBy(asc(mediaLinks.relation))
      .all()
      .map((r) => ({
        relation: r.relation as RenditionRelation,
        contentId: r.contentId,
        byteSize: r.byteSize,
        cached: r.filePath !== null,
      }));
  }

  /** Messages that carry the content, newest first; a message carrying it twice is listed once. */
  listAppearances(contentId: string, limit: number): LibraryAppearance[] {
    return this.handle.db
      .selectDistinct({
        pk: messages.pk,
        messageId: messages.id,
        groupId: messages.groupId,
        seq: messages.seq,
        direction: messages.direction,
        createdAt: messages.createdAt,
      })
      .from(messageMedia)
      .innerJoin(messages, eq(messages.id, messageMedia.messageId))
      .where(eq(messageMedia.contentId, contentId))
      .orderBy(desc(messages.createdAt), desc(messages.pk))
      .limit(limit)
      .all()
      .map(({ pk: _pk, ...appearance }) => appearance);
  }
}
