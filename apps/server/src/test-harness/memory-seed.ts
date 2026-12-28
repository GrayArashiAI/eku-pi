import crypto from 'node:crypto';
import {
  type MemoryCategory,
  type MemoryOrigin,
  type MemoryTuning,
  type PersonaMemorySettings,
  personaMemoryConfigSchema,
} from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import pino from 'pino';
import type { z } from 'zod';
import { SecretCipher } from '../config/crypto.js';
import { AlertRepository } from '../db/alerts.js';
import type { DatabaseHandle } from '../db/database.js';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import { type EntityViewKey, MessageRepository, type MessageRow } from '../db/messages.js';
import {
  accounts,
  entities,
  groups,
  mediaItems,
  modelGroups,
  personas,
  providerModels,
  providers,
} from '../db/schema.js';
import { JudgmentInputBuilder } from '../judgment/input.js';
import { MediaItemRepository } from '../media/repository.js';
import {
  type ExtractorOptions,
  MemoryExtractor,
  type RunLimits,
  type RunReport,
} from '../memory/extractor.js';
import { NEW_ENTRY_FACTOR } from '../memory/forgetting.js';
import { type MemoryLogRow, MemoryRepository, type MemorySpanRow } from '../memory/repository.js';
import { MemoryService } from '../memory/service.js';
import type { MemoryBookKey, MemoryEntryRow } from '../memory/types.js';
import { MessageViewBuilder } from '../messages/message-view.js';
import { OneShotLlm } from '../pi/one-shot.js';
import { KeyPool } from '../providers/key-pool.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { DEFAULT_SETTINGS, type RuntimeSettings } from '../settings/runtime-settings.js';
import { VirtualClock } from '../util/virtual-clock.js';
import type { FakeDecisionClient } from './fake-decision.js';
import {
  type CapturedLLMRequest,
  createFakeLLMProvider,
  type FakeLLMResponsePlan,
} from './fake-llm.js';
import {
  JudgmentFixture,
  type JudgmentFixtureOptions,
  type MessageMediaSpec,
  shanghai,
} from './judgment-fixture.js';
import { DEFAULT_VIEW_OPTIONS } from './view-options.js';

export interface SeedRow {
  /** users.id of the sender, or 'self' for one of the persona's. */
  from: string;
  text: string;
  at: number;
  /** Stored at this seq, which must be above the group's last one; the next seq when omitted. */
  seq?: number;
  /** users.id of the mentioned members. */
  mentions?: readonly string[];
  media?: readonly MessageMediaSpec[];
}

/** Inbound and outbound rows of one view, in order. */
export function seedMemoryChat(
  handle: DatabaseHandle,
  chat: { groupId: string; accountId: string; rows: readonly SeedRow[] },
): MessageRow[] {
  const messages = new MessageRepository(handle);
  return chat.rows.map((r) => {
    if (r.seq !== undefined) {
      const group = handle.db
        .select({ last: groups.lastMessageSeq })
        .from(groups)
        .where(eq(groups.id, chat.groupId))
        .get();
      if (!group || r.seq <= group.last) {
        throw new Error(`Seq ${r.seq} is not above the group's last seq ${group?.last}`);
      }
      handle.db
        .update(groups)
        .set({ lastMessageSeq: r.seq - 1 })
        .where(eq(groups.id, chat.groupId))
        .run();
    }
    const self = r.from === 'self';
    const id = newId('msg');
    messages.insertMessage(
      {
        id,
        groupId: chat.groupId,
        accountId: chat.accountId,
        userId: self ? null : r.from,
        direction: self ? 'out' : 'in',
        normalizedContent: r.text,
        mentionedUserIdsJson: JSON.stringify(r.mentions ?? []),
        replyMode: self ? 'addressed' : null,
        createdAt: r.at,
      },
      (r.media ?? []).map((m, ordinal) => ({
        ordinal,
        kind: m.kind,
        status: m.status ?? 'ok',
        contentId: m.contentId ?? null,
        label: m.label ?? null,
        updatedAt: r.at,
      })),
    );
    const row = messages.getById(id);
    if (!row) throw new Error(`Seeded message ${id} is missing`);
    return row;
  });
}

