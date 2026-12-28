import crypto from 'node:crypto';
import type { MediaKind, ModelFallbackStep, ModelRole } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import pino from 'pino';
import { SecretCipher } from '../config/crypto.js';
import { AlertRepository } from '../db/alerts.js';
import type { DatabaseHandle } from '../db/database.js';
import type { MessageRow } from '../db/messages.js';
import { modelGroups, providerModels, providers } from '../db/schema.js';
import { MediaAnalyzer } from '../media/analyzer.js';
import { MediaCache } from '../media/cache.js';
import { writePreparedMedia } from '../media/commit.js';
import { MediaDescribeLogRepository } from '../media/describe/log-repository.js';
import { MediaDescriptionService } from '../media/describe/service.js';
import type { DescribeTransport } from '../media/describe/types.js';
import { MediaFiles } from '../media/media-files.js';
import { MediaPipeline } from '../media/pipeline.js';
import { MediaItemRepository } from '../media/repository.js';
import { FileMediaStore } from '../media/store.js';
import { VideoTranscoder } from '../media/transcoder.js';
import { KeyPool } from '../providers/key-pool.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { FakeDescribeTransport } from './fake-describe.js';
import { FakeVideoTool } from './fake-video-tool.js';
import { JudgmentFixture, type JudgmentFixtureOptions } from './judgment-fixture.js';

export const DESCRIBE_MODEL_ID = 'gemini-describe';

/**
 * Provider rows the fixture seeds, each with one DESCRIBE_MODEL_ID row: ga, gb, gc are google
 * chat models that can see; gn is one that cannot; oa is an OpenAI-compatible model that can.
 */
const PROVIDER_ROWS: ReadonlyArray<[id: string, kind: string, visionMode: string]> = [
  ['ga', 'google', 'on_demand'],
  ['gb', 'google', 'on_demand'],
  ['gc', 'google', 'on_demand'],
  ['gn', 'google', 'disabled'],
  ['oa', 'openai_compat', 'on_demand'],
];

/** The step of a seeded provider; 'providerId/modelId' is its key in FakeDescribeTransport. */
export function describeStep(
  providerId: string,
  o: Omit<ModelFallbackStep, 'providerId' | 'modelId'> = {},
): ModelFallbackStep {
  return { providerId, modelId: DESCRIBE_MODEL_ID, ...o };
}

export function stepKey(providerId: string): string {
  return `${providerId}/${DESCRIBE_MODEL_ID}`;
}

export interface DescribeFixture {
  fx: JudgmentFixture;
  handle: DatabaseHandle;
  clock: VirtualClock;
  settings: AppSettingsService;
  store: FileMediaStore;
  files: MediaFiles;
  alerts: AlertRepository;
  cache: MediaCache;
  video: FakeVideoTool;
  transcoder: VideoTranscoder;
  /** Which originals a transcode leaves in place; none by default. */
  keepsOriginal: { fn: (contentId: string) => boolean };
  analyzer: MediaAnalyzer;
  keyPool: KeyPool;
  transport: FakeDescribeTransport;
  describer: MediaDescriptionService;
  pipeline: MediaPipeline;
  logs: MediaDescribeLogRepository;
  items: MediaItemRepository;
  /** Every waitForMessages call; it resolves at once, as no download is pending. */
  downloadWaits: Array<{ ids: readonly string[]; ms: number }>;
  /** The member whose messages receive() inserts. */
  member: string;
  /** Sets the roles of the fixture's model group; those left out have no steps. */
  useRoles(roles: Partial<Record<ModelRole, readonly ModelFallbackStep[]>>): void;
  /** Sets the media_describe steps of the fixture's model group, which has no others. */
  useSteps(steps: readonly ModelFallbackStep[]): void;
  /** Stores the bytes, analyses them and commits the item, as a download job does. */
  storeMedia(bytes: Buffer, kind: MediaKind): Promise<string>;
  /**
   * A message of the member carrying these stored items, committed as downloads would, followed
   * by the pipeline's afterStored for each; `created: false` is an item seen again.
   */
  receive(
    contentIds: readonly string[],
    o?: { at?: number; userId?: string; created?: boolean },
  ): MessageRow;
  /** Waits for describe jobs, transcodes and file work that need no clock advance. */
  settle(): Promise<void>;
  /** A describer over the same database and files, as after a restart (stop the old one first). */
  restart(): MediaDescriptionService;
  close(): Promise<void>;
}

/**
 * The media pipeline and a describer with FakeDescribeTransport over a JudgmentFixture (one
 * entity, persona and model group) and a real store in `mediaDir`. The virtual clock starts at
 * the fixture's `now`.
 */
