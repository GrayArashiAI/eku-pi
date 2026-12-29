import type {
  DescribeDemand,
  DescribeInputForm,
  MediaDescribeLogDto,
  MediaDetailDto,
  MediaListItemDto,
  MediaListResponse,
  MediaSummaryDto,
} from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { chatNameOf } from '../db/chat-name.js';
import type { DatabaseHandle } from '../db/database.js';
import { EntityRepository } from '../db/entities.js';
import { stickerPacks, stickers } from '../db/schema.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock } from '../util/clock.js';
import { startOfLocalDay } from '../util/zoned-time.js';
import type { MediaCache } from './cache.js';
import { MediaDescribeLogRepository, type MediaDescribeLogRow } from './describe/log-repository.js';
import type { DescribeAgainResult, MediaDescriptionService } from './describe/service.js';
import type { MediaFiles } from './media-files.js';
import {
  describeStatusSchema,
  LIBRARY_KINDS,
  type LibraryFilter,
  type LibraryState,
  MediaItemRepository,
  type MediaItemRow,
  type MediaItemWithFile,
  visualKindSchema,
} from './repository.js';
import type { VideoTool } from './video-tool.js';
import {
  type DescribedCandidate,
  loadManualCandidates,
  loadStickerCandidates,
  matchSticker,
  nearestDescribed,
  type StickerCandidate,
  type VisualMatchConfig,
  visualDistance,
  visualMatchConfig,
  visualSigOf,
} from './visual-match.js';

/** A detail lists this many of the newest appearances and describe logs. */
const DETAIL_LIST_LIMIT = 20;

const libraryKindSchema = z.enum(LIBRARY_KINDS);
const directionSchema = z.enum(['in', 'out']);
const demandSchema = z.enum([
  'reply',
  'judgment',
  'background',
  'inspect',
]) satisfies z.ZodType<DescribeDemand>;
const inputFormSchema = z.enum([
  'image',
  'animation',
  'video',
  'animation_sheet',
  'video_sheet',
]) satisfies z.ZodType<DescribeInputForm>;
const outcomeSchema = z.enum(['running', 'ok', 'failed', 'timeout', 'interrupted']);
const attemptsSchema = z.array(
  z.strictObject({
    step: z.string(),
    category: z.string().nullable(),
    error: z.string().nullable(),
    durationMs: z.number(),
  }),
);

/** What a page's pictures are matched against, loaded once per request. */
interface Matching {
  cfg: VisualMatchConfig;
  stickers: StickerCandidate[];
  manuals: DescribedCandidate[];
  stickerNames: Map<string, { packName: string; shortCode: string }>;
}

/**
 * The state a row shows: the source of its description, or, without one, whether describing is
 * still to come or failed. A row showing a sticker's description has none of them.
 */
function shownState(item: MediaListItemDto): LibraryState | null {
  switch (item.description?.source) {
    case 'manual':
      return 'manual';
    case 'auto':
      return 'auto';
    case 'sticker':
      return null;
    case undefined:
      if (item.describeStatus === 'none') return 'pending';
      if (item.describeStatus === 'failed' || item.describeStatus === 'unsupported') {
        return 'failed';
      }
      return null;
  }
}

function isLibraryItem(item: MediaItemRow): boolean {
  return item.origin === 'source' && libraryKindSchema.safeParse(item.mediaKind).success;
}

/** 'providerId/modelId' of a 'providerId/modelId@level' step. */
function modelOfStep(step: string): string {
  return step.slice(0, step.lastIndexOf('@'));
}

function toLogDto(row: MediaDescribeLogRow): MediaDescribeLogDto {
  return {
    id: row.id,
    demand: demandSchema.parse(row.demand),
    inputForm: inputFormSchema.parse(row.inputForm),
    outcome: outcomeSchema.parse(row.outcome),
    providerId: row.providerId,
    modelId: row.modelId,
    thinkingLevel: row.thinkingLevel,
    durationMs: row.durationMs,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    mediaTokens: row.mediaTokens,
    attempts: attemptsSchema.parse(JSON.parse(row.attemptsJson)),
    question: row.question,
    answer: row.answer,
    error: row.error,
    createdAt: row.createdAt,
  };
}

/**
 * The WebUI media library: received pictures, animations and videos with the description each
 * renders with (manual > sticker > auto, matched as rendering matches them), and the cache and
 * describer state around them.
 */
export class MediaLibrary {
  private readonly items: MediaItemRepository;
  private readonly logs: MediaDescribeLogRepository;
  private readonly entities: EntityRepository;