export interface SeedEntry {
  category: MemoryCategory;
  content: string;
  /** 'group', or users.id → the name stored for that person. */
  about: 'group' | Record<string, string>;
  /** The newest source's time; also the last review unless lastReviewedAt is given. */
  sourceAt: number;
  sourceIds?: string[];
  lastReviewedAt?: number;
  /** Default: that of a new entry. */
  halfLifeFactor?: number;
  reviewCount?: number;
  isKept?: boolean;
  origin?: MemoryOrigin;
  createdAt?: number;
}

/** Active entries of the book, in order. */
export function seedMemoryEntries(
  handle: DatabaseHandle,
  book: MemoryBookKey,
  entries: readonly SeedEntry[],
): MemoryEntryRow[] {
  const repo = new MemoryRepository(handle);
  return entries.map((e) => {
    const group = e.about === 'group';
    const names = group ? {} : (e.about as Record<string, string>);
    const createdAt = e.createdAt ?? e.sourceAt;
    return repo.insertEntry(null, {
      groupId: book.groupId,
      personaId: book.personaId,
      category: e.category,
      content: e.content,
      aboutGroup: group,
      aboutUserIdsJson: JSON.stringify(Object.keys(names)),
      aboutNamesJson: JSON.stringify(names),
      sourceMessageIdsJson: JSON.stringify(e.sourceIds ?? []),
      sourceLastMsgAt: e.sourceAt,
      lastReviewedAt: e.lastReviewedAt ?? e.sourceAt,
      halfLifeFactor: e.halfLifeFactor ?? NEW_ENTRY_FACTOR,
      reviewCount: e.reviewCount ?? 0,
      isKept: e.isKept ?? false,
      origin: e.origin ?? (e.isKept ? 'owner' : 'extracted'),
      createdAt,
      updatedAt: createdAt,
    });
  });
}

/** Shanghai wall-clock time on any day as epoch ms. */
export function shanghaiOn(date: string, hhmm: string): number {
  return Date.parse(`${date}T${hhmm}:00+08:00`);
}

/**
 * The chat the hand-written answers in memory/__fixtures__ are written for: 阿澄 (u1, the
 * persona's operator), 小明 (u3) and 阿光 (u7, 老光 in the notebook), rows m4598 to m4605 on
 * 2026-12-19.
 */
export interface SyntheticChat {
  users: { achen: string; xiaoming: string; aguang: string };
  /** By seq. */
  rows: Map<number, MessageRow>;
  before: MessageRow[];
  batch: MessageRow[];
  after: MessageRow[];
  entries: { nagoya: MemoryEntryRow; meme: MemoryEntryRow; kept: MemoryEntryRow };
}

export function seedSyntheticChat(fx: JudgmentFixture): SyntheticChat {
  const achen = fx.member({ nickname: '阿澄', operator: true });
  fx.fillers(1);
  const xiaoming = fx.member({ nickname: '小明' });
  fx.fillers(3);
  const aguang = fx.member({ nickname: '阿光' });
  const seeded = seedMemoryChat(fx.handle, {
    ...fx.view,
    rows: [
      { seq: 4598, from: xiaoming, text: '下周要去东京出差', at: shanghai('20:50') },
      {
        seq: 4600,
        from: xiaoming,
        text: '我上个月搬到大阪了，名古屋那边的房子退了',
        at: shanghai('21:00'),
      },
      { from: aguang, text: '艾可以后叫我光哥', at: shanghai('21:01') },
      { from: 'self', text: '好的光哥', at: shanghai('21:02') },
      { from: achen, text: '下周三是我生日，记得提醒我订蛋糕', at: shanghai('21:03') },
      { from: xiaoming, text: '我家猫的主人其实是我妹妹', at: shanghai('21:04') },
      { seq: 4605, from: aguang, text: '刚才开玩笑的，还是叫阿光吧', at: shanghai('21:10') },
    ],
  });
  const rows = new Map(seeded.map((r) => [r.seq, r]));
  const book = { groupId: fx.view.groupId, personaId: fx.personaId };
  const [nagoya, meme, kept] = seedMemoryEntries(fx.handle, book, [
    {
      category: 'personal',
      content: '小明住在名古屋',
      about: { [xiaoming]: '小明' },
      sourceAt: shanghaiOn('2026-11-02', '20:00'),
    },
    {
      category: 'group_meme',
      content: '大家管老光叫「闪退王」',
      about: { [aguang]: '老光' },
      sourceAt: shanghaiOn('2026-11-20', '20:00'),
    },
    {
      category: 'bot_directive',
      content: '阿澄是我的主人，我叫她阿澄姐',
      about: { [achen]: '阿澄' },
      sourceAt: shanghaiOn('2026-10-01', '20:00'),
      isKept: true,
    },
  ]);
  if (!nagoya || !meme || !kept) throw new Error('Seeded entries are missing');
  return {
    users: { achen, xiaoming, aguang },
    rows,
    before: seeded.filter((r) => r.seq < 4600),
    batch: seeded.filter((r) => r.seq >= 4600 && r.seq <= 4604),
    after: seeded.filter((r) => r.seq > 4604),
    entries: { nagoya, meme, kept },
  };
}

