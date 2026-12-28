import type { JudgmentTuning } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import pino, { type Logger } from 'pino';
import { afterEach } from 'vitest';
import type { InboundMessageEvent } from '../adapters/platform.js';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { EntityRepository } from '../db/entities.js';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import { MessageRepository, type MessageRow } from '../db/messages.js';
import { accounts, alerts, entities, judgmentPoints, modelGroups, personas } from '../db/schema.js';
import { WakeupRepository } from '../db/wakeups.js';
import { Gateway } from '../gateway/gateway.js';
import type {
  IdleCompactionResult,
  PreparedSession,
  RunEntityTurnInput,
  RunEntityTurnResult,
  SteerDisposition,
  SteerInput,
  TurnOutcome,
  TurnRunner,
} from '../gateway/types.js';
import { JudgmentEngine } from '../judgment/engine.js';
import { JudgmentLogRepository } from '../judgment/log-repository.js';
import type { DescriptionWaiter } from '../judgment/media.js';
import { TurnMediaGate } from '../media/turn-media.js';
import type { MediaIngestService } from '../media/types.js';
import { MessageViewBuilder } from '../messages/message-view.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { DEFAULT_SETTINGS, type RuntimeSettings } from '../settings/runtime-settings.js';
import { VirtualClock } from '../util/virtual-clock.js';
import {
  createFakeDecisionClient,
  type FakeDecisionClient,
  type FakeDecisionClientOptions,
  noulAnswer,
  scoreAnswer,
} from './fake-decision.js';
import { DEFAULT_VIEW_OPTIONS } from './view-options.js';

