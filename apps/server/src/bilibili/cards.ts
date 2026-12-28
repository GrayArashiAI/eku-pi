import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { type CardStatus, parsePersonaCapabilities } from '@eku-pi/shared';
import { and, asc, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { DatabaseHandle } from '../db/database.js';
import { EntityRepository } from '../db/entities.js';
import { messageMedia, messages, personas } from '../db/schema.js';
import type { UrlCacheRepository } from '../db/url-cache.js';
import { hammingHex } from '../media/dhash.js';
import { imageLimits, visualSignature } from '../media/image-ops.js';
import { MessageJobTracker } from '../media/message-tracker.js';
import { SafeFetchError, type SafeFetcher } from '../net/safe-fetch.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock } from '../util/clock.js';
import { errorText } from '../util/error-text.js';
import { bvidOfYtDlpId, canonicalVideoUrl, isBilibiliHost, YTDLP_VIDEO_ID } from './ids.js';
import { SEARCH_MAX_RESULTS, searchArgs } from './search.js';
import { hasControlCharacter, parseYtDlpJson, type YtDlpExit, type YtDlpRunner } from './yt-dlp.js';

const distancesSchema = z.record(z.string(), z.number().int().min(0).max(64));

/** What a card resolved to: the one video it shares, or why no video could be told apart. */
export const cardResolutionSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('resolved'),
    bvid: z.string(),
    title: z.string(),
    uploader: z.string().nullable(),
    url: z.string(),
    /** 'sent': no lookup was needed, because it is a card the bot itself sent. */
    via: z.enum(['unique_title', 'cover', 'sent']),
    /** BV id → dHash bits between the card's preview and that candidate's cover. */
    distances: distancesSchema,
  }),
  z.strictObject({
    status: z.literal('unresolved'),
    reason: z.enum(['no_exact_title', 'ambiguous', 'empty_search']),
    /** BV ids of the results titled exactly as the card. */
    candidates: z.array(z.string()),
    distances: distancesSchema,
  }),
]);
export type CardResolution = z.infer<typeof cardResolutionSchema>;

/** Why a card was not looked up; kept in the row's error column. */
type SkipReason =
  'no_entity' | 'entity_disabled' | 'bilibili_off' | 'ytdlp_unavailable' | 'invalid_title';

// Search entries: only the fields a card is matched on.
const cardSearchSchema = z.looseObject({
  entries: z.array(
    z.looseObject({
      id: z.string().regex(YTDLP_VIDEO_ID),
      title: z.string(),
      uploader: z.string().nullish(),
    }),
  ),
});

/** One distinct video the search returned. */
interface SearchEntry {
  bvid: string;
  title: string;
  uploader: string | null;
}

interface CardJob {
  messageId: string;
  ordinal: number;
}

/** The distinct videos of a search. */
async function readSearch(exit: YtDlpExit): Promise<SearchEntry[]> {
  const entries = new Map<string, SearchEntry>();
  for (const { id, title, uploader } of parseYtDlpJson(exit.stdout, cardSearchSchema).entries) {
    const bvid = bvidOfYtDlpId(id);
    if (!entries.has(bvid)) entries.set(bvid, { bvid, title, uploader: uploader ?? null });
  }
  return [...entries.values()];
}

class CardResolverStoppedError extends Error {
  override name = 'CardResolverStoppedError';
}

/** Covers one card is compared with at most; each takes a yt-dlp run on its video. */
const COVER_CANDIDATES_MAX = 5;
const COVER_FILE = 'cover.';

function cacheKeyOf(title: string, cardHash: string | null): string {
  return crypto
    .createHash('sha256')
    .update(`${title}\n${cardHash ?? '-'}`)
    .digest('hex');
}

/**
 * The card's video: the one search result titled exactly as the card, or among several, the one
 * whose cover alone is nearest the card's preview within maxDistance.
 */
function decide(
  entries: readonly SearchEntry[],
  title: string,
  distances: Record<string, number>,
  maxDistance: number,
): CardResolution {
  const candidates = entries.filter((e) => e.title === title);
  const resolved = (c: SearchEntry, via: 'unique_title' | 'cover'): CardResolution => ({
    status: 'resolved',
    bvid: c.bvid,
    title,
    uploader: c.uploader,
    url: canonicalVideoUrl({ kind: 'video', bvid: c.bvid, aid: null, page: null, t: null }),
    via,
    distances,
  });
  const unresolved = (reason: 'no_exact_title' | 'ambiguous' | 'empty_search'): CardResolution => ({
    status: 'unresolved',
    reason,
    candidates: candidates.map((c) => c.bvid),
    distances,
  });
  if (entries.length === 0) return unresolved('empty_search');
  const [only, second] = candidates;
  if (only === undefined) return unresolved('no_exact_title');
  if (second === undefined) return resolved(only, 'unique_title');
  const ranked = Object.entries(distances).sort((a, b) => a[1] - b[1]);
  const [best, next] = ranked;
  if (best === undefined || best[1] > maxDistance || (next !== undefined && next[1] === best[1])) {
    return unresolved('ambiguous');
  }
  const winner = candidates.find((c) => c.bvid === best[0]);
  if (!winner) throw new Error(`Cover distance for ${best[0]}, which is no candidate`);
  return resolved(winner, 'cover');
}