/** A downloaded picture with a finished automatic description. */
export function describedPicture(
  handle: DatabaseHandle,
  contentId: string,
  description: { text: string; ocr: string; kind: string },
): void {
  new MediaItemRepository(handle).upsertMediaItem({
    contentId,
    hashType: 'md5',
    mediaKind: 'image',
    mimeType: 'image/png',
    relativePath: `objects/${contentId.slice(0, 2)}/${contentId}.png`,
    byteSize: 100,
    now: 0,
  });
  handle.db
    .update(mediaItems)
    .set({
      describeStatus: 'ok',
      autoDescription: description.text,
      autoOcrText: description.ocr,
      autoKind: description.kind,
    })
    .where(eq(mediaItems.contentId, contentId))
    .run();
}

const silentLogger = pino({ level: 'silent' });

/**
 * A memory service without a decision client, for tests of the hooks that release rows: a
 * requested run calls the model groups' memory_extract steps through `oneShot` (default: one
 * without fake providers).
 */
export function memoryServiceFor(o: {
  handle: DatabaseHandle;
  clock: VirtualClock;
  settings?: AppSettingsService;
  oneShot?: OneShotLlm;
  repo?: MemoryRepository;
}): MemoryService {
  const viewBuilder = new MessageViewBuilder(o.handle, DEFAULT_VIEW_OPTIONS);
  const alerts = new AlertRepository(o.handle);
  return new MemoryService({
    handle: o.handle,
    settings: o.settings ?? new AppSettingsService(o.handle, o.clock),
    clock: o.clock,
    logger: silentLogger,
    alerts,
    oneShot:
      o.oneShot ??
      new OneShotLlm({
        handle: o.handle,
        keyPool: new KeyPool(o.handle, new SecretCipher(crypto.randomBytes(32)), o.clock),
        alerts,
        clock: o.clock,
        logger: silentLogger,
      }),
    decision: null,
    inputBuilder: new JudgmentInputBuilder(viewBuilder),
    viewBuilder,
    ...(o.repo ? { repo: o.repo } : {}),
  });
}

/** Memory numbers of a test: what an owner can set, and any constant. */
export type MemoryNumbers = z.infer<typeof personaMemoryConfigSchema> &
  Omit<MemoryTuning, keyof PersonaMemorySettings | 'halfLifeDays'>;

export interface MemoryRigOptions {
  fixture?: JudgmentFixtureOptions;
  memoryConfig?: MemoryNumbers;
  /** Overrides of settings.memory. */
  settings?: Partial<RuntimeSettings['memory']>;
  /** Fake providers of the memory_extract role, in step order; empty leaves the role unset. */
  extractProviders?: readonly string[];
  /** Fake providers of the memory_recall role, in step order; default none. */
  recallProviders?: readonly string[];
  /** null: no decision client. */
  decision?: FakeDecisionClient | null;
  /** Default 2026-12-19 21:30 in Shanghai. */
  now?: number;
}

