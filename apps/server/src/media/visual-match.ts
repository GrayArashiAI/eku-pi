import { and, eq, inArray, isNotNull, isNull, ne } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import { mediaItems, mediaLinks, stickers } from '../db/schema.js';
import type { RuntimeSettings } from '../settings/runtime-settings.js';
import { hammingHex, maxChannelDelta } from './dhash.js';
import { type MediaItemRow, parseAvgRgb } from './repository.js';
import type { Rgb } from './types.js';

/** A picture's appearance: the first frame's dHash, average colour and greyscale spread. */
export interface VisualSig {
  dhashHex: string | null;
  avgRgb: Rgb | null;
  greyStdev: number | null;
}

export interface VisualMatchConfig {
  maxBits: number;
  maxRgbDelta: number;
  minStdev: number;
}

/** The thresholds every visual match uses: stickers, manual and auto description reuse. */
export function visualMatchConfig(media: RuntimeSettings['media']): VisualMatchConfig {
  return {
    maxBits: media.visualMatchMaxBits,
    maxRgbDelta: media.visualMatchMaxRgbDelta,
    minStdev: media.visualMatchMinStdev,
  };
}

export function visualSigOf(
  row: Pick<MediaItemRow, 'dhashHex' | 'avgRgbJson' | 'greyStdev'>,
): VisualSig {
  return {
    dhashHex: row.dhashHex,
    avgRgb: parseAvgRgb(row.avgRgbJson),
    greyStdev: row.greyStdev,
  };
}

/**
 * null when either side has no signature, either is flat (greyStdev < minStdev), or a threshold
 * is exceeded. A blank first frame on white hashes to all zeros, so without the flatness check
 * any two pictures that fade in from white would match.
 */
export function visualDistance(
  a: VisualSig,
  b: VisualSig,
  cfg: VisualMatchConfig,
): { bits: number; rgbDelta: number } | null {
  if (a.dhashHex === null || b.dhashHex === null || a.avgRgb === null || b.avgRgb === null) {
    return null;
  }
  if (a.greyStdev === null || b.greyStdev === null) return null;
  if (a.greyStdev < cfg.minStdev || b.greyStdev < cfg.minStdev) return null;
  const bits = hammingHex(a.dhashHex, b.dhashHex);
  if (bits > cfg.maxBits) return null;
  const rgbDelta = maxChannelDelta(a.avgRgb, b.avgRgb);
  if (rgbDelta > cfg.maxRgbDelta) return null;
  return { bits, rgbDelta };
}

export interface StickerCandidate extends VisualSig {
  stickerId: string;
  contentId: string;
  description: string;
  createdAt: number;
  /** send_variant targets of the sticker content: what QQ members receive and repost. */
  aliasIds: readonly string[];
}

export interface StickerMatch {
  stickerId: string;
  description: string;
  via: 'md5' | 'visual';
}

/**
 * Every sticker of every pack, joined with its media item; one query. Members repost stickers
 * from any pack, so recognition does not depend on the persona's packs.
 */
export function loadStickerCandidates(handle: DatabaseHandle): StickerCandidate[] {
  return handle.db
    .select({
      stickerId: stickers.id,
      contentId: stickers.contentId,
      description: stickers.description,
      createdAt: stickers.createdAt,
      dhashHex: mediaItems.dhashHex,
      avgRgbJson: mediaItems.avgRgbJson,
      greyStdev: mediaItems.greyStdev,
      // (from_content_id, relation) is the key, so a sticker has at most one send variant.
      aliasId: mediaLinks.toContentId,
    })
    .from(stickers)
    .innerJoin(mediaItems, eq(mediaItems.contentId, stickers.contentId))
    .leftJoin(
      mediaLinks,
      and(
        eq(mediaLinks.fromContentId, stickers.contentId),
        eq(mediaLinks.relation, 'send_variant'),
      ),
    )
    .all()
    .map((r) => ({
      stickerId: r.stickerId,
      contentId: r.contentId,
      description: r.description,
      createdAt: r.createdAt,
      ...visualSigOf(r),
      aliasIds: r.aliasId === null ? [] : [r.aliasId],
    }));
}