/**
 * Resolves Bilibili mini-program cards to videos after their message is stored. A card names its
 * video by title only, so the title is searched through yt-dlp, and when several results carry
 * it, their covers are fetched and compared with the card's preview picture. One card at a time,
 * in arrival order; nothing waits for it except a turn about to deliver the message
 * (waitForMessages).
 */
export class BiliCardResolver {
  private readonly entities: EntityRepository;
  private readonly queue: CardJob[] = [];
  private readonly jobKeys = new Set<string>();
  private readonly tracker: MessageJobTracker;
  // Aborts the running preview fetch and yt-dlp run; the card stays pending for the next start.
  private readonly stopController = new AbortController();
  private running: Promise<void> | null = null;
  private stopped = false;

  constructor(
    private readonly opts: {
      handle: DatabaseHandle;
      runner: Pick<YtDlpRunner, 'run' | 'status'>;
      fetcher: SafeFetcher;
      cache: UrlCacheRepository;
      settings: AppSettingsService;
      clock: Clock;
      logger: Logger;
    },
  ) {
    this.entities = new EntityRepository(opts.handle);
    this.tracker = new MessageJobTracker(opts.clock);
  }

  enqueueMessage(messageId: string): void {
    if (this.stopped) return;
    const rows = this.opts.handle.db
      .select({ ordinal: messageMedia.ordinal })
      .from(messageMedia)
      .where(
        and(
          eq(messageMedia.messageId, messageId),
          eq(messageMedia.cardApp, 'bilibili'),
          eq(messageMedia.cardStatus, 'pending'),
        ),
      )
      .orderBy(asc(messageMedia.ordinal))
      .all();
    for (const row of rows) this.enqueueJob({ messageId, ordinal: row.ordinal });
    this.pump();
  }

  /** Resolves once every queued card of these messages is settled, or after timeoutMs. */
  waitForMessages(messageIds: readonly string[], timeoutMs: number): Promise<void> {
    return this.tracker.waitFor(messageIds, timeoutMs);
  }

  /**
   * Startup: pending cards of messages younger than cardRecoverMaxAgeSec are queued again; older
   * ones fail as expired, since their chat has moved on.
   */
  recoverPending(now: number): { requeued: number; expired: number } {
    const maxAgeMs = this.opts.settings.get().bilibili.cardRecoverMaxAgeSec * 1000;
    const rows = this.opts.handle.db
      .select({
        messageId: messageMedia.messageId,
        ordinal: messageMedia.ordinal,
        createdAt: messages.createdAt,
      })
      .from(messageMedia)
      .innerJoin(messages, eq(messages.id, messageMedia.messageId))
      .where(and(eq(messageMedia.cardApp, 'bilibili'), eq(messageMedia.cardStatus, 'pending')))
      .orderBy(asc(messages.createdAt), asc(messageMedia.ordinal))
      .all();
    let requeued = 0;
    let expired = 0;
    for (const row of rows) {
      const job = { messageId: row.messageId, ordinal: row.ordinal };
      if (now - row.createdAt < maxAgeMs) {
        if (this.enqueueJob(job)) requeued += 1;
      } else {
        this.settle(job, { cardStatus: 'failed', resultJson: null, error: 'expired' });
        expired += 1;
      }
    }
    this.pump();
    return { requeued, expired };
  }