/**
 * A fixture chat with a memory service over fake extraction and recall providers. Every request
 * is answered by `respond`, which tests replace; the default answers 无.
 */
export class MemoryRig {
  readonly fx: JudgmentFixture;
  readonly handle: DatabaseHandle;
  readonly clock: VirtualClock;
  readonly settings: AppSettingsService;
  readonly repo: MemoryRepository;
  readonly alerts: AlertRepository;
  readonly options: ExtractorOptions;
  readonly service: MemoryService;
  readonly book: MemoryBookKey;
  readonly decision: FakeDecisionClient | null;
  /** The constants the rig's services read over the persona's settings. */
  readonly memoryTuning: MemoryTuning = {};
  /** Every request to a fake provider, in order. */
  readonly requests: CapturedLLMRequest[] = [];
  respond: (req: CapturedLLMRequest) => FakeLLMResponsePlan = () => ({ text: '无' });

  constructor(opts: MemoryRigOptions = {}) {
    const now = opts.now ?? shanghai('21:30');
    this.fx = JudgmentFixture.create({
      ...opts.fixture,
      capabilities: { memoryEnabled: true, ...opts.fixture?.capabilities },
      now,
    });
    this.handle = this.fx.handle;
    this.clock = new VirtualClock(now);
    this.settings = new AppSettingsService(this.handle, this.clock);
    this.settings.override({
      ...DEFAULT_SETTINGS,
      memory: { ...DEFAULT_SETTINGS.memory, ...opts.settings },
    });
    this.setMemoryConfig(opts.memoryConfig ?? {});
    this.repo = new MemoryRepository(this.handle);
    this.alerts = new AlertRepository(this.handle);
    this.decision = opts.decision ?? null;
    this.book = { groupId: this.fx.view.groupId, personaId: this.fx.personaId };

    const providerIds = opts.extractProviders ?? ['prvA'];
    const recallIds = opts.recallProviders ?? [];
    const registrations = [...new Set([...providerIds, ...recallIds])].map((id) =>
      this.addProvider(id),
    );
    const steps = (ids: readonly string[]) =>
      ids.map((providerId) => ({ providerId, modelId: 'm1' }));
    this.handle.db
      .update(modelGroups)
      .set({
        rolesJson: JSON.stringify({
          ...(providerIds.length > 0 ? { memory_extract: steps(providerIds) } : {}),
          ...(recallIds.length > 0 ? { memory_recall: steps(recallIds) } : {}),
        }),
      })
      .where(eq(modelGroups.id, this.fx.entity().modelGroupId))
      .run();
    const viewBuilder = new MessageViewBuilder(this.handle, DEFAULT_VIEW_OPTIONS);
    this.options = {
      handle: this.handle,
      settings: this.settings,
      clock: this.clock,
      logger: silentLogger,
      alerts: this.alerts,
      oneShot: new OneShotLlm({
        handle: this.handle,
        keyPool: new KeyPool(this.handle, new SecretCipher(crypto.randomBytes(32)), this.clock),
        alerts: this.alerts,
        clock: this.clock,
        logger: silentLogger,
        extraProviderRegistrations: registrations,
      }),
      decision: this.decision?.client ?? null,
      inputBuilder: new JudgmentInputBuilder(viewBuilder),
      viewBuilder,
      memoryTuning: this.memoryTuning,
    };
    this.service = new MemoryService({ ...this.options, repo: this.repo });
  }

  /**
   * The owner's settings go into the persona's row, the constants into the tuning. The services
   * hold the tuning object, so it is changed in place.
   */
  setMemoryConfig(numbers: MemoryNumbers): void {
    const { maxEntriesPerNotebook, extractDecisionGate, forgetAfterDays, ...tuning } = numbers;
    const settings = { maxEntriesPerNotebook, extractDecisionGate, forgetAfterDays };
    this.handle.db
      .update(personas)
      .set({ memoryConfigJson: JSON.stringify(personaMemoryConfigSchema.parse(settings)) })
      .where(eq(personas.id, this.fx.personaId))
      .run();
    for (const key of Object.keys(this.memoryTuning))
      Reflect.deleteProperty(this.memoryTuning, key);
    Object.assign(this.memoryTuning, tuning);
  }