function byAge(a: { createdAt: number; id: string }, b: { createdAt: number; id: string }): number {
  return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function byDistance(
  a: { bits: number; rgbDelta: number; createdAt: number; id: string },
  b: { bits: number; rgbDelta: number; createdAt: number; id: string },
): number {
  return a.bits - b.bits || a.rgbDelta - b.rgbDelta || byAge(a, b);
}

/**
 * MD5 first (the content itself or one of its send variants; the earliest sticker wins), then
 * the visually nearest: fewest bits, smallest RGB delta, earliest sticker, sticker id.
 */
export function matchSticker(
  item: VisualSig & { contentId: string },
  candidates: readonly StickerCandidate[],
  cfg: VisualMatchConfig,
): StickerMatch | null {
  let same: StickerCandidate | null = null;
  for (const c of candidates) {
    if (c.contentId !== item.contentId && !c.aliasIds.includes(item.contentId)) continue;
    if (
      same === null ||
      byAge(
        { createdAt: c.createdAt, id: c.stickerId },
        { createdAt: same.createdAt, id: same.stickerId },
      ) < 0
    ) {
      same = c;
    }
  }
  if (same !== null) {
    return { stickerId: same.stickerId, description: same.description, via: 'md5' };
  }
  let best: {
    c: StickerCandidate;
    bits: number;
    rgbDelta: number;
    createdAt: number;
    id: string;
  } | null = null;
  for (const c of candidates) {
    const d = visualDistance(item, c, cfg);
    if (d === null) continue;
    const entry = { c, ...d, createdAt: c.createdAt, id: c.stickerId };
    if (best === null || byDistance(entry, best) < 0) best = entry;
  }
  return best === null
    ? null
    : { stickerId: best.c.stickerId, description: best.c.description, via: 'visual' };
}

export interface DescribedCandidate extends VisualSig {
  contentId: string;
  text: string;
  createdAt: number;
}

const PICTURE_KINDS = ['image', 'gif'];

/** Source image/gif items with a manual description and a dHash; one query. */
export function loadManualCandidates(handle: DatabaseHandle): DescribedCandidate[] {
  return handle.db
    .select({
      contentId: mediaItems.contentId,
      text: mediaItems.manualDescription,
      createdAt: mediaItems.createdAt,
      dhashHex: mediaItems.dhashHex,
      avgRgbJson: mediaItems.avgRgbJson,
      greyStdev: mediaItems.greyStdev,
    })
    .from(mediaItems)
    .where(
      and(
        eq(mediaItems.origin, 'source'),
        inArray(mediaItems.mediaKind, PICTURE_KINDS),
        isNotNull(mediaItems.manualDescription),
        isNotNull(mediaItems.dhashHex),
      ),
    )
    .all()
    .flatMap((r) =>
      r.text === null
        ? []
        : [{ contentId: r.contentId, text: r.text, createdAt: r.createdAt, ...visualSigOf(r) }],
    );
}

/**
 * Nearest candidate other than the item itself: fewest bits, then smallest RGB delta, then
 * earliest createdAt, then content id.
 */
export function nearestDescribed<C extends DescribedCandidate>(
  item: VisualSig & { contentId: string },
  candidates: readonly C[],
  cfg: VisualMatchConfig,
): C | null {
  let best: { c: C; rank: Parameters<typeof byDistance>[0] } | null = null;
  for (const c of candidates) {
    if (c.contentId === item.contentId) continue;
    const d = visualDistance(item, c, cfg);
    if (d === null) continue;
    const rank = { ...d, createdAt: c.createdAt, id: c.contentId };
    if (best === null || byDistance(rank, best.rank) < 0) best = { c, rank };
  }
  return best?.c ?? null;
}

/**
 * The near-identical source picture of the same media_kind whose own auto description this item
 * can copy: an animation description does not fit a first-frame-only copy, and copies are never
 * copied again (described_from null), so reuse never chains. One with text is not copied either:
 * two screenshots of one page look the same at this size and say different things. One query.
 */
export function findAutoTwin(
  handle: DatabaseHandle,
  item: MediaItemRow,
  cfg: VisualMatchConfig,
): string | null {
  if (item.mediaKind !== 'image' && item.mediaKind !== 'gif') {
    throw new Error(`Only pictures have visual twins, ${item.contentId} is ${item.mediaKind}`);
  }
  const sig = visualSigOf(item);
  if (sig.dhashHex === null) return null;
  const candidates = handle.db
    .select({
      contentId: mediaItems.contentId,
      text: mediaItems.autoDescription,
      ocrText: mediaItems.autoOcrText,
      createdAt: mediaItems.createdAt,
      dhashHex: mediaItems.dhashHex,
      avgRgbJson: mediaItems.avgRgbJson,
      greyStdev: mediaItems.greyStdev,
    })
    .from(mediaItems)
    .where(
      and(
        eq(mediaItems.origin, 'source'),
        eq(mediaItems.mediaKind, item.mediaKind),
        isNotNull(mediaItems.autoDescription),
        isNull(mediaItems.describedFrom),
        isNotNull(mediaItems.dhashHex),
        ne(mediaItems.contentId, item.contentId),
      ),
    )
    .all()
    .flatMap((r) =>
      r.text === null
        ? []
        : [
            {
              contentId: r.contentId,
              text: r.text,
              hasText: Boolean(r.ocrText),
              createdAt: r.createdAt,
              ...visualSigOf(r),
            },
          ],
    );
  const twin = nearestDescribed({ contentId: item.contentId, ...sig }, candidates, cfg);
  return twin === null || twin.hasText ? null : twin.contentId;
}