  /** Aborts the card being resolved and leaves every unsettled card pending for the next start. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const job of this.queue.splice(0)) this.finishJob(job);
    this.stopController.abort(new CardResolverStoppedError('Card resolver stopped'));
    await this.running;
  }

  private enqueueJob(job: CardJob): boolean {
    if (this.stopped) return false;
    const key = `${job.messageId}:${job.ordinal}`;
    if (this.jobKeys.has(key)) return false;
    this.jobKeys.add(key);
    this.tracker.add(job.messageId);
    this.queue.push(job);
    return true;
  }

  private pump(): void {
    if (this.stopped || this.running) return;
    const job = this.queue.shift();
    if (!job) return;
    this.running = this.resolveCard(job)
      .catch((err: unknown) => {
        if (this.stopped) return;
        this.opts.logger.error(
          { err, messageId: job.messageId, ordinal: job.ordinal },
          'Resolving a Bilibili card failed',
        );
        try {
          this.settle(job, {
            cardStatus: 'failed',
            resultJson: null,
            error: errorText(err),
          });
        } catch (settleErr) {
          this.opts.logger.error(
            { err: settleErr, messageId: job.messageId, ordinal: job.ordinal },
            'Failed to mark a Bilibili card failed',
          );
        }
      })
      .finally(() => {
        this.running = null;
        this.finishJob(job);
        this.pump();
      });
  }

  private finishJob(job: CardJob): void {
    this.jobKeys.delete(`${job.messageId}:${job.ordinal}`);
    this.tracker.done(job.messageId);
  }

  private async resolveCard(job: CardJob): Promise<void> {
    const { handle, clock, logger } = this.opts;
    const row = handle.db
      .select({
        groupId: messageMedia.groupId,
        accountId: messageMedia.accountId,
        title: messageMedia.label,
        cardStatus: messageMedia.cardStatus,
        previewUrl: messageMedia.cardPreviewUrl,
      })
      .from(messageMedia)
      .where(and(eq(messageMedia.messageId, job.messageId), eq(messageMedia.ordinal, job.ordinal)))
      .get();
    // The message is gone, or another path settled the card.
    if (row?.cardStatus !== 'pending') return;
    const skip = this.skipReason(row.accountId, row.groupId);
    if (skip) {
      this.skip(job, skip);
      return;
    }
    if (row.title === null) {
      throw new Error(`Bilibili card ${job.messageId}#${job.ordinal} has no title`);
    }
    const title = row.title;
    // No video title holds a control character, and a NUL cannot go into yt-dlp's argv.
    if (hasControlCharacter(title)) {
      this.skip(job, 'invalid_title');
      return;
    }

    const cardHash = row.previewUrl === null ? null : await this.previewHash(job, row.previewUrl);
    if (this.stopped) return;
    const key = cacheKeyOf(title, cardHash);
    const cached = this.opts.cache.get('bili_card', key, cardResolutionSchema, clock.now());
    if (cached) {
      this.settleResolution(job, cached);
      return;
    }

    const s = this.opts.settings.get().bilibili;
    const res = await this.opts.runner.run(
      {
        args: searchArgs(title, SEARCH_MAX_RESULTS),
        mode: 'search',
        useLogin: false,
        timeoutMs: s.runTimeoutSec * 1000,
        signal: this.stopController.signal,
      },
      readSearch,
    );
    if (this.stopped) return;
    if (!res.ok) {
      // Not cached: the next message with the same card tries again.
      this.settle(job, { cardStatus: 'failed', resultJson: null, error: res.failure });
      logger.info(
        { messageId: job.messageId, ordinal: job.ordinal, failure: res.failure },
        'Bilibili card search failed',
      );
      return;
    }
    const distances = await this.coverDistances(
      res.value.filter((e) => e.title === title),
      cardHash,
    );
    if (this.stopped) return;
    const resolution = decide(res.value, title, distances, s.cardCoverMaxDistance);
    // Only a found video is kept: one posted a moment ago may not be listed yet, and a cover may
    // be readable the next time.
    if (resolution.status === 'resolved') {
      const now = clock.now();
      this.opts.cache.put('bili_card', key, resolution, now + s.cardCacheHours * 3_600_000, now);
    }
    this.settleResolution(job, resolution);
  }

  private skip(job: CardJob, reason: SkipReason): void {
    this.settle(job, { cardStatus: 'skipped', resultJson: null, error: reason });
    this.opts.logger.info(
      { messageId: job.messageId, ordinal: job.ordinal, skip: reason },
      'Skipped a Bilibili card',
    );
  }

  private skipReason(accountId: string | null, groupId: string): SkipReason | null {
    const entity = accountId === null ? undefined : this.entities.findByView(accountId, groupId);
    if (!entity) return 'no_entity';
    if (!entity.enabled) return 'entity_disabled';
    const persona = this.opts.handle.db
      .select({ capabilitiesJson: personas.capabilitiesJson })
      .from(personas)
      .where(eq(personas.id, entity.personaId))
      .get();
    if (!persona) throw new Error(`Persona ${entity.personaId} is missing`);
    const capabilities = parsePersonaCapabilities(persona.capabilitiesJson);
    if (!capabilities.bilibiliEnabled) return 'bilibili_off';
    if (!this.opts.runner.status().available) return 'ytdlp_unavailable';
    return null;
  }

  /** The preview's dHash; null when it cannot be fetched or decoded, and the search goes on. */
  private async previewHash(job: CardJob, url: string): Promise<string | null> {
    const { fetchUrl, bilibili, media } = this.opts.settings.get();
    try {
      const res = await this.opts.fetcher.fetch({
        url,
        accept: 'image',
        limits: {
          timeoutMs: fetchUrl.timeoutSec * 1000,
          maxBytes: bilibili.cardPreviewMaxBytes,
          maxRedirects: fetchUrl.maxRedirects,
          allowedPorts: fetchUrl.allowedPorts,
        },
        userAgent: fetchUrl.userAgent,
        signal: this.stopController.signal,
        // The app requests no Bilibili host itself but the short-link ones.
        checkHost: (target) => (isBilibiliHost(target.hostname) ? 'refuse' : 'allow'),
        onRedirect: (target) => (isBilibiliHost(target.hostname) ? 'refuse' : 'follow'),
      });
      if (res.kind !== 'body') throw new Error('The preview fetch got a redirect back');
      return (await visualSignature(res.body, imageLimits(media))).dhashHex;
    } catch (err) {
      if (this.stopped) return null;
      this.opts.logger.info(
        {
          messageId: job.messageId,
          ordinal: job.ordinal,
          reason: err instanceof SafeFetchError ? err.reason : String(err),
        },
        'Bilibili card preview could not be read',
      );
      return null;
    }
  }