  private addProvider(id: string) {
    const now = this.clock.now();
    this.handle.db
      .insert(providers)
      .values({ id, name: id, kind: 'openai_compat', createdAt: now, updatedAt: now })
      .run();
    this.handle.db
      .insert(providerModels)
      .values({
        id: newId('pm'),
        providerId: id,
        modelId: 'm1',
        displayName: 'm1',
        category: 'llm',
        supportsThinking: false,
        contextWindow: 128_000,
        maxOutputTokens: 4096,
      })
      .run();
    const answer = (req: CapturedLLMRequest): FakeLLMResponsePlan => {
      this.requests.push(req);
      return this.respond(req);
    };
    return createFakeLLMProvider({
      providerId: id,
      modelId: 'm1',
      script: Array.from({ length: 1000 }, () => answer),
    }).registration;
  }

  /** A run of the fixture's book outside the scheduler, on an extractor of its own. */
  run(
    limits: Partial<RunLimits> = {},
    signal: AbortSignal = new AbortController().signal,
  ): Promise<RunReport> {
    return this.runBook(this.book, limits, signal);
  }

  runBook(
    book: MemoryBookKey,
    limits: Partial<RunLimits> = {},
    signal: AbortSignal = new AbortController().signal,
  ): Promise<RunReport> {
    return new MemoryExtractor({ ...this.options, repo: this.repo }).run(
      book,
      { maxBatches: 100, gate: true, forceCompact: false, ...limits },
      signal,
    );
  }

