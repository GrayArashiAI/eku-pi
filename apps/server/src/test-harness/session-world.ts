import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { Message } from '@earendil-works/pi-ai';
import type { ReadOperations } from '@earendil-works/pi-coding-agent';
import type {
  ModelFallbackStep,
  PersonaCapabilities,
  ProviderKind,
  SandboxHealthStatus,
  VisionMode,
} from '@eku-pi/shared';
import { asc, eq } from 'drizzle-orm';
import pino from 'pino';
import { afterEach } from 'vitest';
import { SecretCipher } from '../config/crypto.js';
import { AlertRepository } from '../db/alerts.js';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import { MessageRepository } from '../db/messages.js';
import {
  accounts,
  entities,
  mediaItems,
  messages,
  modelGroups,
  personaStickerPacks,
  personas,
  providerModels,
  providers,
  stickerPacks,
  stickers,
  turnSnapshots,
} from '../db/schema.js';
import type { RunEntityTurnInput } from '../gateway/types.js';
import type { PreSendOutcome } from '../judgment/engine.js';
import { MediaAnalyzer } from '../media/analyzer.js';
import type { AskResult, MediaDescriptionService } from '../media/describe/service.js';
import { MediaItemRepository } from '../media/repository.js';
import type { PageReader } from '../net/page-reader.js';
import { ChatCompactionHandler } from '../pi/compaction.js';
import type {
  CompactionHandler,
  ConversationScope,
  MemoryExtractionHook,
  MemoryExtractionRequest,
} from '../pi/hooks.js';
import { OneShotLlm } from '../pi/one-shot.js';
import type { SandboxClient } from '../pi/sandbox-types.js';
import { EntitySessionManager, type EntitySessionManagerOptions } from '../pi/session-manager.js';
import { MODEL_SECTION_TEXT } from '../pi/session-prompt.js';
import { KeyPool } from '../providers/key-pool.js';
import type { WebSearchClient } from '../providers/search/client.js';
import { AppSettingsService } from '../settings/app-settings.js';
import type { RuntimeSettings } from '../settings/runtime-settings.js';
import type { PersonaSkill } from '../skills/library.js';
import type { PreSendCheckInput } from '../tools/send-message.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { WakeupService } from '../wakeup/service.js';
import {
  type CapturedLLMRequest,
  createFakeLLMProvider,
  type FakeLLMResponsePlan,
} from './fake-llm.js';
import { FakeVideoTool } from './fake-video-tool.js';
import { memoryServiceFor } from './memory-seed.js';
import { MockPlatformAdapter } from './mock-adapter.js';
import { createSendPreparer } from './send-prep.js';

export const silentLogger = pino({ level: 'silent' });
/** pi wraps the model section in its tag; the text inside is ours. */
export const MODEL_SECTION = `<model>\n${MODEL_SECTION_TEXT}\n</model>`;

export type ScriptEntry = FakeLLMResponsePlan | ((req: CapturedLLMRequest) => FakeLLMResponsePlan);
export type StepSpec = string | (Omit<ModelFallbackStep, 'modelId'> & { modelId?: string });

export interface ProviderSpec {
  id: string;
  script: ScriptEntry[];
  /** The service row's kind; 'openai_compat' when omitted. The fake answers either way. */
  kind?: ProviderKind;
  modelId?: string;
  /** Chat models of the service besides modelId, given as extraModelRows. */
  moreModelIds?: string[];
  reasoning?: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
  closure?: boolean;
  compactionPolicyJson?: string;
  /** The model row's vision mode; 'disabled' when omitted. */
  visionMode?: VisionMode;
  /** The model row's cache TTL and idle-compaction ratio; the column defaults when omitted. */
  cacheTtlSec?: number;
  idleCompactRatio?: number;
}