  constructor(
    private readonly opts: {
      handle: DatabaseHandle;
      cache: Pick<MediaCache, 'usage'>;
      describer: Pick<
        MediaDescriptionService,
        'isAvailable' | 'requeueUncovered' | 'describeAgain' | 'dropWaiting'
      >;
      files: Pick<MediaFiles, 'isInUse' | 'remove'>;
      video: Pick<VideoTool, 'available'>;
      settings: AppSettingsService;
      clock: Clock;
    },
  ) {
    this.items = new MediaItemRepository(opts.handle);
    this.logs = new MediaDescribeLogRepository(opts.handle);
    this.entities = new EntityRepository(opts.handle);
  }

  /**
   * One page; nextCursor is set when more rows follow it. A state filter keeps the rows whose
   * shown description has that state, so the rows SQL narrows to are matched in batches after
   * the cursor until the page is full.
   */
  async list(filter: LibraryFilter): Promise<MediaListResponse> {
    const matching = this.matching();
    const wanted = filter.limit + 1;
    const found: MediaListItemDto[] = [];
    let after = filter.after;
    for (;;) {
      const rows = this.items.listLibrary({ ...filter, after, limit: wanted });
      for (const row of rows) {
        const item = this.toListItem(row, matching);
        if (filter.state === null || shownState(item) === filter.state) found.push(item);
        if (found.length === wanted) break;
      }
      const last = rows.at(-1);
      if (found.length === wanted || rows.length < wanted || last === undefined) break;
      after = { lastSeenAt: last.lastSeenAt, contentId: last.contentId };
    }
    const page = found.slice(0, filter.limit);
    const last = page.at(-1);
    return {
      items: page,
      nextCursor:
        found.length > filter.limit && last !== undefined
          ? `${last.lastSeenAt}:${last.contentId}`
          : null,
      summary: await this.summary(),
    };
  }

  /** null when the content is not a library item. */
  detail(contentId: string): MediaDetailDto | null {
    const item = this.items.listWithFiles([contentId]).get(contentId);
    if (item === undefined || !isLibraryItem(item)) return null;
    return {
      ...this.toListItem(item, this.matching()),
      manualDescription: item.manualDescription,
      autoDescription: item.autoDescription,
      autoOcrText: item.autoOcrText,
      describedAt: item.describedAt,
      describeError: item.describeError,
      analysisError: item.analysisError,
      renditions: this.items.listRenditions(contentId),
      appearances: this.appearances(contentId),
      logs: this.logs.listForContent(contentId, DETAIL_LIST_LIMIT).map(toLogDto),
    };
  }

  /** Whether the content is listed: a received picture, animation or video. */
  has(contentId: string): boolean {
    const item = this.items.get(contentId);
    return item !== undefined && isLibraryItem(item);
  }

  /**
   * Sets or (null) clears the owner's description of a library item; false when the content is
   * not one. Rendering reads the row, so the next rendering shows it. A cleared text leaves the
   * item, and the near copies that showed it, without a description, so they are described.
   */
  setManualDescription(contentId: string, text: string | null): boolean {
    const item = this.items.get(contentId);
    if (item === undefined || !isLibraryItem(item)) return false;
    this.items.setManualDescription(contentId, text);
    if (text === null && item.manualDescription !== null) this.describeWithout(item);
    return true;
  }

  /**
   * Deletes a library item with its descriptions and files. Messages keep the attachment, whose
   * file is gone then; the same bytes arriving again make a new item. A sticker's picture stays,
   * and so does an item that is being described or made into another file. null when the content
   * is not a library item.
   */
  async remove(contentId: string): Promise<'removed' | 'sticker' | 'busy' | null> {
    const item = this.items.get(contentId);
    if (item === undefined || !isLibraryItem(item)) return null;
    if (this.items.isStickerContent(contentId)) return 'sticker';
    const { files, describer } = this.opts;
    if (files.isInUse(contentId) || !describer.dropWaiting(contentId)) return 'busy';
    const removed = files.remove(contentId);
    if (item.manualDescription !== null) this.describeWithout(item);
    await removed;
    return 'removed';
  }

  /** Describes the item, and the near copies that showed its manual description, without it. */
  private describeWithout(item: MediaItemRow): void {
    const cfg = visualMatchConfig(this.opts.settings.get().media);
    const sig = visualSigOf(item);
    this.opts.describer.requeueUncovered(
      (other) =>
        other.contentId === item.contentId ||
        (other.mediaKind !== 'video' && visualDistance(visualSigOf(other), sig, cfg) !== null),
    );
  }