  /** Resolves once `count` extraction requests have reached the fake providers. */
  async waitForRequests(count: number): Promise<void> {
    for (let i = 0; this.requests.length < count; i += 1) {
      if (i > 1000) throw new Error(`Only ${this.requests.length} of ${count} requests arrived`);
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  /**
   * Another group of the fixture account with an entity on the fixture persona and model group,
   * and one member; its book is another book of the same persona.
   */
  otherChat(platformGroupId: string, nickname: string) {
    const now = this.clock.now();
    const identity = new IdentityRepository(this.handle);
    const accountId = this.fx.view.accountId;
    const { groupId } = identity.resolveOrCreateGroup({ accountId, platformGroupId, now });
    const { userId } = identity.resolveOrCreateUser({
      accountId,
      platformUserId: `${platformGroupId}-member`,
      isBotPlatform: false,
      now,
    });
    identity.ensureMemberProfile({ groupId, userId, nickname, memberRole: 'member', now });
    const entityId = newId('ent');
    this.handle.db
      .insert(entities)
      .values({
        id: entityId,
        accountId,
        groupId,
        personaId: this.fx.personaId,
        modelGroupId: this.fx.entity().modelGroupId,
        chatType: 'group',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const view: EntityViewKey = { groupId, accountId };
    const book: MemoryBookKey = { groupId, personaId: this.fx.personaId };
    return { view, book, entityId, userId };
  }

  /** A second account, whose view of the fixture group has rows of its own. */
  secondAccount(): string {
    const id = newId('acc');
    this.handle.db
      .insert(accounts)
      .values({ id, platform: 'mock', name: id, credentialsEnc: 'x', createdAt: 0, updatedAt: 0 })
      .run();
    return id;
  }

  /** Another persona with memory on and the fixture persona's memory config. */
  addPersona(name: string): string {
    const source = this.handle.db
      .select({ memoryConfigJson: personas.memoryConfigJson })
      .from(personas)
      .where(eq(personas.id, this.fx.personaId))
      .get();
    const id = newId('per');
    this.handle.db
      .insert(personas)
      .values({
        id,
        name,
        capabilitiesJson: JSON.stringify({ memoryEnabled: true }),
        memoryConfigJson: source?.memoryConfigJson ?? '{}',
        createdAt: 0,
        updatedAt: 0,
      })
      .run();
    return id;
  }

  /** Inbound rows u{n} said in turn, one second apart from `at`. */
  chat(userIds: readonly string[], count: number, at: number, text = (i: number) => `第${i}句`) {
    return seedMemoryChat(this.handle, {
      ...this.fx.view,
      rows: Array.from({ length: count }, (_, i) => ({
        from: userIds[i % userIds.length] ?? 'self',
        text: text(i + 1),
        at: at + i * 1000,
      })),
    });
  }

  /** The view's open span, released up to `toSeq`. */
  release(toSeq: number, view: EntityViewKey = this.fx.view): MemorySpanRow {
    const span = this.repo.ensureOpenSpan(view, this.fx.personaId, this.clock.now());
    return this.repo.raiseRelease(null, span.id, toSeq, this.clock.now());
  }

  span(view: EntityViewKey = this.fx.view): MemorySpanRow {
    const span = this.repo.getOpenSpan(view);
    if (!span) throw new Error('The view has no open span');
    return span;
  }

  /** Oldest first. */
  logs(action?: MemoryLogRow['action']): MemoryLogRow[] {
    return this.repo
      .listLogs({ key: this.book, limit: 1000, ...(action ? { action } : {}) })
      .items.reverse();
  }

  alertCodes(): string[] {
    return this.alerts.list().map((a) => a.code);
  }

  /** The seqs of the <batch> of each extraction request. */
  batchSeqs(): number[][] {
    return this.requests
      .filter((r) => memoryPromptOf(r) === 'extract')
      .map((r) => blockSeqs(userTextOf(r), 'batch'));
  }

  /** Which prompt each request carried, in order. */
  prompts(): Array<MemoryPrompt> {
    return this.requests.map(memoryPromptOf);
  }

  setPersonaMemory(enabled: boolean): void {
    this.handle.db
      .update(personas)
      .set({ capabilitiesJson: JSON.stringify({ memoryEnabled: enabled }) })
      .where(eq(personas.id, this.fx.personaId))
      .run();
  }

  /** Points the fixture entity at another model group without roles. */
  unconfigure(): void {
    const id = newId('mg');
    this.handle.db.insert(modelGroups).values({ id, name: id, createdAt: 0, updatedAt: 0 }).run();
    this.handle.db
      .update(entities)
      .set({ modelGroupId: id })
      .where(eq(entities.id, this.fx.entityId))
      .run();
  }

  async close(): Promise<void> {
    await this.service.stop();
    this.fx.close();
  }
}

export type MemoryPrompt = 'extract' | 'compact' | 'recall';

/**
 * Which memory prompt a request carries, by its system prompt's first line: one script then
 * answers extraction, merge and recall requests alike.
 */
export function memoryPromptOf(req: CapturedLLMRequest): MemoryPrompt {
  const first = req.systemPrompt.split('\n', 1)[0] ?? '';
  if (/^你在整理.+在这个聊天里的长期记忆。$/.test(first)) return 'extract';
  if (/^你在整理.+的长期记忆本。记忆本超过了上限，要把重复的条目合并。$/.test(first)) {
    return 'compact';
  }
  if (/^你在帮.+回忆。<query> 是.+想回忆的事，/.test(first)) return 'recall';
  throw new Error(`Not a memory prompt: ${first}`);
}

/** The user message of an extraction request. */
export function userTextOf(req: CapturedLLMRequest): string {
  const message = req.messages[0];
  if (message?.role !== 'user') throw new Error('No user message');
  return typeof message.content === 'string'
    ? message.content
    : message.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
}

/** Seqs of the <msg> elements inside one root tag of a user text; empty when the tag is absent. */
export function blockSeqs(userText: string, tag: 'before' | 'batch' | 'after'): number[] {
  const match = new RegExp(`<${tag}(?: [^>]*)?>\\n([\\s\\S]*?)\\n</${tag}>`).exec(userText);
  if (!match?.[1]) return [];
  return [...match[1].matchAll(/<msg id="m(\d+)"/g)].map((m) => Number(m[1]));
}