export function createDescribeFixture(
  opts: {
    mediaDir: string;
    transports?: (clock: VirtualClock) => DescribeTransport[];
  } & JudgmentFixtureOptions,
): DescribeFixture {
  const now = opts.now ?? Date.parse('2026-12-19T00:00:00Z');
  const fx = JudgmentFixture.create({ ...opts, now });
  const { handle } = fx;
  const clock = new VirtualClock(now);
  const settings = new AppSettingsService(handle, clock);
  const logger = pino({ level: 'silent' });
  const store = new FileMediaStore(opts.mediaDir);
  const files = new MediaFiles({ handle, store, settings, clock, logger });
  const alerts = new AlertRepository(handle);
  const cache = new MediaCache({ handle, store, files, settings, alerts, clock, logger });
  const video = new FakeVideoTool();
  const analyzer = new MediaAnalyzer({ handle, store, files, video, settings, clock, logger });
  const keepsOriginal: DescribeFixture['keepsOriginal'] = { fn: () => false };
  const transcoder = new VideoTranscoder({
    handle,
    store,
    files,
    video,
    cache,
    keepsOriginal: (contentId) => keepsOriginal.fn(contentId),
    settings,
    clock,
    logger,
  });
  const env: NodeJS.ProcessEnv = {};
  for (const [id, kind, visionMode] of PROVIDER_ROWS) {
    env[`KEY_${id.toUpperCase()}`] = `key-${id}`;
    handle.db
      .insert(providers)
      .values({
        id,
        name: id,
        kind,
        baseUrl: `https://${id}.example/v1beta`,
        secretSource: 'env',
        envVarName: `KEY_${id.toUpperCase()}`,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    handle.db
      .insert(providerModels)
      .values({
        id: `pm_${id}`,
        providerId: id,
        modelId: DESCRIBE_MODEL_ID,
        displayName: DESCRIBE_MODEL_ID,
        category: 'llm',
        visionMode,
        supportsThinking: true,
      })
      .run();
  }
  const keyPool = new KeyPool(handle, new SecretCipher(crypto.randomBytes(32)), clock, env, alerts);
  const transport = new FakeDescribeTransport(clock);
  const transports = opts.transports?.(clock) ?? [transport];
  const downloadWaits: DescribeFixture['downloadWaits'] = [];
  const downloads = {
    waitForMessages: async (ids: readonly string[], ms: number) => {
      downloadWaits.push({ ids, ms });
    },
  };
  const newDescriber = () =>
    new MediaDescriptionService({
      handle,
      keyPool,
      files,
      transcoder,
      transports,
      downloads,
      settings,
      alerts,
      clock,
      logger,
    });
  let describer = newDescriber();
  const pipelineFor = (d: MediaDescriptionService) =>
    new MediaPipeline({ analyzer, transcoder, describer: d, files, cache, handle });
  let pipeline = pipelineFor(describer);
  const member = fx.member({ nickname: '阿澄' });

  const fixture: DescribeFixture = {
    fx,
    handle,
    clock,
    settings,
    store,
    files,
    alerts,
    cache,
    video,
    transcoder,
    keepsOriginal,
    analyzer,
    keyPool,
    transport,
    get describer() {
      return describer;
    },
    get pipeline() {
      return pipeline;
    },
    logs: new MediaDescribeLogRepository(handle),
    items: new MediaItemRepository(handle),
    downloadWaits,
    member,
    useRoles(roles) {
      handle.db
        .update(modelGroups)
        .set({ rolesJson: JSON.stringify(roles) })
        .where(eq(modelGroups.id, fx.entity().modelGroupId))
        .run();
    },
    useSteps(steps) {
      fixture.useRoles({ media_describe: steps });
    },
    async storeMedia(bytes, kind) {
      const pinned = await store.putBuffer(bytes, { kindHint: kind });
      try {
        const prepared = await analyzer.prepare(pinned.stored);
        try {
          writePreparedMedia(handle, prepared, clock.now());
          return prepared.stored.contentId;
        } finally {
          prepared.release();
        }
      } finally {
        pinned.release();
      }
    },
    receive(contentIds, o = {}) {
      const kinds = contentIds.map((id) => {
        const item = files.item(id);
        if (!item) throw new Error(`No stored item ${id}`);
        return item.mediaKind as 'image' | 'gif' | 'video';
      });
      const row = fx.say(o.userId ?? member, {
        at: o.at ?? clock.now(),
        media: contentIds.map((contentId, i) => ({
          kind: kinds[i] ?? 'image',
          status: 'ok',
          contentId,
        })),
      });
      for (const contentId of contentIds) {
        pipeline.afterStored({
          messageId: row.id,
          contentId,
          created: o.created ?? true,
          webpSourceId: null,
        });
      }
      return row;
    },
    async settle() {
      await transcoder.idle();
      await describer.idle();
      await files.idle();
      await cache.idle();
    },
    restart() {
      describer = newDescriber();
      pipeline = pipelineFor(describer);
      return describer;
    },
    async close() {
      await describer.stop();
      await transcoder.stop();
      await analyzer.stop();
      await files.stop();
      await cache.stop();
      fx.close();
    },
  };
  return fixture;
}