export interface WorldOptions {
  providers: ProviderSpec[];
  main: StepSpec[];
  compaction?: StepSpec[];
  /** The memory_recall role; without it recall_memory is not registered. */
  recall?: StepSpec[];
  /** The web_search role; only its provider ids matter, the search client is a fake. */
  webSearch?: StepSpec[];
  /** The transcribe role; only its provider ids matter, transcription availability is a fake. */
  transcribe?: StepSpec[];
  /** The main role stays on the step that took over after a failure. */
  rotateMain?: boolean;
  capabilities?: Partial<PersonaCapabilities>;
  chatType?: 'group' | 'dm';
  stickerPack?: boolean;
  extraModelRows?: Array<
    Partial<typeof providerModels.$inferInsert> & { providerId: string; modelId: string }
  >;
}

export interface ManagerOptions {
  inMemorySessions?: boolean;
  sessionsDir?: string;
  /** The skills of the persona. */
  skills?: PersonaSkill[];
  /** What the sandbox answers now; a promise when it takes its time. */
  health?: SandboxHealthStatus | Promise<SandboxHealthStatus>;
  sandboxReadDelayMs?: number;
  compactionHandler?: CompactionHandler;
  memoryHook?: MemoryExtractionHook;
  /** Records each pre-send check; `preSendAnswer` decides it, every send goes through without. */
  preSendChecks?: PreSendCheckInput[];
  preSendAnswer?: (input: PreSendCheckInput) => PreSendOutcome;
  /** What the pre-send port reports for the entity; true by default. */
  preSendConfigured?: boolean;
  /** The media store's directory; pictures a test stores need one that exists. */
  mediaDir?: string;
  /** Answers inspect_media questions to the describer; every call is recorded in `asks`. */
  askAnswer?: (input: AskInput) => AskResult;
  /** What each call of the opened pictures and sent files does; unscripted calls fail. */
  openedMedia?: Partial<EntitySessionManagerOptions['openedMedia']>;
  /** Whether the model group has a describe step; true by default. */
  describerAvailable?: (modelGroupId: string) => boolean;
  /** web_search's client; by default no model group has a usable search step. */
  search?: WebSearchClient;
  /** Builds fetch_url's reader on the manager's settings; by default every read fails the test. */
  pages?: (ctx: {
    settings: AppSettingsService;
    clock: VirtualClock;
  }) => Pick<PageReader, 'read' | 'preview'>;
  /**
   * Builds the Bilibili service on the manager's settings; by default yt-dlp is unavailable, so
   * its tools are not registered.
   */
  bilibili?: (ctx: {
    settings: AppSettingsService;
    clock: VirtualClock;
    handle: DatabaseHandle;
  }) => EntitySessionManagerOptions['external']['bilibili'];
  /** Whether transcription is usable for a model group; never by default. */
  audioAvailable?: (modelGroupId: string) => boolean;
  /** For fakes that run on the manager's clock; an auto-advancing one by default. */
  clock?: VirtualClock;
}

type AskInput = Parameters<MediaDescriptionService['ask']>[0];

export interface World {
  handle: DatabaseHandle;
  accountId: string;
  groupId: string;
  entityId: string;
  personaId: string;
  modelGroupId: string;
  packId: string | null;
  userId: string;
  options: WorldOptions;
}

export const sendCall = (
  text: string,
  extra: { continue?: boolean } = {},
): FakeLLMResponsePlan => ({
  toolCalls: [{ name: 'send_message', arguments: { text, ...extra } }],
});

export function setGateway(
  h: { settings: AppSettingsService },
  patch: Partial<RuntimeSettings['gateway']>,
): void {
  const current = h.settings.get();
  h.settings.override({ ...current, gateway: { ...current.gateway, ...patch } });
}

export const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const toStep = (s: StepSpec): ModelFallbackStep =>
  typeof s === 'string' ? { providerId: s, modelId: 'm1' } : { modelId: 'm1', ...s };