  /**
   * Runs `remove`, which deletes these stickers, then describes the undescribed pictures that
   * showed one of them in place of a description.
   */
  removeStickers<T>(stickerIds: readonly string[], remove: () => T): T {
    const ids = new Set(stickerIds);
    const removed = loadStickerCandidates(this.opts.handle).filter((c) => ids.has(c.stickerId));
    const result = remove();
    if (removed.length > 0) {
      const cfg = visualMatchConfig(this.opts.settings.get().media);
      this.opts.describer.requeueUncovered(
        (item) =>
          item.mediaKind !== 'video' &&
          matchSticker({ contentId: item.contentId, ...visualSigOf(item) }, removed, cfg) !== null,
      );
    }
    return result;
  }

  /** The owner's 重新描述; null when the content is not a library item. */
  describeAgain(contentId: string): DescribeAgainResult | null {
    if (!this.has(contentId)) return null;
    return this.opts.describer.describeAgain(contentId);
  }

  async summary(): Promise<MediaSummaryDto> {
    const usage = this.opts.cache.usage();
    const today = startOfLocalDay(this.opts.clock.now(), this.opts.settings.get().timeZone);
    const enabled = this.entities.listEnabled();
    return {
      cacheBytes: usage.totalBytes,
      cacheMaxBytes: usage.maxBytes,
      pinnedBytes: usage.pinnedBytes,
      today: {
        pictures: this.logs.countAutomaticSince(today, 'picture'),
        videos: this.logs.countAutomaticSince(today, 'video'),
      },
      entities: enabled.length,
      describeConfiguredEntities: enabled.filter((e) =>
        this.opts.describer.isAvailable(e.modelGroupId),
      ).length,
      ffmpegAvailable: await this.opts.video.available(),
    };
  }

  private matching(): Matching {
    const names = this.opts.handle.db
      .select({
        stickerId: stickers.id,
        shortCode: stickers.shortCode,
        packName: stickerPacks.name,
      })
      .from(stickers)
      .innerJoin(stickerPacks, eq(stickerPacks.id, stickers.packId))
      .all();
    return {
      cfg: visualMatchConfig(this.opts.settings.get().media),
      stickers: loadStickerCandidates(this.opts.handle),
      manuals: loadManualCandidates(this.opts.handle),
      stickerNames: new Map(
        names.map((n) => [n.stickerId, { packName: n.packName, shortCode: n.shortCode }]),
      ),
    };
  }

  /** The description an attachment of this item renders with, and the sticker it matches. */
  private toListItem(item: MediaItemWithFile, m: Matching): MediaListItemDto {
    const mediaKind = libraryKindSchema.parse(item.mediaKind);
    const picture = mediaKind !== 'video';
    const target = { contentId: item.contentId, ...visualSigOf(item) };
    const sticker = picture ? matchSticker(target, m.stickers, m.cfg) : null;
    const manual =
      picture && item.manualDescription === null
        ? nearestDescribed(target, m.manuals, m.cfg)
        : null;
    let description: MediaListItemDto['description'] = null;
    if (item.manualDescription !== null) {
      description = { source: 'manual', text: item.manualDescription, fromContentId: null };
    } else if (manual !== null) {
      description = { source: 'manual', text: manual.text, fromContentId: manual.contentId };
    } else if (sticker !== null) {
      description = { source: 'sticker', text: sticker.description, fromContentId: null };
    } else if (item.autoDescription !== null) {
      description = {
        source: 'auto',
        text: item.autoDescription,
        fromContentId: item.describedFrom,
      };
    }
    let stickerDto: MediaListItemDto['sticker'] = null;
    if (sticker !== null) {
      const names = m.stickerNames.get(sticker.stickerId);
      if (names === undefined) throw new Error(`Sticker ${sticker.stickerId} has no pack`);
      stickerDto = { ...names, via: sticker.via };
    }
    return {
      contentId: item.contentId,
      mediaKind,
      mimeType: item.mimeType,
      byteSize: item.byteSize,
      width: item.width,
      height: item.height,
      frameCount: item.frameCount,
      durationMs: item.durationMs,
      cached: item.hasFile,
      description,
      visualKind: picture && item.autoKind !== null ? visualKindSchema.parse(item.autoKind) : null,
      describeStatus: describeStatusSchema.parse(item.describeStatus),
      describedBy: item.describedStep === null ? null : modelOfStep(item.describedStep),
      sticker: stickerDto,
      lastSeenAt: item.lastSeenAt,
    };
  }

  private appearances(contentId: string): MediaDetailDto['appearances'] {
    return this.items.listAppearances(contentId, DETAIL_LIST_LIMIT).map((r) => ({
      messageId: r.messageId,
      groupName: chatNameOf(this.opts.handle, r.groupId).name,
      seq: r.seq,
      direction: directionSchema.parse(r.direction),
      createdAt: r.createdAt,
    }));
  }
}