export const silent = pino({ level: 'silent' });
export const SEC = 1000;
export const GROUP = 'GROUP_A';
export const IDLE = {
  phase: 'idle',
  pendingTriggerIds: [],
  judging: false,
  chimeMessageId: null,
  retrying: false,
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function turnResult(outcome: TurnOutcome): RunEntityTurnResult {
  return {
    outcome,
    snapshotId: null,
    error: null,
    steers: [],
    idleCompactAfterMs: null,
  };
}

/** A running fake turn: whether it streams, the steers it took and the steer calls it waits for. */
interface FakeTurn {
  started: boolean;
  reports: Array<{ steerId: string; delivered: boolean }>;
  inFlight: Promise<void>[];
}

export class FakeRunner implements TurnRunner {
  readonly calls: RunEntityTurnInput[] = [];
  readonly log: string[] = [];
  /** Outcomes of the next turns, in order; 'completed' once empty. */
  outcomes: TurnOutcome[] = [];
  /** Turns wait for release() or abortTurn() instead of finishing at once. */
  holdTurns = false;
  throwNext = false;
  /** What prepareSession reports. */
  restarted = false;
  toolNames: ReadonlySet<string> = new Set();
  thinkingSupported = false;
  autoVision = false;
  /** prepareSession waits for it, so messages can arrive before the turn reads the view. */
  prepareGate: Deferred<void> | null = null;
  readonly prepared: string[] = [];
  onRun: ((input: RunEntityTurnInput) => void) | null = null;
  /** Every steer call, whatever its disposition; not in `log`. */
  readonly steers: Array<{ entityId: string; input: SteerInput }> = [];
  /**
   * Dispositions of the next steer calls a streaming turn gets; 'undelivered' is queued and then
   * reported undelivered by the turn. 'not_taken' once empty, and always, without using one,
   * when no turn streams.
   */
  steerDispositions: Array<'queued' | 'undelivered' | 'not_taken'> = [];
  /**
   * Turns stream only after start(), as the session manager's do once pi has started the prompt;
   * otherwise they stream from runTurn on.
   */
  deferStart = false;
  /** steer waits for it, standing in for pi's input handlers. */
  steerGate: Deferred<void> | null = null;
  /** What every started turn reports as its idle-compaction delay. */
  idleCompactAfterMs: number | null = null;
  /**
   * Idle compactions wait for finishCompaction() or abortTurn() instead of finishing at once;
   * like a summary request that never answers on its own.
   */
  holdCompactions = false;
  /** Results of the next idle compactions that finish on their own; 'compacted' once empty. */
  compactResults: IdleCompactionResult[] = [];
  private readonly held = new Map<string, Deferred<TurnOutcome>>();
  private readonly turns = new Map<string, FakeTurn>();
  private readonly compactions = new Map<string, Deferred<IdleCompactionResult>>();

  async prepareSession(entityId: string): Promise<PreparedSession> {
    this.prepared.push(entityId);
    if (this.prepareGate) await this.prepareGate.promise;
    return {
      restarted: this.restarted,
      toolNames: this.toolNames,
      webSearch: this.toolNames.has('web_search') ? 'tool' : null,
      thinkingSupported: this.thinkingSupported,
      autoVision: this.autoVision,
    };
  }

  async runTurn(input: RunEntityTurnInput): Promise<RunEntityTurnResult> {
    this.calls.push(input);
    this.log.push(`run:${input.entityId}`);
    const turn: FakeTurn = { started: !this.deferStart, reports: [], inFlight: [] };
    this.turns.set(input.entityId, turn);
    let outcome: TurnOutcome;
    try {
      this.onRun?.(input);
      if (this.throwNext) {
        this.throwNext = false;
        throw new Error('runner exploded');
      }
      outcome = this.outcomes.shift() ?? 'completed';
      if (this.holdTurns) {
        const d = deferred<TurnOutcome>();
        this.held.set(input.entityId, d);
        outcome = await d.promise;
        this.held.delete(input.entityId);
      }
    } finally {
      this.turns.delete(input.entityId);
    }
    // Like the session manager: steers still queueing are awaited and then reported.
    await Promise.allSettled(turn.inFlight);
    this.log.push(`end:${input.entityId}:${outcome}`);
    return {
      ...turnResult(outcome),
      steers: turn.reports,
      idleCompactAfterMs: outcome === 'not_started' ? null : this.idleCompactAfterMs,
    };
  }

  /** Like the session manager, it refuses to overlap a turn. */
  async compactIdle(entityId: string): Promise<IdleCompactionResult> {
    if (this.turns.has(entityId) || this.compactions.has(entityId)) {
      throw new Error(`Entity ${entityId} has a running turn`);
    }
    this.log.push(`compact:${entityId}`);
    let result = this.compactResults.shift() ?? 'compacted';
    if (this.holdCompactions) {
      const d = deferred<IdleCompactionResult>();
      this.compactions.set(entityId, d);
      result = await d.promise;
      this.compactions.delete(entityId);
    }
    this.log.push(`compacted:${entityId}:${result}`);
    return result;
  }

  /** The held idle compaction ends with this result. */
  finishCompaction(entityId: string, result: IdleCompactionResult = 'compacted'): void {
    this.compactions.get(entityId)?.resolve(result);
  }

  async steer(entityId: string, input: SteerInput): Promise<SteerDisposition> {
    this.steers.push({ entityId, input });
    const turn = this.turns.get(entityId);
    const disposition = turn?.started ? (this.steerDispositions.shift() ?? 'not_taken') : null;
    if (!turn || disposition === null || disposition === 'not_taken') {
      if (this.steerGate) await this.steerGate.promise;
      return 'not_taken';
    }
    const queued = this.steerGate?.promise ?? Promise.resolve();
    turn.inFlight.push(queued);
    await queued;
    turn.reports.push({ steerId: input.steerId, delivered: disposition === 'queued' });
    return 'queued';
  }

  /** The held turn starts streaming. */
  start(entityId: string): void {
    const turn = this.turns.get(entityId);
    if (!turn) throw new Error(`No turn of ${entityId} is running`);
    turn.started = true;
  }

  release(entityId: string, outcome: TurnOutcome = 'completed'): void {
    this.held.get(entityId)?.resolve(outcome);
  }

  /**
   * Like the session manager, a turn aborted before its stream started did not start, and an
   * idle compaction ends aborted.
   */
  async abortTurn(entityId: string): Promise<void> {
    this.log.push(`abort:${entityId}`);
    this.compactions.get(entityId)?.resolve('aborted');
    const started = this.turns.get(entityId)?.started ?? true;
    this.held.get(entityId)?.resolve(started ? 'aborted' : 'not_started');
  }

  async resetEntitySession(entityId: string): Promise<void> {
    this.log.push(`reset:${entityId}`);
  }

  isRunning(entityId: string): boolean {
    return this.held.has(entityId) || this.compactions.has(entityId);
  }
}

class FakeMedia implements MediaIngestService {
  readonly enqueued: string[] = [];
  readonly waits: Array<{ ids: string[]; timeoutMs: number }> = [];
  gate: Deferred<void> | null = null;
  /** Downloads never finish: each wait ends at its timeout on this clock, like the real one's. */
  hangOn: VirtualClock | null = null;

  enqueueMessage(messageId: string): void {
    this.enqueued.push(messageId);
  }

  async waitForMessages(messageIds: readonly string[], timeoutMs: number): Promise<void> {
    this.waits.push({ ids: [...messageIds], timeoutMs });
    if (this.hangOn) await this.hangOn.sleep(timeoutMs);
    if (this.gate) await this.gate.promise;
  }

  async recoverPending(): Promise<{ requeued: number; expired: number }> {
    return { requeued: 0, expired: 0 };
  }

  async stop(): Promise<void> {}
}

/** The card resolver's queue and waits: each wait is recorded and, while `hold` is set, ends with it or at its timeout. */
class FakeCards {
  readonly enqueued: string[] = [];
  readonly waits: Array<{ ids: string[]; timeoutMs: number }> = [];
  hold: Deferred<void> | null = null;

  constructor(private readonly clock: VirtualClock) {}

  enqueueMessage(messageId: string): void {
    this.enqueued.push(messageId);
  }

  async waitForMessages(messageIds: readonly string[], timeoutMs: number): Promise<void> {
    this.waits.push({ ids: [...messageIds], timeoutMs });
    const hold = this.hold;
    if (!hold) return;
    await new Promise<void>((resolve) => {
      const timer = this.clock.setTimeout(resolve, timeoutMs);
      void hold.promise.then(() => {
        timer.cancel();
        resolve();
      });
    });
  }
}

/** The describer's waits: each is recorded and, while `hold` is set, ends with it or at its timeout. */
class FakeDescriber {
  readonly waits: Array<{ demand: 'reply' | 'judgment'; ids: string[]; timeoutMs: number }> = [];
  /** Waits end when it resolves, or at their timeout on the clock; null: they end at once. */
  hold: Deferred<void> | null = null;

  constructor(private readonly clock: VirtualClock) {}

  waiter(demand: 'reply' | 'judgment'): DescriptionWaiter {
    return {
      waitForDescriptions: async (messageIds, timeoutMs) => {
        this.waits.push({ demand, ids: [...messageIds], timeoutMs });
        const hold = this.hold;
        if (!hold) return;
        await new Promise<void>((resolve) => {
          const timer = this.clock.setTimeout(resolve, timeoutMs);
          void hold.promise.then(() => {
            timer.cancel();
            resolve();
          });
        });
      },
    };
  }
}

export function newTurnMedia(
  e: Pick<Env, 'handle' | 'media' | 'describer' | 'settings' | 'clock'>,
): TurnMediaGate {
  return new TurnMediaGate({
    handle: e.handle,
    describer: e.describer,
    downloads: e.media,
    settings: e.settings,
    clock: e.clock,
    viewBuilder: new MessageViewBuilder(e.handle, DEFAULT_VIEW_OPTIONS),
  });
}

interface Env {
  handle: DatabaseHandle;
  clock: VirtualClock;
  runner: FakeRunner;
  media: FakeMedia;
  describer: FakeDescriber;
  cards: FakeCards;
  settings: AppSettingsService;
  gateway: Gateway;
  accountId: string;
  personaId: string;
  modelGroupId: string;
  groupId: string;
  entityId: string;
  /** Set when the test judges messages; absent entities answer explicit signals only. */
  decision: FakeDecisionClient | null;
  judgment: JudgmentEngine | null;
  /** Judgment numbers of this test, constants included. */
  tuning: JudgmentTuning;
  logs: JudgmentLogRepository;
}

export let env: Env;
export let counter = 0;
const handles: DatabaseHandle[] = [];

afterEach(async () => {
  await env?.gateway.stop();
  for (const h of handles.splice(0)) h.close();
});

export function setup(
  opts: {
    judgment?: JudgmentTuning;
    gateway?: Partial<RuntimeSettings['gateway']>;
    /** Judges group messages with a fake decision client on the test clock. */
    decision?: Omit<FakeDecisionClientOptions, 'clock'>;
  } = {},
): Env {
  const handle = openDatabase(':memory:');
  handles.push(handle);
  const clock = new VirtualClock();
  const now = clock.now();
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
  const personaId = newId('per');
  handle.db
    .insert(personas)
    .values({
      id: personaId,
      name: '小助手',
      aliasesJson: JSON.stringify(['eku']),
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const modelGroupId = newId('mg');
  handle.db
    .insert(modelGroups)
    .values({ id: modelGroupId, name: 'mg', createdAt: now, updatedAt: now })
    .run();
  const groupId = new IdentityRepository(handle).resolveOrCreateGroup({
    accountId,
    platformGroupId: GROUP,
    platformGroupName: '测试群',
    now,
  }).groupId;

  const settings = new AppSettingsService(handle, clock);
  // At-only probes would fire in every test that advances past a minute; their own tests set it.
  settings.override({
    ...DEFAULT_SETTINGS,
    gateway: { ...DEFAULT_SETTINGS.gateway, atOnlyDetectSec: 0, ...opts.gateway },
  });
  const runner = new FakeRunner();
  const media = new FakeMedia();
  const describer = new FakeDescriber(clock);
  const cards = new FakeCards(clock);
  const decision = opts.decision ? createFakeDecisionClient({ ...opts.decision, clock }) : null;
  const tuning = opts.judgment ?? {};
  const judgment = decision ? newJudgment({ handle, settings, clock, tuning }, decision) : null;
  const partial = { handle, accountId, personaId, modelGroupId };
  env = {
    ...partial,
    clock,
    runner,
    media,
    describer,
    cards,
    settings,
    gateway: newGateway({
      handle,
      runner,
      media,
      describer,
      cards,
      settings,
      clock,
      judgment,
      tuning,
    }),
    tuning,
    groupId,
    entityId: addEntity(partial, groupId),
    decision,
    judgment,
    logs: new JudgmentLogRepository(handle),
  };
  return env;
}

export function newJudgment(
  e: Pick<Env, 'handle' | 'settings' | 'clock' | 'tuning'>,
  decision: FakeDecisionClient,
  media: {
    /** Media never arrives: the engine's waits end at their timeout on the test clock. */
    hangs?: boolean;
    /** Waits for descriptions here instead. */
    descriptions?: DescriptionWaiter;
  } = {},
): JudgmentEngine {
  const wait = async (_ids: readonly string[], timeoutMs: number) => {
    if (media.hangs) await e.clock.sleep(timeoutMs);
  };
  return new JudgmentEngine({
    handle: e.handle,
    client: decision.client,
    settings: e.settings,
    clock: e.clock,
    logger: silent,
    media: {
      readImage: async () => {
        throw new Error('no images in gateway tests');
      },
    },
    descriptions: media.descriptions ?? { waitForDescriptions: wait },
    downloads: { waitForMessages: wait },
    judgmentTuning: e.tuning,
  });
}

export function newGateway(
  e: Pick<
    Env,
    | 'handle'
    | 'runner'
    | 'media'
    | 'settings'
    | 'clock'
    | 'judgment'
    | 'tuning'
    | 'describer'
    | 'cards'
  >,
  parts: { turnMedia?: TurnMediaGate; logger?: Logger } = {},
): Gateway {
  return new Gateway({
    handle: e.handle,
    runner: e.runner,
    media: e.media,
    turnMedia: parts.turnMedia ?? newTurnMedia(e),
    cards: e.cards,
    wakeups: new WakeupRepository(e.handle),
    settings: e.settings,
    logger: parts.logger ?? silent,
    clock: e.clock,
    ...(e.judgment ? { judgment: e.judgment } : {}),
    judgmentTuning: e.tuning,
  });
}

/** A new gateway over the same database, as after a process restart. */
export function restart(): Gateway {
  env.gateway = newGateway(env);
  return env.gateway;
}

export function addEntity(
  e: Pick<Env, 'handle' | 'accountId' | 'personaId' | 'modelGroupId'>,
  groupId: string,
  chatType: 'group' | 'dm' = 'group',
): string {
  const id = newId('ent');
  const now = Date.now();
  e.handle.db
    .insert(entities)
    .values({
      id,
      accountId: e.accountId,
      groupId,
      personaId: e.personaId,
      modelGroupId: e.modelGroupId,
      chatType,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return id;
}

export function event(text: string, over: Partial<InboundMessageEvent> = {}): InboundMessageEvent {
  counter += 1;
  const isAtBot = over.isAtBot ?? false;
  return {
    accountId: env.accountId,
    eventType: isAtBot ? 'GROUP_AT_MESSAGE_CREATE' : 'GROUP_MESSAGE_CREATE',
    chatType: 'group',
    platformGroupId: GROUP,
    platformMsgId: `pm_${counter}`,
    platformUserId: 'USER_1',
    platformUsername: '小红',
    memberRole: 'member',
    isBotPlatform: false,
    isAtBot,
    msgIdx: `IDX_${counter}`,
    rawContent: text,
    normalizedContent: text,
    mentions: [],
    selfMentionIds: [],
    attachments: [],
    timestamp: env.clock.now(),
    ...over,
  };
}

export const at = (text = '在吗', over: Partial<InboundMessageEvent> = {}) =>
  event(text, { isAtBot: true, ...over });
export const chat = (text = '闲聊', over: Partial<InboundMessageEvent> = {}) => event(text, over);

/** The notice that a member came into the group; QQ tells nothing else about them. */
export function joined(platformUserId: string): InboundMessageEvent {
  const {
    platformUsername: _name,
    isBotPlatform: _bot,
    msgIdx: _idx,
    ...notice
  } = event('[加入了群聊]', {
    eventType: 'GROUP_MEMBER_ADD',
    platformUserId,
    memberEvent: 'join',
    rawContent: '',
  });
  return notice;
}

export async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export async function advance(ms: number): Promise<void> {
  await env.clock.advanceBy(ms);
  await flush();
}

export function row(id: string): MessageRow {
  const r = new MessageRepository(env.handle).getById(id);
  if (!r) throw new Error(`message ${id} missing`);
  return r;
}

export function cursor(entityId = env.entityId): number | null {
  const e = new EntityRepository(env.handle).get(entityId);
  if (!e) throw new Error('entity missing');
  return e.lastDeliveredSeq;
}

export function setCursor(value: number | null, entityId = env.entityId): void {
  env.handle.db
    .update(entities)
    .set({ lastDeliveredSeq: value })
    .where(eq(entities.id, entityId))
    .run();
}

export function replyTarget(input: RunEntityTurnInput | undefined): string | undefined {
  return /<reply_target>([^<]*)<\/reply_target>/.exec(input?.userMessage ?? '')?.[1];
}

export function msgIds(input: RunEntityTurnInput | undefined): string[] {
  return [...(input?.userMessage ?? '').matchAll(/<msg id="(m\d+)"/g)].map((m) => m[1] ?? '');
}

export function alertCodes(): string[] {
  return env.handle.db
    .select()
    .from(alerts)
    .all()
    .map((a) => a.code);
}

export const B: Partial<InboundMessageEvent> = {
  platformUserId: 'USER_2',
  platformUsername: '小蓝',
};

export function rule(match: string | RegExp, probability: number) {
  return { match, answer: noulAnswer(probability) };
}

export function decisionRequests() {
  if (!env.decision) throw new Error('the test has no decision client');
  return env.decision.requests;
}

export function point(messageId: string) {
  const p = env.handle.db
    .select()
    .from(judgmentPoints)
    .where(eq(judgmentPoints.messageId, messageId))
    .get();
  if (!p) throw new Error(`no point for ${messageId}`);
  return p;
}

export const C: Partial<InboundMessageEvent> = {
  platformUserId: 'USER_3',
  platformUsername: '小绿',
};
/** All chime mass on 「我能补充」: notLowest 1, so the excess is 1. */
export const CHIME_FULL = [0, 0, 1, 0];
export const STILL_LOW = [1, 0, 0];

export function scoreRule(match: string | RegExp, weights: readonly number[]) {
  return { match, answer: scoreAnswer(weights) };
}

/** A DM entity with the peer DM_USER, and a factory for the peer's messages. */
export function dmEntity(): { entityId: string; dm: (text: string) => InboundMessageEvent } {
  const identity = new IdentityRepository(env.handle);
  const now = env.clock.now();
  identity.resolveOrCreateUser({ accountId: env.accountId, platformUserId: 'DM_USER', now });
  const dmGroup = identity.resolveOrCreateGroup({
    accountId: env.accountId,
    platformGroupId: 'dm:DM_USER',
    now,
  }).groupId;
  return {
    entityId: addEntity(env, dmGroup, 'dm'),
    dm: (text) =>
      chat(text, {
        chatType: 'dm',
        eventType: 'C2C_MESSAGE_CREATE',
        platformGroupId: 'dm:DM_USER',
        platformUserId: 'DM_USER',
      }),
  };
}
