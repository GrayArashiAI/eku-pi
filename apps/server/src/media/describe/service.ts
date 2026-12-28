import {
  type DescribeInputForm,
  effectivePricing,
  type MediaClass,
  type ModelCategory,
  type ModelFallbackStep,
  modelCategorySchema,
  type ProviderKind,
} from '@eku-pi/shared';
import { and, desc, eq, gte, inArray, isNotNull } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { AlertSink } from '../../db/alerts.js';
import type { DatabaseHandle } from '../../db/database.js';
import { EntityRepository, type EntityRow } from '../../db/entities.js';
import {
  entities,
  mediaItems,
  mediaPendingUpdates,
  messageMedia,
  messages,
} from '../../db/schema.js';
import type { DescriptionWaiter } from '../../judgment/media.js';
import { effectiveVisionMode } from '../../pi/provider-registration.js';
import {
  classifyProviderError,
  type KeyPool,
  type ResolvedStep,
} from '../../providers/key-pool.js';
import { type RoleRotation, readRoleSteps, roleChain } from '../../providers/role-chain.js';
import { filterUsableSteps, type UsableStep } from '../../providers/usable-steps.js';
import type { AppSettingsService } from '../../settings/app-settings.js';
import { untilAborted } from '../../util/abort.js';
import type { Clock } from '../../util/clock.js';
import { errorText } from '../../util/error-text.js';
import { imageLimits, isImageError, viewImage } from '../image-ops.js';
import { ANIMATION_FPS, type MediaFiles } from '../media-files.js';
import { describeStatusSchema, MediaItemRepository, type MediaItemRow } from '../repository.js';
import type { VideoTranscoder } from '../transcoder.js';
import type { MediaIngestService } from '../types.js';
import {
  findAutoTwin,
  loadManualCandidates,
  loadStickerCandidates,
  matchSticker,
  nearestDescribed,
  visualMatchConfig,
  visualSigOf,
} from '../visual-match.js';
import {
  type DescribeAttempt,
  type DescribeLogFinish,
  MediaDescribeLogRepository,
} from './log-repository.js';
import { parseAnswer, parsePictureDescription, parseVideoDescription } from './parse.js';
import { ANIMATION_PROMPT, askPrompt, PICTURE_PROMPT, VIDEO_PROMPT } from './prompts.js';
import {
  type DescribeReply,
  type DescribeRequest,
  DescribeTimeoutError,
  type DescribeTransport,
} from './types.js';

export type AskResult =
  | { ok: true; answer: string }
  | {
      ok: false;
      reason: 'evicted' | 'processing' | 'unsupported' | 'too_long' | 'unavailable' | 'timeout';
    };

type JobDemand = 'reply' | 'judgment' | 'background';

const PRIORITY: Readonly<Record<JobDemand, number>> = { reply: 0, judgment: 1, background: 2 };

interface Job {
  contentId: string;
  demand: JobDemand;
  /** The entity whose model group describes it: the first to demand it, or the replying one. */
  entityId: string;
  /** FIFO within a priority: when the job entered its current priority or the queue. */
  order: number;
  state: 'transcoding' | 'queued' | 'running';
  abort: AbortController;
  done: Promise<void>;
  settle: () => void;
}

interface Chain {
  /** In the order they are tried. */
  usable: UsableStep[];
  rotation: RoleRotation | null;
  /** target() of the first usable step in the group's own order, whatever step is tried first. */
  head: string;
  /** Targets of the steps the group lists before the head, which are unusable now. */
  aboveHead: ReadonlySet<string>;
}

export type DescribeAgainResult = 'queued' | 'described' | 'unavailable' | 'no_entity' | 'no_model';

interface MediaInput {
  form: DescribeInputForm;
  mimeType: string;
  data: Buffer;
  fps: number | null;
}

type AttemptRequest = Pick<
  DescribeRequest,
  'form' | 'mimeType' | 'data' | 'fps' | 'prompt' | 'schema'
>;

const DESCRIBABLE_KINDS: ReadonlySet<string> = new Set(['image', 'gif', 'video']);

/** Still pictures the describer takes as they are; anything else goes as a JPEG view. */
const DIRECT_PICTURE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
]);

const pendingDemandSchema = z.enum(['reply', 'background']);

/** 'providerId/modelId@level': which step, at which thinking level, wrote or would write it. */
export function stepTarget(step: ResolvedStep): string {
  return configuredTarget(step.step);
}

function configuredTarget(step: ModelFallbackStep): string {
  return `${step.providerId}/${step.modelId}@${step.thinkingLevel ?? 'default'}`;
}

/**
 * Describes received pictures and videos with the `media_describe` steps of the entity's model
 * group, and answers inspect questions with them. Jobs are queued per content by demand (reply
 * before judgment before background), up to describeConcurrency at a time; a video waits for its
 * transcode outside the slots.
 */