  /**
   * BV id → dHash bits between the card's preview and that video's cover, for the videos whose
   * cover could be read. Empty when one candidate needs no comparison or the card has no hash.
   */
  private async coverDistances(
    candidates: readonly SearchEntry[],
    cardHash: string | null,
  ): Promise<Record<string, number>> {
    const distances: Record<string, number> = {};
    if (cardHash === null || candidates.length < 2) return distances;
    const s = this.opts.settings.get().bilibili;
    for (const { bvid } of candidates.slice(0, COVER_CANDIDATES_MAX)) {
      const res = await this.opts.runner.run(
        {
          args: [
            '--no-playlist',
            '--skip-download',
            '--write-thumbnail',
            '-o',
            `thumbnail:${COVER_FILE}%(ext)s`,
            canonicalVideoUrl({ kind: 'video', bvid, aid: null, page: null, t: null }),
          ],
          mode: 'video',
          useLogin: false,
          timeoutMs: s.runTimeoutSec * 1000,
          signal: this.stopController.signal,
        },
        (exit) => this.coverHash(exit.dir, bvid),
      );
      if (this.stopped) return distances;
      if (res.ok && res.value !== null) distances[bvid] = hammingHex(cardHash, res.value);
    }
    return distances;
  }

  /** The dHash of the cover yt-dlp wrote; null when it is missing, too large or unreadable. */
  private async coverHash(dir: string, bvid: string): Promise<string | null> {
    const { bilibili, media } = this.opts.settings.get();
    const name = (await fsp.readdir(dir)).find((f) => f.startsWith(COVER_FILE));
    if (name === undefined) return null;
    try {
      const file = path.join(dir, name);
      const { size } = await fsp.stat(file);
      // Covers are bounded like previews, so no cover is read whole into memory past that.
      if (size > bilibili.cardPreviewMaxBytes) {
        this.opts.logger.info({ bvid, size }, 'Bilibili cover is too large');
        return null;
      }
      return (await visualSignature(await fsp.readFile(file), imageLimits(media))).dhashHex;
    } catch (err) {
      this.opts.logger.info({ err, bvid }, 'Bilibili cover could not be read');
      return null;
    }
  }

  private settleResolution(job: CardJob, resolution: CardResolution): void {
    this.settle(job, {
      cardStatus: resolution.status,
      resultJson: JSON.stringify(resolution),
      error: null,
    });
  }

  /** A terminal card status; the preview URL goes with it. Only a pending card changes. */
  private settle(
    job: CardJob,
    patch: {
      cardStatus: Exclude<CardStatus, 'pending'>;
      resultJson: string | null;
      error: string | null;
    },
  ): void {
    this.opts.handle.db
      .update(messageMedia)
      .set({
        cardStatus: patch.cardStatus,
        cardResultJson: patch.resultJson,
        cardPreviewUrl: null,
        error: patch.error,
        updatedAt: this.opts.clock.now(),
      })
      .where(
        and(
          eq(messageMedia.messageId, job.messageId),
          eq(messageMedia.ordinal, job.ordinal),
          eq(messageMedia.cardStatus, 'pending'),
        ),
      )
      .run();
  }
}