export function createWorld(options: WorldOptions): World {
  const handle = openDatabase(':memory:');
  cleanups.push(() => handle.close());
  const now = Date.parse('2026-12-18T08:00:00Z');
  const accountId = newId('acc');
  handle.db
    .insert(accounts)
    .values({
      id: accountId,
      platform: 'mock',
      name: 'bot',
      credentialsEnc: 'x',
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const chatType = options.chatType ?? 'group';
  const identity = new IdentityRepository(handle);
  const { groupId } = identity.resolveOrCreateGroup({
    accountId,
    platformGroupId: chatType === 'dm' ? 'dm:alice' : 'grp1',
    now,
  });
  const { userId } = identity.resolveOrCreateUser({
    accountId,
    platformUserId: 'alice',
    platformUsername: 'Alice',
    now,
  });
  identity.ensureMemberProfile({ groupId, userId, now });

  const personaId = newId('per');
  handle.db
    .insert(personas)
    .values({
      id: personaId,
      name: '小助手',
      capabilitiesJson: JSON.stringify({ workspace: 'off', ...options.capabilities }),
      createdAt: now,
      updatedAt: now,
    })
    .run();

  let packId: string | null = null;
  if (options.stickerPack) {
    packId = newId('pack');
    const contentId = 'abcdef0123456789abcdef0123456789';
    handle.db
      .insert(mediaItems)
      .values({
        contentId,
        hashType: 'md5',
        mediaKind: 'image',
        mimeType: 'image/png',
        filePath: 'ab/abcdef.png',
        lastSeenAt: now,
        createdAt: now,
      })
      .run();
    handle.db
      .insert(stickerPacks)
      .values({ id: packId, name: 'p', createdAt: now, updatedAt: now })
      .run();
    handle.db
      .insert(stickers)
      .values({
        id: newId('stk'),
        packId,
        contentId,
        shortCode: 's1',
        description: '开心',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    handle.db.insert(personaStickerPacks).values({ personaId, packId }).run();
  }

  for (const spec of options.providers) {
    handle.db
      .insert(providers)
      .values({
        id: spec.id,
        name: spec.id,
        kind: spec.kind ?? 'openai_compat',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    handle.db
      .insert(providerModels)
      .values({
        id: newId('pm'),
        providerId: spec.id,
        modelId: spec.modelId ?? 'm1',
        displayName: spec.modelId ?? 'm1',
        supportsThinking: spec.reasoning ?? false,
        contextWindow: spec.contextWindow ?? 128_000,
        maxOutputTokens: spec.maxOutputTokens ?? 8192,
        toolTerminationClosure: spec.closure ?? false,
        compactionPolicyJson: spec.compactionPolicyJson ?? '{}',
        visionMode: spec.visionMode ?? 'disabled',
        ...(spec.cacheTtlSec !== undefined ? { cacheTtlSec: spec.cacheTtlSec } : {}),
        ...(spec.idleCompactRatio !== undefined ? { idleCompactRatio: spec.idleCompactRatio } : {}),
      })
      .run();
  }
  for (const row of options.extraModelRows ?? []) {
    handle.db
      .insert(providerModels)
      .values({ id: newId('pm'), displayName: row.modelId, ...row })
      .run();
  }

  const modelGroupId = newId('mg');
  handle.db
    .insert(modelGroups)
    .values({
      id: modelGroupId,
      name: 'g',
      rolesJson: JSON.stringify({
        main: options.main.map(toStep),
        ...(options.compaction ? { compaction_summary: options.compaction.map(toStep) } : {}),
        ...(options.recall ? { memory_recall: options.recall.map(toStep) } : {}),
        ...(options.webSearch ? { web_search: options.webSearch.map(toStep) } : {}),
        ...(options.transcribe ? { transcribe: options.transcribe.map(toStep) } : {}),
      }),
      roleModesJson: JSON.stringify(options.rotateMain ? { main: 'rotate' } : {}),
      createdAt: now,
      updatedAt: now,
    })
    .run();

  const entityId = newId('ent');
  handle.db
    .insert(entities)
    .values({
      id: entityId,
      accountId,
      groupId,
      personaId,
      modelGroupId,
      chatType,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return {
    handle,
    accountId,
    groupId,
    entityId,
    personaId,
    modelGroupId,
    packId,
    userId,
    options,
  };
}

/** A manager over an existing world, the way the server builds one at startup. */
export function startManager(world: World, options: ManagerOptions = {}, scripts?: ProviderSpec[]) {
  const { handle } = world;
  const clock = options.clock ?? new VirtualClock(undefined, { autoAdvanceSleep: true });
  const keyPool = new KeyPool(handle, new SecretCipher(crypto.randomBytes(32)), clock);
  const settings = new AppSettingsService(handle, clock);

  const fakes = new Map<string, ReturnType<typeof createFakeLLMProvider>>();
  for (const spec of scripts ?? world.options.providers) {
    fakes.set(
      spec.id,
      createFakeLLMProvider({
        providerId: spec.id,
        modelId: spec.modelId ?? 'm1',
        moreModelIds: spec.moreModelIds,
        script: spec.script,
        reasoning: spec.reasoning,
      }),
    );
  }

  const sandboxReads: string[] = [];
  const sandboxRead: ReadOperations = {
    async readFile(p) {
      sandboxReads.push(p);
      if (options.sandboxReadDelayMs) await clock.sleep(options.sandboxReadDelayMs);
      return Buffer.from('sandbox file');
    },
    async access(p) {
      sandboxReads.push(p);
    },
  };
  const sandboxClient: SandboxClient = {
    readFile: sandboxRead.readFile,
    findShared: async () => null,
    createReadOperations: () => sandboxRead,
    createWriteOperations: () => ({ writeFile: async () => {}, mkdir: async () => {} }),
    createEditOperations: () => ({
      readFile: sandboxRead.readFile,
      writeFile: async () => {},
      access: sandboxRead.access,
    }),
    createBashOperations: () => ({ exec: async () => ({ exitCode: 0 }) }),
  };

  const adapter = new MockPlatformAdapter(world.accountId, () => {}, clock);
  const media = createSendPreparer({
    handle,
    settings,
    clock,
    mediaDir: options.mediaDir ?? path.join(os.tmpdir(), 'eku-pi-unused-media'),
  });
  const asks: AskInput[] = [];
  /** Contents reported as stored with a message. */
  const stored: string[] = [];
  const oneShot = new OneShotLlm({
    handle,
    keyPool,
    alerts: new AlertRepository(handle),
    clock,
    logger: silentLogger,
    extraProviderRegistrations: [...fakes.values()].map((f) => f.registration),
  });
  const memory = memoryServiceFor({ handle, clock, settings, oneShot });
  cleanups.push(() => memory.stop());
  const memoryHook = options.memoryHook ?? memory;
  const wakeups = new WakeupService({
    handle,
    settings,
    clock,
    logger: silentLogger,
  });
  const manager = new EntitySessionManager({
    handle,
    keyPool,
    settings,
    logger: silentLogger,
    sessionsDir: options.sessionsDir ?? path.join(os.tmpdir(), 'eku-pi-unused-sessions'),
    skills: { enabledFor: () => options.skills ?? [] },
    sandbox: {
      clientFactory: () => sandboxClient,
      health: {
        get: async () =>
          options.health ?? {
            reachable: true,
            version: null,
            browser: false,
            commandBrowser: false,
            memoryLimitBytes: null,
            checkedAt: clock.now(),
            isolation: {
              available: true,
              reason: null,
              landlockAbi: 4,
              tcpPorts: true,
              signalScope: true,
            },
          },
      },
    },
    getAdapter: (id) => (id === world.accountId ? adapter : undefined),
    sendPrep: media.sendPrep,
    files: media.files,
    describer: {
      isAvailable: options.describerAvailable ?? (() => true),
      ask: async (input) => {
        asks.push(input);
        if (!options.askAnswer) throw new Error('No describer answer scripted');
        return options.askAnswer(input);
      },
      noteStored: (input) => {
        stored.push(input.contentId);
      },
    },
    openedMedia: {
      open: () => Promise.reject(new Error('No picture scripted')),
      addFile: () => Promise.reject(new Error('No file scripted')),
      lineOf: () => {
        throw new Error('No file scripted');
      },
      resolve: () => ({ kind: 'not_found' }),
      ...options.openedMedia,
    },
    forwardedMedia: { open: () => Promise.reject(new Error('No picture scripted')) },
    compactionHandler: options.compactionHandler ?? new ChatCompactionHandler(),
    oneShot,
    memoryHook,
    memoryTools: memory.recall,
    external: {
      search: options.search ?? {
        isAvailable: () => false,
        findsPictures: () => false,
        search: () => Promise.reject(new Error('No search scripted')),
      },
      pages: options.pages?.({ settings, clock }) ?? {
        read: () => Promise.reject(new Error('No page scripted')),
        preview: () => Promise.reject(new Error('No page scripted')),
      },
      xPosts: { read: () => Promise.reject(new Error('No X post scripted')) },
      douyin: {
        posts: { read: () => Promise.reject(new Error('No Douyin post scripted')) },
        chapters: { read: () => Promise.reject(new Error('No Douyin chapters scripted')) },
      },
      bilibili: options.bilibili?.({ settings, clock, handle }) ?? {
        available: () => false,
        hasLogin: () => false,
        videoInfo: () => Promise.reject(new Error('No Bilibili video scripted')),
        search: () => Promise.reject(new Error('No Bilibili search scripted')),
        speech: () => Promise.reject(new Error('No Bilibili subtitles scripted')),
      },
      audio: { available: options.audioAvailable ?? (() => false) },
      wakeups: { service: wakeups, repo: wakeups.repo },
    },
    ...(options.preSendChecks
      ? {
          preSend: {
            isConfigured: () => options.preSendConfigured ?? true,
            check: async (input: PreSendCheckInput): Promise<PreSendOutcome> => {
              options.preSendChecks?.push(input);
              return (
                options.preSendAnswer?.(input) ?? {
                  action: 'send',
                  reason: null,
                  checkedToSeq: input.checkedToSeq,
                  newMessagesXml: null,
                  newMessagesOmitted: 0,
                }
              );
            },
          },
        }
      : {}),
    clock,
    inMemorySessions: options.inMemorySessions ?? true,
    extraProviderRegistrations: [...fakes.values()].map((f) => f.registration),
  });
  cleanups.push(() => manager.disposeAll());

  const messageRepo = new MessageRepository(handle);
  const mediaRepo = new MediaItemRepository(handle);
  let counter = 0;
  /**
   * Inserts an @-message carrying the stored pictures `media` and returns a turn input that
   * delivers it; with `visible`, its pictures go with the batch as the gateway lists them.
   */
  const turnInput = (
    text = '你好',
    o: { media?: readonly string[]; visible?: boolean } = {},
  ): RunEntityTurnInput => {
    counter += 1;
    const pictures = (o.media ?? []).map((contentId) => {
      const kind = new MediaItemRepository(handle).get(contentId)?.mediaKind;
      if (kind !== 'image' && kind !== 'gif') throw new Error(`${contentId} is no stored picture`);
      return { contentId, kind };
    });
    const inserted = messageRepo.insertMessage(
      {
        id: newId('msg'),
        groupId: world.groupId,
        accountId: world.accountId,
        userId: world.userId,
        platformMsgId: `in-${crypto.randomUUID()}`,
        msgIdx: `REFIDX_IN_${counter}`,
        direction: 'in',
        isAtBot: true,
        triggerKind: 'at',
        rawContent: text,
        normalizedContent: text,
        passiveReplyExpiresAt: clock.now() + 3_600_000,
        passiveReplyRemaining: 5,
        createdAt: clock.now(),
      },
      pictures.map((p, ordinal) => ({
        ordinal,
        kind: p.kind,
        contentId: p.contentId,
        status: 'ok',
        updatedAt: clock.now(),
      })),
    );
    return {
      entityId: world.entityId,
      turnId: newId('trn'),
      userMessage: `<chat>\n<msg id="m${inserted.seq}">${text}</msg>\n</chat>`,
      turnNote: '<turn_note>【被叫】</turn_note>',
      delivered: { fromSeq: inserted.seq, toSeq: inserted.seq },
      viewMaxSeq: inserted.seq,
      triggers: [
        {
          messageId: inserted.id,
          seq: inserted.seq,
          userId: world.userId,
          reason: 'at',
          createdAt: clock.now(),
          byOperator: false,
          pointId: null,
        },
      ],
      triggerType: 'addressed',
      triggeredByNonOperator: true,
      wakeups: [],
      thinkingLevel: null,
      thinkingFloor: null,
      recalledMemoryIds: [],
      // Nothing describes the stored pictures.
      visibleMedia: o.visible
        ? pictures.map((p, i) => ({
            messageId: inserted.id,
            seq: inserted.seq,
            index: i + 1,
            contentId: p.contentId,
            kind: p.kind,
            undescribed: true,
          }))
        : [],
    };
  };

  const analyzer = new MediaAnalyzer({
    handle,
    store: media.store,
    files: media.files,
    video: new FakeVideoTool(),
    settings,
    clock,
    logger: silentLogger,
  });
  cleanups.push(async () => {
    await analyzer.stop();
    await media.files.stop();
  });
  /** Stores and analyses picture bytes as a download does; returns the content id. */
  const storePicture = async (bytes: Buffer, kind: 'image' | 'gif'): Promise<string> => {
    const pinned = await media.store.putBuffer(bytes, { kindHint: kind });
    try {
      const prepared = await analyzer.prepare(pinned.stored);
      try {
        handle.db.transaction(() => {
          mediaRepo.upsertMediaItem({
            ...prepared.stored,
            mediaKind: prepared.mediaKind,
            width: prepared.analysis.width,
            height: prepared.analysis.height,
            now: clock.now(),
          });
          mediaRepo.recordAnalysis(prepared.stored.contentId, prepared.analysis, clock.now());
        });
        return prepared.stored.contentId;
      } finally {
        prepared.release();
      }
    } finally {
      pinned.release();
    }
  };

  const fake = (id: string) => {
    const f = fakes.get(id);
    if (!f) throw new Error(`no fake provider ${id}`);
    return f;
  };
  return {
    world,
    handle,
    clock,
    keyPool,
    settings,
    manager,
    adapter,
    sandboxReads,
    turnInput,
    storePicture,
    files: media.files,
    asks,
    stored,
    fake,
    requests: (id: string) => fake(id).capturedRequests,
    alertCodes: () => new AlertRepository(handle).list().map((a) => a.code),
    wakeups,
    entity: () => {
      const row = handle.db.select().from(entities).where(eq(entities.id, world.entityId)).get();
      if (!row) throw new Error('entity missing');
      return row;
    },
    snapshot: (id: string | null) => {
      const row = handle.db
        .select()
        .from(turnSnapshots)
        .where(eq(turnSnapshots.id, id ?? ''))
        .get();
      if (!row) throw new Error(`snapshot ${id} missing`);
      return row;
    },
    /** Her stored rows, oldest first. */
    outbound: () =>
      handle.db
        .select()
        .from(messages)
        .where(eq(messages.direction, 'out'))
        .orderBy(asc(messages.seq))
        .all(),
  };
}

export function setup(options: WorldOptions & ManagerOptions) {
  return startManager(createWorld(options), options);
}

export function userCount(req: CapturedLLMRequest | undefined): number {
  if (!req) throw new Error('request missing');
  return req.messages.filter((m) => m.role === 'user').length;
}

export function messageText(m: Message | undefined): string {
  if (!m) throw new Error('message missing');
  if (typeof m.content === 'string') return m.content;
  return m.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
}

export function allText(req: CapturedLLMRequest | undefined): string {
  if (!req) throw new Error('request missing');
  return req.messages.map(messageText).join('\n');
}

export function recordingMemoryHook(fail: { extract?: boolean; sessionStarting?: boolean } = {}) {
  const calls: MemoryExtractionRequest[] = [];
  const started: ConversationScope[] = [];
  const hook: MemoryExtractionHook = {
    sessionStarting(scope) {
      started.push(scope);
      if (fail.sessionStarting) throw new Error('memory db down');
    },
    extract(req) {
      calls.push(req);
      if (fail.extract) throw new Error('memory db down');
    },
  };
  return { calls, started, hook };
}

export const fsSandbox = { workspace: 'files' } as const;
export const hang: FakeLLMResponsePlan = { hang: true };

export const descriptionOf = (req: CapturedLLMRequest | undefined, name: string) =>
  req?.systemMessages.flatMap((m) => m.toolsAdded ?? []).find((t) => t.name === name)?.description;