export class MediaDescriptionService {
  private readonly items: MediaItemRepository;
  private readonly entities: EntityRepository;
  private readonly logs: MediaDescribeLogRepository;
  private readonly jobs = new Map<string, Job>();
  private readonly queue: Job[] = [];
  private readonly running = new Set<Promise<void>>();
  /** MODEL_STEP_UNUSABLE alerts already raised; the service lives as long as the process. */
  private readonly alerted = new Set<string>();
  private readonly stopController = new AbortController();
  private active = 0;
  private nextOrder = 0;
  /** A failure streak is alerted once; the next success ends it. */
  private failing = false;
  private stopped = false;

  constructor(
    private readonly opts: {
      handle: DatabaseHandle;
      keyPool: KeyPool;
      files: MediaFiles;
      transcoder: VideoTranscoder;
      transports: readonly DescribeTransport[];
      downloads: Pick<MediaIngestService, 'waitForMessages'>;
      settings: AppSettingsService;
      alerts: AlertSink;
      clock: Clock;
      logger: Logger;
    },
  ) {
    this.items = new MediaItemRepository(opts.handle);
    this.entities = new EntityRepository(opts.handle);
    this.logs = new MediaDescribeLogRepository(opts.handle);
  }

  /**
   * A stored attachment of a message: a new item is described in the background, and an item
   * seen again is described again when it has not been yet, when its failure is old enough to
   * retry, or when a head that ranks above its describing step has been configured since. A chat
   * whose entity is disabled describes nothing, since nobody would read it.
   */
  noteStored(input: { contentId: string; messageId: string; created: boolean }): void {
    if (this.stopped) return;
    try {
      const message = this.opts.handle.db
        .select({ accountId: messages.accountId, groupId: messages.groupId })
        .from(messages)
        .where(eq(messages.id, input.messageId))
        .get();
      if (!message?.accountId) return;
      const entity = this.entities.findByView(message.accountId, message.groupId);
      const item = this.items.get(input.contentId);
      if (!entity?.enabled || !item) return;
      if (this.needsDescription(item, entity)) this.enqueue(item, 'background', entity.id);
    } catch (err) {
      this.opts.logger.error({ err, ...input }, 'Failed to queue a media description');
    }
  }

  /**
   * Describes an item the entity's running turn opened itself, with the demand of a reply, and
   * waits for it: at most `timeoutMs`, or until `signal` aborts, which rejects with its reason.
   * The job goes on after either. An item that has a description, or cannot get one, is not
   * waited for.
   */
  async describeOpened(
    contentId: string,
    entityId: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.stopped || timeoutMs <= 0) return;
    const item = this.items.get(contentId);
    const entity = this.entities.get(entityId);
    if (!item || !entity || item.describeStatus === 'ok') return;
    if (!this.jobs.has(contentId) && !this.needsDescription(item, entity)) return;
    const { done } = this.enqueue(item, 'reply', entity.id);
    const settled = new Promise<void>((resolve) => {
      const timer = this.opts.clock.setTimeout(resolve, timeoutMs);
      void done.then(() => {
        timer.cancel();
        resolve();
      });
    });
    await untilAborted(settled, signal);
  }

  /** A DescriptionWaiter whose waits raise the jobs they wait for to `demand`. */
  waiter(demand: 'reply' | 'judgment'): DescriptionWaiter {
    return {
      waitForDescriptions: (messageIds, timeoutMs) => this.waitFor(messageIds, timeoutMs, demand),
    };
  }

  /**
   * Owner text that undescribed items showed in place of a description is gone (a manual
   * description cleared, a sticker deleted). The analysed, undescribed source items `uncovered`
   * selects are described in the background when they now need it, each with the newest enabled
   * entity that received it; nothing else would queue them before they arrive again.
   */
  requeueUncovered(uncovered: (item: MediaItemRow) => boolean): number {
    if (this.stopped) return 0;
    const rows = this.opts.handle.db
      .select()
      .from(mediaItems)
      .where(
        and(
          eq(mediaItems.origin, 'source'),
          isNotNull(mediaItems.analyzedAt),
          inArray(mediaItems.describeStatus, ['none', 'failed']),
          inArray(mediaItems.mediaKind, [...DESCRIBABLE_KINDS]),
        ),
      )
      .orderBy(mediaItems.createdAt, mediaItems.contentId)
      .all();
    let queued = 0;
    for (const item of rows) {
      if (this.jobs.has(item.contentId) || !uncovered(item)) continue;
      const entity = this.newestEnabledEntityOf(item.contentId);
      if (!entity || !this.needsDescription(item, entity)) continue;
      this.enqueue(item, 'background', entity.id);
      queued += 1;
    }
    return queued;
  }

  /**
   * The owner's request to describe a library item that has no description: queued in the
   * background at once, even while its last failure is within the retry interval, with the newest
   * enabled entity that received it.
   */
  describeAgain(contentId: string): DescribeAgainResult {
    const item = this.items.get(contentId);
    if (!item || !DESCRIBABLE_KINDS.has(item.mediaKind) || item.origin !== 'source') {
      throw new Error(`Media ${contentId} is not a received picture or video`);
    }
    if (item.describeStatus === 'ok' || this.ownerDescription(item) !== null) return 'described';
    if (
      this.stopped ||
      item.describeStatus === 'unsupported' ||
      item.analyzedAt === null ||
      !this.hasFile(item)
    ) {
      return 'unavailable';
    }
    if (this.jobs.has(contentId)) return 'queued';
    const entity = this.newestEnabledEntityOf(contentId);
    if (!entity) return 'no_entity';
    if (this.chain(entity) === null) return 'no_model';
    this.enqueue(item, 'background', entity.id);
    return 'queued';
  }

  /**
   * An inspect question to the describer: not cached, not capped and outside the queue. One
   * deadline of inspectTimeoutMs covers the transcode it may wait for, the reading of the input
   * and every step tried.
   */
  async ask(input: {
    contentId: string;
    entityId: string;
    groupId: string;
    question: string;
    signal: AbortSignal;
  }): Promise<AskResult> {
    const { clock } = this.opts;
    const media = this.opts.settings.get().media;
    const item = this.items.get(input.contentId);
    if (!item) return { ok: false, reason: 'evicted' };
    if (!DESCRIBABLE_KINDS.has(item.mediaKind)) {
      throw new Error(`Media ${item.contentId} is ${item.mediaKind}, which cannot be inspected`);
    }
    const unsupported = this.unsupportedReason(item);
    if (unsupported !== null) return { ok: false, reason: unsupported };
    const entity = this.entities.get(input.entityId);
    if (!entity) throw new Error(`Entity ${input.entityId} not found`);
    const chain = this.chain(entity);
    if (chain === null) return { ok: false, reason: 'unavailable' };

    const expiry = new AbortController();
    const timer = clock.setTimeout(() => {
      expiry.abort(new DescribeTimeoutError(media.inspectTimeoutMs));
    }, media.inspectTimeoutMs);
    const signal = AbortSignal.any([input.signal, this.stopController.signal, expiry.signal]);
    try {
      // A transcode that failed is not started again within the retry interval; the video then
      // has nothing describable and reads as unsupported below.
      if (item.mediaKind === 'video' && this.opts.transcoder.transcodeDue(item)) {
        let cache: Awaited<ReturnType<VideoTranscoder['ensure']>>;
        try {
          // The transcode goes on when the deadline comes first; a later question finds it.
          cache = await untilAborted(this.opts.transcoder.ensure(item.contentId), signal);
        } catch (err) {
          input.signal.throwIfAborted();
          if (expiry.signal.aborted) return { ok: false, reason: 'processing' };
          if (this.stopped) return { ok: false, reason: 'unavailable' };
          throw err;
        }
        if (cache === null) {
          const after = this.items.get(item.contentId);
          return { ok: false, reason: (after && this.unsupportedReason(after)) ?? 'unsupported' };
        }
      }
      const current = this.items.get(item.contentId);
      if (!current) return { ok: false, reason: 'evicted' };
      let mediaInput: MediaInput | null;
      try {
        // Building an animation's renditions or a view image counts against the deadline too;
        // a build the deadline cuts short goes on, and a later question finds it.
        mediaInput = await untilAborted(this.readInput(current), signal);
      } catch (err) {
        input.signal.throwIfAborted();
        if (expiry.signal.aborted) return { ok: false, reason: 'timeout' };
        if (this.stopped) return { ok: false, reason: 'unavailable' };
        throw err;
      }
      if (mediaInput === null) {
        if (!this.hasFile(current)) return { ok: false, reason: 'evicted' };
        // Not analysed yet (ffmpeg missing): the video is not known to be broken, only not ready.
        const unanalysedVideo = current.mediaKind === 'video' && current.analyzedAt === null;
        return { ok: false, reason: unanalysedVideo ? 'processing' : 'unsupported' };
      }
      const request: AttemptRequest = {
        ...mediaInput,
        prompt: askPrompt({
          form: mediaInput.form,
          ownerNote: this.ownerDescription(current),
          question: input.question,
        }),
        schema: null,
      };
      const logId = this.logs.start({
        contentId: current.contentId,
        demand: 'inspect',
        mediaClass: current.mediaKind === 'video' ? 'video' : 'picture',
        inputForm: mediaInput.form,
        question: input.question,
        createdAt: clock.now(),
      });
      const outcome = await this.callChain({
        chain,
        entity,
        groupId: input.groupId,
        request,
        signal,
        parse: parseAnswer,
        // The deadline ends the attempt that is running, without blaming its step.
        timeoutMs: null,
      });
      if (outcome.ok) {
        this.logs.finish(logId, { ...outcome.finish, answer: outcome.value });
        return { ok: true, answer: outcome.value };
      }
      const interrupted = input.signal.aborted || this.stopped;
      const timedOut = !interrupted && (expiry.signal.aborted || outcome.timedOut);
      this.logs.finish(logId, {
        ...outcome.finish,
        outcome: interrupted ? 'interrupted' : timedOut ? 'timeout' : 'failed',
        error: errorText(expiry.signal.aborted ? expiry.signal.reason : outcome.error),
      });
      input.signal.throwIfAborted();
      return { ok: false, reason: timedOut ? 'timeout' : 'unavailable' };
    } finally {
      timer.cancel();
    }
  }

  /**
   * Startup: describes again what a pending media update of an enabled entity waits for, with
   * the demand it was recorded with, and recent items never described, in the background, with
   * the newest enabled entity that received them. Runs again once the videos left unanalysed
   * have been analysed; a content that already has a job keeps it.
   */
  recover(now: number): { requeued: number } {
    if (this.stopped) return { requeued: 0 };
    const queued = new Set<string>();
    const pending = this.opts.handle.db
      .select()
      .from(mediaPendingUpdates)
      .orderBy(mediaPendingUpdates.createdAt)
      .all();
    for (const row of pending) {
      const item = this.items.get(row.contentId);
      const entity = this.entities.get(row.entityId);
      if (!item || !entity?.enabled || !this.needsDescription(item, entity)) continue;
      const fresh = !this.jobs.has(item.contentId);
      this.enqueue(item, pendingDemandSchema.parse(row.demand), entity.id);
      if (fresh) queued.add(item.contentId);
    }
    const since = now - this.opts.settings.get().media.describeRecoverMaxAgeSec * 1000;
    const recent = this.opts.handle.db
      .select()
      .from(mediaItems)
      .where(
        and(
          eq(mediaItems.origin, 'source'),
          eq(mediaItems.describeStatus, 'none'),
          inArray(mediaItems.mediaKind, [...DESCRIBABLE_KINDS]),
          gte(mediaItems.createdAt, since),
        ),
      )
      .orderBy(mediaItems.createdAt, mediaItems.contentId)
      .all();
    for (const item of recent) {
      if (this.jobs.has(item.contentId)) continue;
      const entity = this.newestEnabledEntityOf(item.contentId);
      if (!entity || !this.needsDescription(item, entity)) continue;
      this.enqueue(item, 'background', entity.id);
      queued.add(item.contentId);
    }
    return { requeued: queued.size };
  }

  /** Drops queued jobs and aborts running ones; their logs end as interrupted. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.stopController.abort(new Error('Media describer stopped'));
    this.queue.length = 0;
    for (const job of [...this.jobs.values()]) {
      if (job.state === 'running') job.abort.abort(new Error('Media describer stopped'));
      else this.end(job);
    }
    await Promise.allSettled([...this.running]);
  }

  /** Resolves once no job is queued, transcoding or running, including jobs queued meanwhile. */
  async idle(): Promise<void> {
    while (this.jobs.size > 0) await Promise.allSettled([...this.jobs.values()].map((j) => j.done));
  }

  private async waitFor(
    messageIds: readonly string[],
    timeoutMs: number,
    demand: 'reply' | 'judgment',
  ): Promise<void> {
    const { clock } = this.opts;
    try {
      const deadline = clock.now() + timeoutMs;
      await this.opts.downloads.waitForMessages(messageIds, timeoutMs);
      if (this.stopped) return;
      const jobs = this.demandMessages(messageIds, demand);
      const remaining = deadline - clock.now();
      if (jobs.length === 0 || remaining <= 0) return;
      await new Promise<void>((resolve) => {
        const timer = clock.setTimeout(resolve, remaining);
        void Promise.all(jobs.map((j) => j.done)).then(() => {
          timer.cancel();
          resolve();
        });
      });
    } catch (err) {
      // A wait only delays rendering; the caller renders what is there.
      this.opts.logger.error({ err, demand }, 'Failed to wait for media descriptions');
    }
  }

  /**
   * Queues or raises the describable attachments of these messages that have no description;
   * returns their jobs. A described item renders its description now, so a re-describe of it
   * stays in the background and is not waited for.
   */
  private demandMessages(messageIds: readonly string[], demand: JobDemand): Job[] {
    if (messageIds.length === 0) return [];
    const rows = this.opts.handle.db
      .select({
        contentId: messageMedia.contentId,
        accountId: messages.accountId,
        groupId: messages.groupId,
      })
      .from(messageMedia)
      .innerJoin(messages, eq(messages.id, messageMedia.messageId))
      .where(
        and(
          inArray(messageMedia.messageId, [...new Set(messageIds)]),
          eq(messageMedia.status, 'ok'),
          inArray(messageMedia.kind, [...DESCRIBABLE_KINDS]),
          isNotNull(messageMedia.contentId),
        ),
      )
      .all();
    const jobs = new Map<string, Job>();
    for (const row of rows) {
      if (row.contentId === null || row.accountId === null || jobs.has(row.contentId)) continue;
      const entity = this.entities.findByView(row.accountId, row.groupId);
      const item = this.items.get(row.contentId);
      if (!entity?.enabled || !item || item.describeStatus === 'ok') continue;
      if (!this.jobs.has(item.contentId) && !this.needsDescription(item, entity)) continue;
      jobs.set(item.contentId, this.enqueue(item, demand, entity.id));
    }
    return [...jobs.values()];
  }

  /**
   * Whether a describe job would call a model for the item now: an analysed, stored source
   * picture or video with no owner description (its own manual one, a near-identical item's, or
   * a sticker match) that is undescribed, failed long enough ago, or described by another head.
   * Until its analysis, a video has no describable file, so startup recovery queues it once the
   * analysis has run.
   */
  private needsDescription(item: MediaItemRow, entity: EntityRow): boolean {
    if (!DESCRIBABLE_KINDS.has(item.mediaKind) || item.origin !== 'source') return false;
    if (item.analyzedAt === null) return false;
    if (!this.statusWantsDescription(item, entity)) return false;
    return this.hasFile(item) && this.ownerDescription(item) === null;
  }

  private statusWantsDescription(item: MediaItemRow, entity: EntityRow): boolean {
    switch (describeStatusSchema.parse(item.describeStatus)) {
      case 'none':
        return true;
      case 'unsupported':
        return false;
      case 'failed': {
        if (item.describeFailedAt === null) return true;
        const retryMs = this.opts.settings.get().media.describeFailedRetrySec * 1000;
        return this.opts.clock.now() - item.describeFailedAt >= retryMs;
      }
      case 'ok':
        return this.isRedescribe(item, this.chain(entity));
    }
  }

  /**
   * A described item that the current head ranks above: the head neither wrote its description
   * nor was tried on it, and the step that wrote it is not one the group lists before the head.
   * A head that moved down the chain because the steps before it became unusable (deprecated,
   * deleted, provider disabled, key missing) is only standing in for them, so their descriptions
   * stay. A step the group no longer lists ranks below any head.
   */
  private isRedescribe(item: MediaItemRow, chain: Chain | null): boolean {
    if (chain === null || chain.head === item.describedStep) return false;
    if (item.describedStep !== null && chain.aboveHead.has(item.describedStep)) return false;
    return !this.items.describeHeads(item).includes(chain.head);
  }

  private hasFile(item: MediaItemRow): boolean {
    return item.filePath !== null || this.opts.files.linked(item.contentId, 'video_cache') !== null;
  }

  /**
   * The owner's text for the item: its manual description, then (pictures) a near-identical
   * item's manual description, then a sticker match. Matched at the time of asking, like the
   * rendering does.
   */
  private ownerDescription(item: MediaItemRow): string | null {
    if (item.manualDescription !== null) return item.manualDescription;
    if (item.mediaKind !== 'image' && item.mediaKind !== 'gif') return null;
    const cfg = visualMatchConfig(this.opts.settings.get().media);
    const sig = { contentId: item.contentId, ...visualSigOf(item) };
    const manual = nearestDescribed(sig, loadManualCandidates(this.opts.handle), cfg);
    if (manual) return manual.text;
    return matchSticker(sig, loadStickerCandidates(this.opts.handle), cfg)?.description ?? null;
  }

  private unsupportedReason(item: MediaItemRow): 'too_long' | 'unsupported' | null {
    if (item.describeStatus !== 'unsupported') return null;
    return item.analysisError === 'too_long' ? 'too_long' : 'unsupported';
  }

  private enqueue(item: MediaItemRow, demand: JobDemand, entityId: string): Job {
    const existing = this.jobs.get(item.contentId);
    if (existing) {
      if (PRIORITY[demand] < PRIORITY[existing.demand]) {
        existing.demand = demand;
        existing.order = this.nextOrder++;
      }
      if (demand === 'reply') existing.entityId = entityId;
      return existing;
    }
    let settle!: () => void;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const job: Job = {
      contentId: item.contentId,
      demand,
      entityId,
      order: this.nextOrder++,
      state: 'queued',
      abort: new AbortController(),
      done,
      settle,
    };
    this.jobs.set(item.contentId, job);
    if (item.mediaKind === 'video' && this.opts.transcoder.needsTranscode(item)) {
      // The transcode runs outside the describe slots, so it never holds one a reply needs.
      job.state = 'transcoding';
      void this.opts.transcoder.ensure(item.contentId).then((cache) => {
        if (this.jobs.get(job.contentId) !== job || this.stopped) return;
        if (cache === null) {
          this.end(job);
          return;
        }
        job.state = 'queued';
        job.order = this.nextOrder++;
        this.queue.push(job);
        this.pump();
      });
      return job;
    }
    this.queue.push(job);
    this.pump();
    return job;
  }

  private end(job: Job): void {
    if (this.jobs.get(job.contentId) === job) this.jobs.delete(job.contentId);
    job.settle();
  }

  private pump(): void {
    const limit = this.opts.settings.get().media.describeConcurrency;
    while (!this.stopped && this.active < limit && this.queue.length > 0) {
      let best = 0;
      this.queue.forEach((job, i) => {
        const current = this.queue[best];
        if (
          current &&
          (PRIORITY[job.demand] < PRIORITY[current.demand] ||
            (PRIORITY[job.demand] === PRIORITY[current.demand] && job.order < current.order))
        ) {
          best = i;
        }
      });
      const [job] = this.queue.splice(best, 1);
      if (!job) break;
      job.state = 'running';
      this.active += 1;
      const run: Promise<void> = this.run(job)
        .catch((err: unknown) => {
          this.opts.logger.error({ err, contentId: job.contentId }, 'Media describe job failed');
        })
        .then(() => {
          this.active -= 1;
          this.running.delete(run);
          this.end(job);
          this.pump();
        });
      this.running.add(run);
    }
  }

  private async run(job: Job): Promise<void> {
    const { clock, settings } = this.opts;
    const item = this.items.get(job.contentId);
    const entity = this.entities.get(job.entityId);
    if (!item || !entity || item.describeStatus === 'unsupported') return;
    if (this.ownerDescription(item) !== null) return;
    let chain: Chain | null = null;
    const isPicture = item.mediaKind === 'image' || item.mediaKind === 'gif';
    if (item.describeStatus === 'ok') {
      chain = this.chain(entity);
      // Described meanwhile, by this head or one already tried.
      if (!this.isRedescribe(item, chain)) return;
    } else if (isPicture) {
      const twin = findAutoTwin(this.opts.handle, item, visualMatchConfig(settings.get().media));
      if (twin !== null) {
        this.items.copyAutoDescription(item.contentId, twin, clock.now());
        return;
      }
    }
    const mediaClass: MediaClass = isPicture ? 'picture' : 'video';
    chain ??= this.chain(entity);
    if (chain === null) return;
    const { head } = chain;
    const mediaInput = await this.readInput(item);
    if (mediaInput === null || job.abort.signal.aborted) return;

    const request: AttemptRequest = {
      ...mediaInput,
      prompt:
        mediaInput.form === 'video'
          ? VIDEO_PROMPT
          : mediaInput.form === 'animation'
            ? ANIMATION_PROMPT
            : PICTURE_PROMPT,
      schema: mediaInput.form === 'video' ? 'video' : 'picture',
    };
    const logId = this.logs.start({
      contentId: item.contentId,
      demand: job.demand,
      mediaClass,
      inputForm: mediaInput.form,
      question: null,
      createdAt: clock.now(),
    });
    const media = settings.get().media;
    const outcome = await this.callChain({
      chain,
      entity,
      groupId: entity.groupId,
      request,
      signal: job.abort.signal,
      parse: (text) =>
        mediaInput.form === 'video'
          ? { kind: null, ...parseVideoDescription(text) }
          : parsePictureDescription(text),
      timeoutMs: isPicture ? media.describeImageTimeoutMs : media.describeVideoTimeoutMs,
    });
    const now = clock.now();
    if (outcome.ok) {
      const { value, finish, used } = outcome;
      this.opts.handle.db.transaction(() => {
        this.items.markDescribed(
          item.contentId,
          {
            kind: value.kind,
            description: value.description,
            ocrText: value.text,
            describedStep: stepTarget(used),
            head,
          },
          now,
        );
        this.logs.finish(logId, finish);
      });
      this.failing = false;
      return;
    }
    if (job.abort.signal.aborted) {
      // Stopped: the item keeps its state, and startup describes it again.
      this.logs.finish(logId, { ...outcome.finish, outcome: 'interrupted' });
      return;
    }
    const error = errorText(outcome.error);
    this.opts.handle.db.transaction(() => {
      this.items.markDescribeFailed(item.contentId, error, now);
      this.items.addHead(item.contentId, head);
      this.logs.finish(logId, {
        ...outcome.finish,
        outcome: outcome.timedOut ? 'timeout' : 'failed',
        error,
      });
    });
    if (!this.failing) {
      this.failing = true;
      this.opts.alerts.record({
        code: 'MEDIA_DESCRIBE_UNAVAILABLE',
        severity: 'warn',
        source: 'media:describe',
        title: '图片或视频描述失败，之后的也可能看不了',
        detail: { contentId: item.contentId, entityId: entity.id, error },
        now,
      });
    }
  }

  /**
   * Runs the chain through the key pool: one attempt per step, each limited to `timeoutMs`
   * (null: only by `signal`), stopping at a timeout. The finish fields describe the step that
   * answered or the last one tried.
   */
  private async callChain<T>(o: {
    chain: Chain;
    entity: EntityRow;
    groupId: string;
    request: AttemptRequest;
    signal: AbortSignal;
    parse: (text: string) => T;
    timeoutMs: number | null;
  }): Promise<
    | { ok: true; value: T; used: UsableStep; finish: DescribeLogFinish }
    | { ok: false; error: unknown; timedOut: boolean; finish: DescribeLogFinish }
  > {
    const { clock, keyPool } = this.opts;
    const byStep = new Map(o.chain.usable.map((u) => [u.step, u]));
    const attempts: DescribeAttempt[] = [];
    const startedAt = clock.now();
    let last: UsableStep | null = null;
    let reply: DescribeReply | null = null;
    const finish = (outcome: DescribeLogFinish['outcome']): DescribeLogFinish => ({
      outcome,
      providerId: last?.provider.id ?? null,
      modelId: last?.step.modelId ?? null,
      thinkingLevel: last?.step.thinkingLevel ?? null,
      durationMs: Math.max(0, clock.now() - startedAt),
      inputTokens: reply?.inputTokens ?? null,
      outputTokens: reply?.outputTokens ?? null,
      mediaTokens: reply?.mediaTokens ?? null,
      attempts,
      answer: null,
      error: null,
    });
    try {
      const result = await keyPool.executeWithFallback(
        {
          role: 'media_describe',
          entityId: o.entity.id,
          groupId: o.groupId,
          steps: o.chain.usable.map((u) => u.step),
          rotation: o.chain.rotation,
          stopOnTimeout: true,
          quiet: true,
          signal: o.signal,
        },
        async (resolved) => {
          const step = byStep.get(resolved.step);
          if (!step) throw new Error(`Describe step ${stepTarget(resolved)} was not filtered`);
          last = step;
          const answered = await this.attempt(
            step,
            o.request,
            o.signal,
            attempts,
            o.parse,
            o.timeoutMs,
          );
          reply = answered.reply;
          const pricing = effectivePricing(step.model);
          return {
            value: answered.value,
            usage: {
              inputTokens: answered.reply.inputTokens,
              outputTokens: answered.reply.outputTokens,
              estimatedCostUsd:
                (answered.reply.inputTokens * (pricing.inputPerMillionUsd ?? 0) +
                  answered.reply.outputTokens * (pricing.outputPerMillionUsd ?? 0)) /
                1_000_000,
            },
          };
        },
      );
      const used = byStep.get(result.usedStep.step);
      if (!used) throw new Error(`Describe step ${stepTarget(result.usedStep)} was not filtered`);
      last = used;
      return { ok: true, value: result.value, used, finish: finish('ok') };
    } catch (err) {
      return {
        ok: false,
        error: err,
        timedOut: err instanceof DescribeTimeoutError,
        finish: finish('failed'),
      };
    }
  }

  /** One step: the request, its own time limit, and the parse; recorded before it returns. */
  private async attempt<T>(
    step: UsableStep,
    request: AttemptRequest,
    signal: AbortSignal,
    attempts: DescribeAttempt[],
    parse: (text: string) => T,
    timeoutMs: number | null,
  ): Promise<{ reply: DescribeReply; value: T }> {
    const { clock } = this.opts;
    const transport = this.transportFor(step.provider.kind, step.model.category);
    if (!transport) throw new Error(`No describe transport for ${stepTarget(step)}`);
    const startedAt = clock.now();
    signal.throwIfAborted();
    const timeout = new AbortController();
    const timer =
      timeoutMs === null
        ? null
        : clock.setTimeout(() => timeout.abort(new DescribeTimeoutError(timeoutMs)), timeoutMs);
    const attemptSignal = AbortSignal.any([signal, timeout.signal]);
    const record = (error: string | null, category: string | null) => {
      attempts.push({
        step: stepTarget(step),
        category,
        error,
        durationMs: Math.max(0, clock.now() - startedAt),
      });
    };
    try {
      const reply = await untilAborted(
        transport.generate(step, {
          ...request,
          thinkingLevel: step.step.thinkingLevel,
          supportsThinking: step.model.supportsThinking,
          maxOutputTokens: step.model.maxOutputTokens,
          signal: attemptSignal,
        }),
        attemptSignal,
      );
      const value = parse(reply.text);
      record(null, null);
      return { reply, value };
    } catch (err) {
      const failure: unknown = timeout.signal.aborted ? timeout.signal.reason : err;
      if (signal.aborted) {
        record(errorText(signal.reason), null);
        throw err;
      }
      const classified = classifyProviderError(failure);
      record(classified.message, classified.category);
      this.opts.logger.warn(
        {
          providerId: step.provider.id,
          modelId: step.step.modelId,
          category: classified.category,
          error: classified.message,
        },
        'describe step failed',
      );
      throw failure;
    } finally {
      timer?.cancel();
    }
  }

  /**
   * What the describer is given: a still picture as it is when the format and size allow, else
   * as a JPEG view; an animation's frame video; a video's own file when it can go as it is,
   * else its transcoded copy. null when there is no file to read (evicted meanwhile) or the
   * picture cannot be decoded.
   */
  private async readInput(item: MediaItemRow): Promise<MediaInput | null> {
    const { files } = this.opts;
    const media = this.opts.settings.get().media;
    if (item.mediaKind === 'video') {
      const file = files.locate(item.contentId, 'describe');
      if (file === null) return null;
      const data = await files.read(file);
      if (data === null) return null;
      if (item.durationMs === null) {
        throw new Error(`Video ${item.contentId} has a describable file but no duration`);
      }
      const fps =
        item.durationMs <= media.videoShortMaxSec * 1000 ? media.videoShortFps : media.videoFps;
      return { form: 'video', mimeType: file.mimeType, data, fps };
    }
    if (files.isAnimation(item)) {
      const animation = await files.animationRenditions(item.contentId, { create: true });
      if (animation === null) return null;
      const data = await files.read(animation.video);
      if (data === null) return null;
      return { form: 'animation', mimeType: animation.video.mimeType, data, fps: ANIMATION_FPS };
    }
    const file = files.locate(item.contentId, 'original');
    if (file === null) return null;
    const data = await files.read(file);
    if (data === null) return null;
    if (DIRECT_PICTURE_MIMES.has(file.mimeType) && file.byteSize <= media.describeInlineMaxBytes) {
      return { form: 'image', mimeType: file.mimeType, data, fps: null };
    }
    try {
      const view = await viewImage(
        data,
        { longSide: media.describeImageLongSide, jpegQuality: media.jpegQuality },
        imageLimits(media),
      );
      return { form: 'image', mimeType: 'image/jpeg', data: view, fps: null };
    } catch (err) {
      if (!isImageError(err)) throw err;
      this.opts.logger.warn({ err, contentId: item.contentId }, 'Cannot make a describe image');
      return null;
    }
  }

  /** Whether the model group has a media_describe step that can be asked. */
  isAvailable(modelGroupId: string): boolean {
    return this.chain({ modelGroupId }) !== null;
  }

  /** The usable media_describe steps of the entity's model group; null when there are none. */
  private chain(entity: Pick<EntityRow, 'modelGroupId'>): Chain | null {
    const { handle, clock } = this.opts;
    const list = readRoleSteps(handle, entity.modelGroupId, 'media_describe');
    const { steps } = list;
    const usable = filterUsableSteps({
      handle: this.opts.handle,
      alerts: this.opts.alerts,
      role: 'media_describe',
      resolved: this.opts.keyPool.resolveSteps(steps),
      now: this.opts.clock.now(),
      alerted: this.alerted,
      accepts: (row, step) =>
        this.transportFor(step.provider.kind, row.category) !== undefined &&
        effectiveVisionMode(row, step.step) !== 'disabled'
          ? null
          : 'not_media_capable',
    });
    const first = usable[0];
    if (first === undefined) return null;
    const headAt = steps.indexOf(first.step);
    if (headAt < 0) throw new Error(`Describe step ${stepTarget(first)} is not in its group`);
    const { steps: tried, rotation } = roleChain(handle, clock, list);
    return {
      usable: usable.sort((a, b) => tried.indexOf(a.step) - tried.indexOf(b.step)),
      rotation,
      head: stepTarget(first),
      aboveHead: new Set(steps.slice(0, headAt).map(configuredTarget)),
    };
  }

  private transportFor(
    providerKind: ProviderKind,
    category: string,
  ): DescribeTransport | undefined {
    const parsed: ModelCategory = modelCategorySchema.parse(category);
    return this.opts.transports.find((t) => t.accepts({ providerKind, category: parsed }));
  }

  /** The entity of the newest message that has this content, among enabled entities. */
  private newestEnabledEntityOf(contentId: string): EntityRow | undefined {
    return this.opts.handle.db
      .select({ entity: entities })
      .from(messageMedia)
      .innerJoin(messages, eq(messages.id, messageMedia.messageId))
      .innerJoin(
        entities,
        and(
          eq(entities.accountId, messages.accountId),
          eq(entities.groupId, messages.groupId),
          eq(entities.enabled, true),
        ),
      )
      .where(eq(messageMedia.contentId, contentId))
      .orderBy(desc(messages.createdAt), desc(messages.pk))
      .limit(1)
      .get()?.entity;
  }
}
