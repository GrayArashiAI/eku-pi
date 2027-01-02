import {
  type AlertCode,
  type AlertSeverity,
  type ChimeEnd,
  type JudgmentTuning,
  type MemberEvent,
  type OwnerMessage,
  type PersonaCapabilities,
  type PersonaJudgmentConfig,
  parsePersonaAliases,
  parsePersonaCapabilities,
  parsePersonaJudgmentConfig,
  type ThinkingLevel,
  type TriggerReason,
} from '@eku-pi/shared';
import { and, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type {
  InboundMessageEvent,
  PlatformAdapter,
  ReceiveScopeNotice,
} from '../adapters/platform.js';
import type { BiliCardResolver } from '../bilibili/cards.js';
import { type AlertInput, AlertRepository } from '../db/alerts.js';
import { chatNameOf } from '../db/chat-name.js';
import type { DatabaseHandle } from '../db/database.js';
import { EntityRepository, type EntityRow } from '../db/entities.js';
import { newId } from '../db/ids.js';
import { MessageRepository, type MessageRow, viewOf } from '../db/messages.js';
import { entities, groupMappings, personas } from '../db/schema.js';
import type { WakeupRepository } from '../db/wakeups.js';
import {
  COVERABLE_REASONS,
  type JudgmentEngine,
  JudgmentRequestTooLargeError,
  type OnMessageOutcome,
  type ReplyTools,
} from '../judgment/engine.js';
import { JudgmentLogRepository, type PointPatch } from '../judgment/log-repository.js';
import { chimePauseMs, effectiveMergeWindowMs } from '../judgment/pacing.js';
import type { ForwardedMedia } from '../media/forwarded-media.js';
import type { MediaUpdate, TurnMediaGate } from '../media/turn-media.js';
import type { MediaIngestService } from '../media/types.js';
import { visualMatchConfig } from '../media/visual-match.js';
import { RECALL_MEMORY_TOOL, type TurnMemory } from '../memory/note.js';
import type { GatewayMemoryPort } from '../memory/service.js';
import { MessageViewBuilder, type MessageViewContext } from '../messages/message-view.js';
import { readGroupOptions } from '../providers/role-chain.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import { INSPECT_MEDIA_TOOL } from '../tools/inspect-media.js';
import { untilAborted } from '../util/abort.js';
import { type Clock, type ClockWait, RealClock } from '../util/clock.js';
import { FiredWakeups } from './fired-wakeups.js';
import { IdleCompactions } from './idle-compaction.js';
import { InboundStore, type IngestTxResult } from './ingest.js';
import { EntityJudgmentQueue, type QueuedMessage } from './judgment-queue.js';
import { OwnerInbox, type OwnerMessageState, RESTARTED } from './owner-inbox.js';
import { ReceiveScopeTracker } from './receive-scope.js';
import { type PendingSend, SendApprovals } from './send-approvals.js';
import {
  type ActiveRun,
  assumedSpeaker,
  byRefSeq,
  bySeq,
  type ChimeWait,
  calledReason,
  chimeDetailOf,
  deferred,
  type EntityGatewayState,
  firstArrival,
  type GatewayPhase,
  isUnaskedNotice,
  mergeTrigger,
  NO_OUTCOME,
  NOTHING_LEFT,
  noteChimeMessages,
  notStartedReason,
  type PendingTrigger,
  pointIdsOf,
  type RunOutcome,
  type SenderInfo,
  type StartedTurn,
  type SteerRecord,
  type TurnSettlement,
} from './state.js';
import { styleHabits } from './style-habits.js';
import { modeOf, topReason, triggerKindSchema } from './trigger.js';
import {
  buildOwnerBatch,
  buildSteerBatch,
  buildTurnBatch,
  buildTurnNote,
  type TurnBatch,
} from './turn-input.js';
import type {
  RunEntityTurnInput,
  RunEntityTurnResult,
  SteerDisposition,
  TriggerRef,
  TurnRunner,
  WakeupRef,
} from './types.js';
import {
  batchFireAt,
  chimeEndVerdict,
  chimeFireAt,
  type DoneState,
  type SpeakerWait,
  type WaitConfig,
  waitConfigOf,
} from './waits.js';

type MediaWrite = 'claim' | 'record' | 'settle';

/** What a failed late-description write logs, named by the step that failed. */
const MEDIA_WRITE_FAILURES: Readonly<Record<MediaWrite, string>> = {
  claim: 'Failed to claim pending media updates',
  record: 'Failed to record pending media descriptions',
  settle: 'Failed to settle pending media updates',
};

export interface GatewayOptions {
  handle: DatabaseHandle;
  runner: TurnRunner;
  /** Downloads: queued at ingest, waited for before a steer. */
  media: MediaIngestService;
  /** The media wait before a turn, and late descriptions carried to the next turn. */
  turnMedia: TurnMediaGate;
  /** Bilibili cards: queued at ingest, waited for beside the media before a turn. */
  cards: Pick<BiliCardResolver, 'enqueueMessage' | 'waitForMessages'>;
  /** Fired wakeups wait here for a turn that delivers them. */
  wakeups: WakeupRepository;
  settings: AppSettingsService;
  logger: Logger;
  clock?: Clock;
  /** Absent: no entity has judgment, explicit signals only. */
  judgment?: JudgmentEngine;
  /** Absent: no backlog check after ingest. */
  memory?: GatewayMemoryPort;
  /** Absent: the files of a forwarded record are not downloaded before they are opened. */
  forwarded?: Pick<ForwardedMedia, 'keep'>;
  /** Judgment numbers of a replay or a test, over every persona's own. */
  judgmentTuning?: JudgmentTuning;
}

/**
 * trigger: a reply to the message is pending now; judgment: it waits for an on_message request;
 * context: neither, it is only read as context.
 */
export type IngestRoute = 'trigger' | 'judgment' | 'context';

export interface IngestResult {
  messageId: string;
  seq: number;
  inserted: boolean;
  /** The entity of the message's view, enabled or not; null when the chat has none. */
  entityId: string | null;
  route: IngestRoute;
}

export interface EntityGatewaySnapshot {
  phase: GatewayPhase;
  /** Triggers waiting for a turn, steers not yet queued into the running turn included. */
  pendingTriggerIds: string[];
  /** An on_message request is queued or in flight. */
  judging: boolean;
  /** The message of the chime wait. */
  chimeMessageId: string | null;
  /** Waits to try a turn again that could not start. */
  retrying: boolean;
}
const pointRouteSchema = z.enum(['judged', 'fallback']);

/**
 * settled() gives up after work has restarted this many times: a gateway that keeps starting new
 * work without outside input is a bug.
 */
const SETTLE_MAX_ROUNDS = 10_000;

/**
 * Stores every inbound message, decides which ones she answers, and runs at most one turn per
 * entity at a time. Explicit signals (DM, @, reply) are triggers at once; with judgment configured,
 * every human group message is judged in merged on_message requests, whose verdicts add called
 * and follow triggers, or start a chime wait that speaks once the group pauses. A batch waits
 * until each speaker has finished (waitMax at most) and is delivered once through the entity's
 * cursor. Triggers that arrive during a turn are steered into it while it streams; otherwise
 * they wait for a follow-up turn.
 */
export class Gateway {
  private readonly handle: DatabaseHandle;
  private readonly runner: TurnRunner;
  private readonly media: MediaIngestService;
  private readonly turnMedia: TurnMediaGate;
  private readonly cards: GatewayOptions['cards'];
  private readonly wakeups: WakeupRepository;
  private readonly settings: AppSettingsService;
  private readonly logger: Logger;
  private readonly clock: Clock;
  private readonly judgment: JudgmentEngine | null;
  private readonly judgmentTuning: JudgmentTuning | undefined;
  private readonly memory: GatewayMemoryPort | null;
  private readonly forwarded: Pick<ForwardedMedia, 'keep'> | null;
  private readonly messages: MessageRepository;
  private readonly entities: EntityRepository;
  private readonly alerts: AlertRepository;
  private readonly logs: JudgmentLogRepository;
  private readonly viewBuilder: MessageViewBuilder;
  private readonly adapters = new Map<string, PlatformAdapter>();
  private readonly states = new Map<string, EntityGatewayState>();
  private readonly idleCompactions: IdleCompactions;
  /** Entity id -> nesting depth of quiesce/forget/reset calls holding it. */
  private readonly suspended = new Map<string, number>();
  private readonly inbound: InboundStore;
  /** Which messages the platform pushes for each group; see receive-scope.ts. */
  private readonly receiveScopes: ReceiveScopeTracker;
  /** Entity id -> persona id and updated_at whose invalid judgment config was reported. */
  private readonly configAlerts = new Map<string, string>();
  private readonly firedWakeups: FiredWakeups;
  private readonly ownerInbox: OwnerInbox;
  private readonly sendApprovals: SendApprovals;
  /** Judgment requests and turn segments in progress; see settled(). */
  private inFlight = 0;
  /** settled() calls waiting for inFlight to return to zero. */
  private settleWaiters: Array<() => void> = [];
  private stopped = false;
  /** Runs a wait of counted work outside the count, then counts the work again; see settled(). */
  private readonly clockWait: ClockWait = async (wait) => {
    this.leaveFlight();
    try {
      return await wait();
    } finally {
      this.inFlight += 1;
    }
  };

  constructor(opts: GatewayOptions) {
    this.handle = opts.handle;
    this.runner = opts.runner;
    this.media = opts.media;
    this.turnMedia = opts.turnMedia;
    this.cards = opts.cards;
    this.wakeups = opts.wakeups;
    this.settings = opts.settings;
    this.logger = opts.logger;
    this.clock = opts.clock ?? new RealClock();
    this.judgment = opts.judgment ?? null;
    this.judgmentTuning = opts.judgmentTuning;
    this.memory = opts.memory ?? null;
    this.forwarded = opts.forwarded ?? null;
    this.messages = new MessageRepository(opts.handle);
    this.entities = new EntityRepository(opts.handle);
    this.alerts = new AlertRepository(opts.handle);
    const view = { visualMatch: () => visualMatchConfig(opts.settings.get().media) };
    this.logs = new JudgmentLogRepository(opts.handle);
    this.viewBuilder = new MessageViewBuilder(opts.handle, view);
    this.inbound = new InboundStore({
      handle: opts.handle,
      settings: opts.settings,
      logger: opts.logger,
      clock: this.clock,
      getAdapter: (accountId) => this.adapters.get(accountId),
      triggerPersonaOf: (entity) => this.loadTriggerPersona(entity),
    });
    this.idleCompactions = new IdleCompactions({
      runner: opts.runner,
      logger: opts.logger,
      clock: this.clock,
      mayRun: (entityId) => {
        const phase = this.states.get(entityId)?.phase;
        return (
          phase !== 'waiting' &&
          phase !== 'running' &&
          !this.stopped &&
          !this.isSuspended(entityId) &&
          this.entities.get(entityId)?.enabled === true
        );
      },
    });
    this.firedWakeups = new FiredWakeups({
      handle: opts.handle,
      wakeups: opts.wakeups,
      settings: opts.settings,
      logger: opts.logger,
      clock: this.clock,
      capabilitiesOf: (personaId) => this.personaCapabilities(personaId),
      alert: (...args) => this.alert(...args),
    });
    this.ownerInbox = new OwnerInbox(opts.handle);
    this.sendApprovals = new SendApprovals({
      clock: this.clock,
      waitMs: () => opts.settings.get().gateway.sendApprovalWaitSec * 1000,
      isAwaited: (entityId) => {
        const state = this.states.get(entityId);
        return (
          this.ownerInbox.hasQueued(entityId) ||
          (state !== undefined && (state.triggers.length > 0 || state.wakeupPending))
        );
      },
    });
    this.receiveScopes = new ReceiveScopeTracker({
      handle: opts.handle,
      settings: opts.settings,
      clock: this.clock,
      logger: opts.logger,
      getAdapter: (accountId) => this.adapters.get(accountId),
      alert: (...args) => this.alert(...args),
    });
  }

  registerAdapter(adapter: PlatformAdapter): void {
    this.adapters.set(adapter.accountId, adapter);
  }

  unregisterAdapter(accountId: string): void {
    this.adapters.delete(accountId);
  }

  getAdapter(accountId: string): PlatformAdapter | undefined {
    return this.adapters.get(accountId);
  }

  /** An adapter learned something about which messages its groups deliver. */
  noteReceiveScope(accountId: string, notice: ReceiveScopeNotice): void {
    this.receiveScopes.note(accountId, notice);
  }

  /** Asks the platform which messages the entity's group delivers. Never throws. */
  recheckReceiveScope(entityId: string): Promise<void> {
    return this.receiveScopes.recheck(entityId);
  }

  /** Takes in what the platform pushed; null for a member notice the persona does not record. */
  receive(event: InboundMessageEvent): IngestResult | null {
    if (event.memberEvent !== undefined && !this.recordsMemberEvent(event, event.memberEvent)) {
      return null;
    }
    return this.ingest(event);
  }

  private recordsMemberEvent(event: InboundMessageEvent, kind: MemberEvent): boolean {
    const entity = this.handle.db
      .select({ personaId: entities.personaId })
      .from(groupMappings)
      .innerJoin(
        entities,
        and(
          eq(entities.groupId, groupMappings.groupId),
          eq(entities.accountId, groupMappings.accountId),
        ),
      )
      .where(
        and(
          eq(groupMappings.accountId, event.accountId),
          eq(groupMappings.platformGroupId, event.platformGroupId),
        ),
      )
      .get();
    if (!entity) return false;
    const { joinNotices, leaveNotices } = this.personaCapabilities(entity.personaId);
    return kind === 'join' ? joinNotices : leaveNotices;
  }

  /**
   * Stores the message and routes it. Synchronous and never waits for a judgment or a turn;
   * throws only when the message could not be stored, so the caller can mark the inbox row failed.
   */
  ingest(event: InboundMessageEvent): IngestResult {
    const now = this.clock.now();
    const tx = this.inbound.store(event, now);

    if (tx.inserted) this.afterInsert(event, tx);
    else if (event.eventType === 'GROUP_MESSAGE_CREATE' && tx.entity) {
      // The plain copy of an @ push: the group delivers every message.
      this.receiveScopes.notePlainCopy(tx.entity.id, tx.messageId);
    }

    let route: IngestRoute = 'context';
    if (tx.entity && tx.notify && tx.personaValid) {
      try {
        const row = this.requireRow(tx.messageId);
        route = tx.inserted
          ? this.routeMessage(tx.entity, row, tx.sender, now)
          : this.routeRaise(tx.entity, row, tx.sender, now);
      } catch (err) {
        // The message is stored; a routing failure must not mark the inbox row failed.
        this.logger.error({ err, entityId: tx.entity.id }, 'Failed to route a message');
      }
    }
    if (this.memory && tx.inserted && tx.entity?.enabled) {
      try {
        this.memory.noteInbound(tx.entity, tx.seq);
      } catch (err) {
        // The message is stored; a failed backlog check is caught up by a later message.
        this.logger.error({ err, entityId: tx.entity.id }, 'Memory backlog check failed');
      }
    }
    return {
      messageId: tx.messageId,
      seq: tx.seq,
      inserted: tx.inserted,
      entityId: tx.entity?.id ?? null,
      route,
    };
  }

  /**
   * What the owner writes to her outside the chat gets a turn of its own: at once while the entity is
   * idle, otherwise right after the wait or turn that goes on. null while the entity is halted.
   */
  sendOwnerMessage(entityId: string, text: string): OwnerMessage | null {
    if (this.stopped || this.isSuspended(entityId)) return null;
    const message = this.ownerInbox.add(entityId, text, this.clock.now());
    const state = this.stateOf(entityId);
    if (state.phase === 'idle') this.fireOwner(entityId, state);
    else this.sendApprovals.supersede(entityId);
    return message;
  }

  /** Those no turn has finished with, oldest first. */
  ownerMessages(entityId: string): readonly OwnerMessage[] {
    return this.ownerInbox.list(entityId);
  }

  /** What became of a message; undefined when that is not known any more. */
  ownerMessage(id: string): OwnerMessageState | undefined {
    return this.ownerInbox.find(id);
  }

  /** false when a turn already has the message, or there is none. */
  removeOwnerMessage(entityId: string, id: string): boolean {
    return this.ownerInbox.remove(entityId, id);
  }

  /** What she wants to say in the chat while she answers the owner, until the owner decides. */
  pendingSend(entityId: string): PendingSend | null {
    return this.sendApprovals.get(entityId);
  }

  /** false when the send no longer waits. */
  decideSend(entityId: string, id: string, approved: boolean): boolean {
    return this.sendApprovals.decide(entityId, id, approved);
  }

  /** Routes a stored inbound row as if it had just arrived (judgment:replay). */
  routeStored(messageId: string): IngestRoute {
    const row = this.requireRow(messageId);
    if (row.accountId === null || row.userId === null) return 'context';
    const entity = this.entities.findByView(row.accountId, row.groupId);
    if (!entity) return 'context';
    if (this.loadTriggerPersona(entity) === null) return 'context';
    return this.routeMessage(entity, row, this.inbound.senderOf(row.userId), this.clock.now());
  }

  /**
   * Marks chime waits a restart cut short, then reschedules what was stored but never delivered:
   * explicit triggers, called and follow points no turn delivered, and (with judgment) messages
   * that were never judged. Runs before any adapter starts.
   */
  recoverOnStart(): void {
    this.ownerInbox.failInterrupted();
    const now = this.clock.now();
    const interrupted = this.logs.markInterruptedChimes(now);
    if (interrupted > 0) this.logger.info({ interrupted }, 'Marked interrupted chime waits');
    for (const entity of this.entities.listEnabled()) this.recoverEntity(entity, now);
    // Wakeups that fired before the stop, or during the wakeup service's own recovery.
    for (const entityId of this.wakeups.entitiesWithFired()) this.notifyWakeups(entityId);
  }

  /**
   * The entity's wakeups fired: the next turn delivers them. An idle entity gets that turn now;
   * a waiting batch takes them along, a chime wait or a running turn hands them to the turn that
   * follows. Wakeups are never steered into a running turn.
   */
  notifyWakeups(entityId: string): void {
    // Startup, or the resume of a suspension, notifies again.
    if (this.stopped || this.isSuspended(entityId)) return;
    try {
      // Rows a starting turn already holds are its own; they are not settled under it.
      const held = this.states.get(entityId)?.run?.wakeups ?? [];
      if (this.firedWakeups.settle(entityId, this.clock.now(), held).length === 0) return;
      const state = this.stateOf(entityId);
      state.wakeupPending = true;
      this.sendApprovals.noteAwaited(entityId);
      if (state.phase === 'idle') {
        state.phase = 'waiting';
        this.schedule(entityId, state);
      }
    } catch (err) {
      // The rows stay fired; the next notify or restart delivers them.
      this.logger.error({ err, entityId }, 'Failed to take up fired wakeups');
    }
  }

  /**
   * Stops the entity, lets the runner extract memory and drop the pi session, and moves the
   * cursor to the newest message, so the next turn starts fresh with nothing re-delivered; the
   * late descriptions waiting for the old session go too.
   */
  async resetEntity(entityId: string): Promise<void> {
    const entity = this.entities.get(entityId);
    if (!entity) throw new Error(`Unknown entity ${entityId}`);
    this.suspend(entityId);
    try {
      await this.halt(entityId);
      await this.runner.resetEntitySession(entityId);
      const current = this.entities.get(entityId);
      if (!current) throw new Error(`Entity ${entityId} was deleted during the reset`);
      const maxSeq = this.messages.maxSeqInView(viewOf(current));
      if (
        !this.entities.compareAndSetDeliveredSeq(
          entityId,
          current.lastDeliveredSeq,
          maxSeq,
          this.clock.now(),
        )
      ) {
        throw new Error(`Cursor of entity ${entityId} changed during the reset`);
      }
      this.turnMedia.clearEntity(entityId);
    } finally {
      this.dropState(entityId);
      this.resume(entityId);
      this.renotifyFired(entityId);
    }
  }

  /** The entity was disabled or deleted: cancel its timers and judgment, abort its turn, forget it. */
  async forgetEntity(entityId: string): Promise<void> {
    this.suspend(entityId);
    try {
      await this.halt(entityId);
    } finally {
      this.dropState(entityId);
      this.resume(entityId);
      // A disabled entity's fired rows end as missed through this.
      this.renotifyFired(entityId);
    }
  }

  /**
   * Marks the entities suspended (ingest still stores messages but routes none of them), cancels
   * their timers and judgments, aborts running turns and awaits them, runs fn synchronously, then
   * drops their state and lifts the suspension, also when fn throws. When fn throws, what is still
   * undelivered above each cursor is scheduled again; an aborted turn is not retried.
   */
  async quiesce<T>(entityIds: readonly string[], fn: () => T): Promise<T> {
    const ids = [...new Set(entityIds)];
    for (const id of ids) this.suspend(id);
    let completed = false;
    try {
      await Promise.all(ids.map((id) => this.halt(id)));
      const result = fn();
      completed = true;
      return result;
    } finally {
      for (const id of ids) {
        this.dropState(id);
        this.resume(id);
      }
      // halt dropped the pending triggers and judgments, and ingest skipped what arrived
      // meanwhile. After a failed fn the stored cursors and points tell what is still
      // undelivered; nothing else would schedule it before a restart.
      if (!completed) this.rescheduleFromStore(ids);
      for (const id of ids) this.renotifyFired(id);
    }
  }

  /**
   * Resolves once the entity is idle, has no judgment queued or in flight and no idle compaction
   * running, also when its state was already released.
   */
  async whenIdle(entityId: string): Promise<void> {
    while (true) {
      const state = this.states.get(entityId);
      if (state && !this.isIdle(state)) {
        await new Promise<void>((resolve) => {
          state.idleWaiters.push(resolve);
        });
      }
      const compaction = this.idleCompactions.running(entityId);
      if (!compaction) return;
      // A turn that starts meanwhile aborts the compaction, so the state is checked again.
      await compaction;
    }
  }

  /**
   * Test and replay hook: resolves when no judgment request (engine call through applying its
   * verdicts) and no turn segment before or after runner.runTurn is in progress, checking after
   * one macrotask and, while work is in progress, again each time it ends. The runTurn await
   * itself is not counted, because a replay turn spends it on the virtual clock, and neither is
   * the runner's compactIdle (its summary request may wait for the clock; whenIdle waits for it)
   * nor a wait that a clock timer ends (the media waits before a turn, a steer and a judgment
   * request): the clock must be able to reach that timer while the work waits. Real I/O inside
   * the counted parts (media reads, a live decision request) is waited for, however long it takes.
   */
  async settled(): Promise<void> {
    for (let i = 0; i < SETTLE_MAX_ROUNDS; i += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (this.inFlight === 0) return;
      await new Promise<void>((resolve) => this.settleWaiters.push(resolve));
    }
    throw new Error(`The gateway did not settle within ${SETTLE_MAX_ROUNDS} rounds of work`);
  }

  getState(entityId: string): EntityGatewaySnapshot {
    const state = this.states.get(entityId);
    if (!state) {
      return {
        phase: 'idle',
        pendingTriggerIds: [],
        judging: false,
        chimeMessageId: null,
        retrying: false,
      };
    }
    const retryAt = state.triggers.length > 0 ? state.retryAt : state.wakeupRetryAt;
    return {
      phase: state.phase,
      pendingTriggerIds: [...state.triggers, ...(state.run?.pendingSteer ?? [])].map(
        (t) => t.ref.messageId,
      ),
      judging: state.queue.busy,
      chimeMessageId: state.chime?.trigger.ref.messageId ?? null,
      retrying: state.phase === 'waiting' && (retryAt ?? 0) > this.clock.now(),
    };
  }

  /**
   * Cancels timers and judgments, aborts running turns and idle compactions and awaits them.
   * Later messages are stored only.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    this.receiveScopes.stop();
    const ids = [...this.states.keys()];
    // An idle compaction runs for an entity whose state may already be released.
    const halted = new Set([...ids, ...this.idleCompactions.entityIds()]);
    await Promise.all([...halted].map((id) => this.halt(id)));
    for (const id of ids) this.dropState(id);
  }

  // === Ingest ===

  /** Side effects of a committed new row; none of them may fail the ingest. */
  private afterInsert(event: InboundMessageEvent, tx: IngestTxResult): void {
    if (tx.hasPendingMedia) {
      try {
        this.media.enqueueMessage(tx.messageId);
      } catch (err) {
        this.logger.error({ err, messageId: tx.messageId }, 'Failed to enqueue media download');
      }
    }
    if (tx.hasPendingCards) {
      try {
        this.cards.enqueueMessage(tx.messageId);
      } catch (err) {
        this.logger.error({ err, messageId: tx.messageId }, 'Failed to enqueue a Bilibili card');
      }
    }
    if (event.forwardedFiles && tx.entity?.enabled) this.forwarded?.keep(event.forwardedFiles);
    if (event.chatType === 'group' && tx.needsGroupName) {
      void this.inbound.fetchGroupName(event.accountId, event.platformGroupId);
    }
    if (!tx.entity) return;
    if (event.eventType === 'GROUP_MESSAGE_CREATE') {
      this.receiveScopes.notePlainPush(tx.entity);
    } else if (
      event.eventType === 'GROUP_AT_MESSAGE_CREATE' &&
      tx.entity.enabled &&
      !this.isSuspended(tx.entity.id)
    ) {
      this.receiveScopes.noteAtPush(tx.entity, tx.messageId);
    }
  }

  // === Routing ===

  /** Whether the entity routes the row at all: running, enabled, an inbound row young enough. */
  private accepts(entity: EntityRow, row: MessageRow, now: number): boolean {
    if (this.stopped || !entity.enabled || this.isSuspended(entity.id)) return false;
    if (row.direction !== 'in' || row.userId === null) return false;
    if (isUnaskedNotice(entity, row)) return false;
    // A late push or a replayed inbox row is kept as context only.
    const maxAgeMs = this.settings.get().gateway.triggerMaxAgeSec * 1000;
    return row.createdAt >= now - maxAgeMs;
  }

  /** Group chats whose model group has a usable decision step judge every human message. */
  isJudged(entity: EntityRow): boolean {
    return entity.chatType === 'group' && (this.judgment?.isConfigured(entity) ?? false);
  }

  /**
   * A new inbound row: DMs and allowed bot @s are triggers at once; without judgment, so are the
   * explicit signals; with judgment, every human group message is queued and @/reply are
   * triggers at once as well.
   */
  private routeMessage(
    entity: EntityRow,
    row: MessageRow,
    sender: SenderInfo,
    now: number,
  ): IngestRoute {
    if (!this.accepts(entity, row, now)) return 'context';
    // The waits come from this config, so an invalid one schedules nothing at all.
    if (!this.judgmentConfig(entity)) return 'context';
    const userId = row.userId;
    if (userId === null) throw new Error('unreachable: accepts() checked the sender');
    const signal = triggerKindSchema.nullable().parse(row.triggerKind);
    const trigger = (reason: TriggerReason): PendingTrigger => ({
      ref: this.refOf(row, reason, sender, null),
      arrivedAt: now,
      retried: false,
    });

    if (entity.chatType === 'dm' || sender.isBot) {
      // Bots are never judged and never move a speaker's wait; their @ counts only when allowed,
      // which computeTrigger already decided.
      if (signal === null) return 'context';
      this.addTrigger(
        entity.id,
        this.stateOf(entity.id),
        trigger(signal),
        assumedSpeaker(now),
        true,
      );
      return 'trigger';
    }

    if (!this.isJudged(entity)) {
      const state = this.states.get(entity.id);
      if (state) this.noteSpeakerMessage(state, userId, now, false);
      if (signal === null) {
        if (state) this.reschedule(entity.id, state);
        return 'context';
      }
      this.addTrigger(
        entity.id,
        this.stateOf(entity.id),
        trigger(signal),
        assumedSpeaker(now),
        true,
      );
      return 'trigger';
    }

    const state = this.stateOf(entity.id);
    state.queue.add({ row, signal, raisedInFlight: null, arrivedAt: now, recovered: false });
    // A batch that is due waits for the messages that arrived by then, this one included.
    if (state.dueAt !== null && now <= state.dueAt) state.queue.flushNow();
    this.noteSpeakerMessage(state, userId, now, true);
    if (signal === 'at' || signal === 'reply') {
      // During a turn it is steered once its verdict says whether the sender is done.
      this.addTrigger(
        entity.id,
        state,
        trigger(signal),
        { ...assumedSpeaker(now), done: 'pending' },
        false,
      );
      return 'trigger';
    }
    this.reschedule(entity.id, state);
    return 'judgment';
  }

  /**
   * A duplicate push raised the stored kind (QQ's second copy carries the @). An @ or reply is
   * answered whichever copy carries it and whatever stage the first copy's judgment is at; a
   * raise to alias only updates the stored kind of a judged message.
   */
  private routeRaise(
    entity: EntityRow,
    row: MessageRow,
    sender: SenderInfo,
    now: number,
  ): IngestRoute {
    if (!this.accepts(entity, row, now)) return 'context';
    if (!this.judgmentConfig(entity)) return 'context';
    const signal = triggerKindSchema.parse(row.triggerKind);
    const trigger = (pointId: string | null): PendingTrigger => ({
      ref: this.refOf(row, signal, sender, pointId),
      arrivedAt: now,
      retried: false,
    });
    if (!this.isJudged(entity) || sender.isBot) {
      this.addTrigger(entity.id, this.stateOf(entity.id), trigger(null), assumedSpeaker(now), true);
      return 'trigger';
    }
    if (signal === 'alias' || signal === 'dm') return 'context';

    const state = this.stateOf(entity.id);
    let pointId: string | null = null;
    let done: DoneState = 'pending';
    if (!state.queue.raiseSignal(row.id, signal)) {
      const point = this.logs.getPointByMessage(row.id);
      if (point) {
        this.updatePoint(entity.id, point.id, { signal, decision: 'called' }, now);
        pointId = point.id;
        // No verdict is coming for it any more.
        done = 'assumed';
      } else {
        state.queue.add({ row, signal, raisedInFlight: null, arrivedAt: now, recovered: false });
      }
    }
    // A message with a point gets no verdict any more, so it is steered at once.
    this.addTrigger(
      entity.id,
      state,
      trigger(pointId),
      { ...assumedSpeaker(now), done },
      pointId !== null,
    );
    return 'trigger';
  }

  /** A new message from someone with a pending trigger restarts their wait. */
  private noteSpeakerMessage(
    state: EntityGatewayState,
    userId: string,
    now: number,
    judged: boolean,
  ): void {
    const speaker = state.speakers.get(userId);
    if (!speaker) return;
    speaker.lastArrivedAt = now;
    if (judged) speaker.done = 'pending';
  }

  /**
   * Pushes the trigger and its speaker (a speaker already waiting keeps their state), then moves
   * an idle entity to waiting and (re)arms the batch timer; a chime wait is upgraded into the
   * batch. During a turn a trigger that may be answered now (`steer`: a verdict, a DM, an
   * explicit signal nobody judges) is steered into it; the others, and every trigger after the
   * turn ended, wait for the follow-up turn.
   */
  private addTrigger(
    entityId: string,
    state: EntityGatewayState,
    trigger: PendingTrigger,
    speaker: SpeakerWait,
    steer: boolean,
  ): void {
    const userId = trigger.ref.userId;
    if (userId !== null) {
      const known = state.speakers.get(userId);
      if (!known) state.speakers.set(userId, speaker);
      else if (trigger.ref.reason !== 'follow') known.followOnly = false;
    }
    const run = state.run;
    if (steer && state.phase === 'running' && run && !run.closed) {
      this.queueSteer(entityId, state, run, trigger);
      return;
    }
    if (state.phase === 'chime') this.upgradeChime(entityId, state);
    this.pushTrigger(state, trigger);
    this.sendApprovals.noteAwaited(entityId);
    if (state.phase === 'idle') state.phase = 'waiting';
    this.reschedule(entityId, state);
  }

  /** Deduplicates by message id (mergeTrigger). */
  private pushTrigger(state: EntityGatewayState, trigger: PendingTrigger): void {
    const index = state.triggers.findIndex((t) => t.ref.messageId === trigger.ref.messageId);
    const known = state.triggers[index];
    if (known) state.triggers[index] = mergeTrigger(known, trigger);
    else state.triggers.push(trigger);
  }

  // === Judgment ===

  /**
   * One batch of the entity's queue; never rejects. A batch whose questions do not fit in one
   * decision request is sent as consecutive requests of the oldest messages, each applied before
   * the next is planned, like a window above judgmentMaxMessagesPerRequest.
   */
  private async judgeBatch(
    entityId: string,
    state: EntityGatewayState,
    batch: readonly QueuedMessage[],
    signal: AbortSignal,
  ): Promise<void> {
    this.inFlight += 1;
    let pending = [...batch].sort(bySeq);
    try {
      const engine = this.judgment;
      if (!engine) throw new Error('unreachable: messages are queued only with a judgment engine');
      let take = pending.length;
      while (pending.length > 0) {
        const entity = this.entities.get(entityId);
        if (!entity?.enabled) return;
        const part = pending.slice(0, take);
        const chime = state.chime
          ? { messageId: state.chime.trigger.ref.messageId, seq: state.chime.trigger.ref.seq }
          : null;
        let outcome: OnMessageOutcome;
        try {
          outcome = await engine.judgeMessages(
            {
              entity,
              messages: part.map((m) => ({ row: m.row, signal: m.signal })),
              chime,
              allowChime:
                (state.phase === 'idle' || this.sendApprovals.isOverdue(entityId)) &&
                state.triggers.length === 0 &&
                !state.chime,
              recovered: part.some((m) => m.recovered),
              // The chat sees nothing of a turn that answers the owner.
              runningTurnStartedAt: state.run?.owner === null ? state.run.startedAt : null,
              clockWait: this.clockWait,
            },
            signal,
          );
        } catch (err) {
          if (err instanceof JudgmentRequestTooLargeError && err.fits > 0) {
            take = Math.min(err.fits, part.length - 1);
            continue;
          }
          throw err;
        }
        if (signal.aborted) return;
        this.applyOnMessage(entityId, state, part, outcome, chime?.messageId ?? null);
        pending = pending.slice(part.length);
        take = pending.length;
      }
    } catch (err) {
      if (signal.aborted) return;
      this.logger.error({ err, entityId }, 'Judging messages failed');
      this.alert('GATEWAY_JUDGMENT_FAILED', 'error', '消息判断出错，这批消息按未判断处理', {
        entityId,
        messageIds: pending.map((m) => m.row.id),
        error: String(err),
      });
      try {
        this.markJudgmentFailed(entityId, state, pending);
      } catch (inner) {
        this.logger.error({ err: inner, entityId }, 'Failed to reschedule after a judgment error');
      }
    } finally {
      this.leaveFlight();
    }
  }

  /**
   * Applies a request's verdicts in seq order: each sender's wait learns whether they are done
   * (unless a later message of theirs is still being judged), and called and follow verdicts
   * become triggers. A raise that came while the request was in flight is answered as called.
   * The messages restart a chime wait's pause, and the chosen chime starts one when nothing else
   * is pending. `chimeAsked` is the chime message the request asked the still question about.
   */
  private applyOnMessage(
    entityId: string,
    state: EntityGatewayState,
    batch: readonly QueuedMessage[],
    outcome: OnMessageOutcome,
    chimeAsked: string | null,
  ): void {
    if (!this.isCurrent(entityId, state)) return;
    const entity = this.entities.get(entityId);
    if (!entity?.enabled) return;
    const now = this.clock.now();
    const chime = state.chime;
    if (chime) {
      // A failed request has no still; the previous one stands.
      if (outcome.still !== null && chimeAsked === chime.trigger.ref.messageId) {
        chime.still = outcome.still;
        if (outcome.logId !== null) {
          chime.stills.push({ logId: outcome.logId, score: outcome.still, at: now });
        }
      }
      noteChimeMessages(chime, batch, outcome.cadences);
    }
    for (const m of [...batch].sort(bySeq)) {
      const v = outcome.verdicts.get(m.row.id);
      if (!v) throw new Error(`The on_message outcome has no verdict for ${m.row.id}`);
      const userId = m.row.userId;
      if (userId === null) throw new Error(`Judged message ${m.row.id} has no sender`);
      const cadence = outcome.cadences.get(userId);
      if (!cadence) throw new Error(`The on_message outcome has no cadence for ${userId}`);

      let reason: TriggerReason | null = null;
      if (m.raisedInFlight !== null) {
        reason = m.raisedInFlight;
        if (v.pointId !== null) {
          this.updatePoint(
            entityId,
            v.pointId,
            { signal: m.raisedInFlight, decision: 'called' },
            now,
          );
        }
      } else if (v.decision === 'called') {
        reason = calledReason(m.signal, v.route, entity.isAtOnlyGroup);
      } else if (v.decision === 'follow') {
        reason = 'follow';
      }

      const done: DoneState = v.done === null ? 'failed' : v.done ? 'done' : 'not_done';
      const later = state.queue.latestPendingFrom(userId, m.row.seq);
      const speaker = state.speakers.get(userId);
      if (speaker) {
        if (!later) speaker.done = done;
        speaker.cadenceMs = cadence.cadenceMs;
        speaker.splitter = cadence.splitter;
      }

      // An @ is a trigger before its verdict, so the turn may already answer it: the point
      // joins that turn instead of starting another one.
      const inRun = state.run?.batch.get(m.row.id);
      if (inRun && v.pointId !== null) inRun.ref = { ...inRun.ref, pointId: v.pointId };
      const answeredBy = state.answeredUnjudged.get(m.row.id);
      if (answeredBy !== undefined) {
        state.answeredUnjudged.delete(m.row.id);
        if (v.pointId !== null) this.markPointsTurn(entityId, [v.pointId], answeredBy);
        continue;
      }
      if (reason === null || inRun) continue;

      const trigger: PendingTrigger = {
        ref: this.refOf(m.row, reason, this.inbound.senderOf(userId), v.pointId),
        arrivedAt: m.arrivedAt,
        retried: false,
      };
      this.addTrigger(
        entityId,
        state,
        trigger,
        {
          lastArrivedAt: later?.arrivedAt ?? m.arrivedAt,
          done: later ? 'pending' : done,
          cadenceMs: cadence.cadenceMs,
          followOnly: reason === 'follow',
          splitter: cadence.splitter,
        },
        true,
      );
    }
    this.startChime(entityId, state, batch, outcome, now);
    this.reschedule(entityId, state);
  }

  /** A request that threw: its senders wait as after a failed request. */
  private markJudgmentFailed(
    entityId: string,
    state: EntityGatewayState,
    batch: readonly QueuedMessage[],
  ): void {
    if (!this.isCurrent(entityId, state)) return;
    for (const m of batch) {
      state.answeredUnjudged.delete(m.row.id);
      const userId = m.row.userId;
      if (userId === null) continue;
      const speaker = state.speakers.get(userId);
      if (speaker && !state.queue.latestPendingFrom(userId, m.row.seq)) speaker.done = 'failed';
    }
    // Without cadences the pause restarts with the cadence it had.
    if (state.chime) noteChimeMessages(state.chime, batch, null);
    this.reschedule(entityId, state);
  }

  // === Chime wait ===

  /**
   * The request's chosen chime starts a wait while the entity is idle with nothing pending; the
   * request's later messages already count toward it. A send the owner has left unapproved for
   * too long makes way for it. Otherwise the chime is superseded.
   */
  private startChime(
    entityId: string,
    state: EntityGatewayState,
    batch: readonly QueuedMessage[],
    outcome: OnMessageOutcome,
    now: number,
  ): void {
    const messageId = outcome.chimeChoice;
    if (messageId === null) return;
    const v = outcome.verdicts.get(messageId);
    const m = batch.find((q) => q.row.id === messageId);
    if (!v?.chime || !m) throw new Error(`The chime choice ${messageId} has no chime verdict`);
    const userId = m.row.userId;
    if (userId === null) throw new Error(`Judged message ${messageId} has no sender`);
    const cadence = outcome.cadences.get(userId);
    if (!cadence) throw new Error(`The on_message outcome has no cadence for ${userId}`);
    const wait = this.loadWaitConfig(entityId);
    if (state.running && state.triggers.length === 0 && this.sendApprovals.isOverdue(entityId)) {
      this.sendApprovals.noteAwaited(entityId);
      void state.running
        .then(() => {
          if (this.stopped || this.isSuspended(entityId)) return;
          const next = this.stateOf(entityId);
          this.startChime(entityId, next, batch, outcome, this.clock.now());
          this.reschedule(entityId, next);
          this.release(entityId, next);
        })
        .catch((err: unknown) => {
          this.logger.error({ err, entityId }, 'Failed to start a chime wait after a turn');
        });
      return;
    }
    if (state.phase !== 'idle' || state.triggers.length > 0 || state.chime || !wait) {
      if (v.pointId !== null) {
        this.updatePoint(entityId, v.pointId, { chimeEnd: 'superseded' }, now);
      }
      return;
    }
    const chime: ChimeWait = {
      trigger: {
        ref: this.refOf(m.row, 'chime', this.inbound.senderOf(userId), v.pointId),
        arrivedAt: m.arrivedAt,
        retried: false,
      },
      score: v.chime.score,
      effective: v.chime.effective,
      excess: v.chime.excess,
      pauseMs: chimePauseMs(v.chime.excess, cadence.cadenceMs, {
        cadences: wait.chimePauseCadences,
        spread: wait.chimePauseSpread,
      }),
      lastArrivedAt: m.arrivedAt,
      lastCadenceMs: cadence.cadenceMs,
      newMessages: 0,
      still: null,
      stills: [],
    };
    noteChimeMessages(chime, batch, outcome.cadences);
    state.chime = chime;
    state.phase = 'chime';
    if (v.pointId !== null) {
      this.updatePoint(entityId, v.pointId, { chimeDetail: chimeDetailOf(chime, null) }, now);
    }
    this.logger.info({ entityId, messageId, excess: chime.excess }, 'Chime wait started');
  }

  /** (Re)arms the chime timer at chimeFireAt; a new pause also starts a new due time. */
  private scheduleChime(entityId: string, state: EntityGatewayState): void {
    this.cancelTimer(state);
    const chime = state.chime;
    const wait = this.loadWaitConfig(entityId);
    if (!chime || !wait) {
      this.cancelChime(entityId, state);
      this.idleOrWakeups(entityId, state);
      return;
    }
    const now = this.clock.now();
    const fireAt = chimeFireAt(
      {
        arrivedAt: chime.trigger.arrivedAt,
        lastArrivedAt: chime.lastArrivedAt,
        lastCadenceMs: chime.lastCadenceMs,
        excess: chime.excess,
        newMessages: chime.newMessages,
        now,
      },
      wait,
    );
    if (fireAt > now) state.dueAt = null;
    state.timer = this.clock.setTimeout(
      () => this.onChimeTimer(entityId, state),
      Math.max(0, fireAt - now),
    );
  }

  /** The due rule of the batch timer, with the chime's max wait as the deadline. */
  private onChimeTimer(entityId: string, state: EntityGatewayState): void {
    if (this.states.get(entityId) !== state || state.phase !== 'chime') return;
    state.timer = null;
    const chime = state.chime;
    const entity = this.entities.get(entityId);
    const cfg = entity?.enabled ? this.judgmentConfig(entity) : null;
    if (!chime || !entity || !cfg) {
      this.cancelChime(entityId, state);
      this.idleOrWakeups(entityId, state);
      return;
    }
    const now = this.clock.now();
    const deadline = chime.trigger.arrivedAt + waitConfigOf(cfg).chimeMaxWaitMs;
    const dueAt = state.dueAt ?? now;
    if (now >= deadline || !state.queue.pendingAtOrBefore(dueAt)) {
      this.endChime(entityId, state, chime, entity, cfg);
      return;
    }
    if (state.dueAt === null) {
      state.dueAt = now;
      state.queue.flushNow();
    }
    state.timer = this.clock.setTimeout(() => this.onChimeTimer(entityId, state), deadline - now);
  }

  /**
   * The newest still decides, and only while the chime message is still among the rows a
   * judgment input shows: speak fires a turn with the chime at once, abandon goes idle. Wakeups
   * that fired during the wait ride with the spoken turn, or get one of their own on abandon.
   */
  private endChime(
    entityId: string,
    state: EntityGatewayState,
    chime: ChimeWait,
    entity: EntityRow,
    cfg: PersonaJudgmentConfig,
  ): void {
    const now = this.clock.now();
    const view = viewOf(entity);
    const ref = chime.trigger.ref;
    const { rows } = this.messages.listInView(view, {
      afterSeq: ref.seq - 1,
      toSeq: this.messages.maxSeqInView(view),
      limit: cfg.inputContextMessages,
      excludeOutbound: false,
    });
    const inWindow = rows.some((r) => r.id === ref.messageId);
    const verdict = chimeEndVerdict({ still: chime.still, inWindow }, cfg.chimeStillThreshold);
    state.chime = null;
    state.dueAt = null;
    this.logger.info(
      { entityId, messageId: ref.messageId, verdict, still: chime.still, inWindow },
      'Chime wait ended',
    );
    if (verdict === 'abandon') {
      this.endChimePoint(entityId, chime, 'abandoned', now);
      this.idleOrWakeups(entityId, state);
      return;
    }
    // chime_end 'spoke' is written once the turn has started.
    this.endChimePoint(entityId, chime, null, now);
    this.pushTrigger(state, chime.trigger);
    state.phase = 'waiting';
    this.fire(entityId, state);
  }

  /** A trigger during the wait: the chime joins the batch, whose own trigger sets the deadline. */
  private upgradeChime(entityId: string, state: EntityGatewayState): void {
    const chime = state.chime;
    if (!chime) return;
    state.chime = null;
    state.dueAt = null;
    this.endChimePoint(entityId, chime, 'upgraded', this.clock.now());
    this.pushTrigger(state, chime.trigger);
    state.phase = 'waiting';
  }

  /** halt or an unusable config: the wait ends without a turn. */
  private cancelChime(entityId: string, state: EntityGatewayState): void {
    const chime = state.chime;
    if (!chime) return;
    state.chime = null;
    state.dueAt = null;
    this.endChimePoint(entityId, chime, 'cancelled', this.clock.now());
  }

  /** `end` null leaves chime_end to the turn that speaks. */
  private endChimePoint(
    entityId: string,
    chime: ChimeWait,
    end: ChimeEnd | null,
    now: number,
  ): void {
    const pointId = chime.trigger.ref.pointId;
    if (pointId === null) return;
    const patch: PointPatch = {
      chimeStillScore: chime.still,
      chimeDetail: chimeDetailOf(chime, now),
    };
    if (end !== null) patch.chimeEnd = end;
    this.updatePoint(entityId, pointId, patch, now);
  }

  /**
   * Chime triggers dropped without a started turn: a spoken chime left chime_end to that turn,
   * so it gets `end` here; an upgraded one keeps 'upgraded'.
   */
  private endOpenChimes(
    entityId: string,
    triggers: readonly PendingTrigger[],
    end: ChimeEnd,
  ): void {
    const pointIds = triggers.flatMap((t) =>
      t.ref.reason === 'chime' && t.ref.pointId !== null ? [t.ref.pointId] : [],
    );
    if (pointIds.length === 0) return;
    try {
      this.logs.endOpenChimes(pointIds, end, this.clock.now());
    } catch (err) {
      this.reportPointFailure(entityId, err);
    }
  }

  // === Recovery ===

  /**
   * Pushes what is undelivered above the cursor and younger than triggerMaxAgeSec: stored
   * explicit signals (alias too without judgment), called and follow points no turn delivered,
   * and, with judgment, queues the human rows that were never judged (without a chime question).
   * Nothing here knows when the speakers last wrote, so the batch waits waitMin from now.
   */
  private recoverEntity(entity: EntityRow, now: number): void {
    if (this.stopped || !entity.enabled || this.isSuspended(entity.id)) return;
    if (this.loadTriggerPersona(entity) === null || !this.judgmentConfig(entity)) return;
    const since = now - this.settings.get().gateway.triggerMaxAgeSec * 1000;
    const rows = this.messages.listInboundSince(viewOf(entity), {
      afterSeq: entity.lastDeliveredSeq,
      sinceCreatedAt: since,
    });
    const judged = this.isJudged(entity);
    const triggers: PendingTrigger[] = [];
    const unjudged: MessageRow[] = [];
    const pointed = judged
      ? this.logs.listJudgedMessageIds(rows.map((r) => r.id))
      : new Set<string>();
    for (const row of rows) {
      if (row.userId === null) continue;
      const signal = triggerKindSchema.nullable().parse(row.triggerKind);
      const sender = this.inbound.senderOf(row.userId);
      if (signal !== null && (signal !== 'alias' || !judged)) {
        triggers.push({
          ref: this.refOf(row, signal, sender, null),
          arrivedAt: now,
          retried: false,
        });
      }
      if (judged && !sender.isBot && !pointed.has(row.id) && !isUnaskedNotice(entity, row)) {
        unjudged.push(row);
      }
    }
    // The verdicts were made while judgment worked, so they are answered even when the decision
    // step is unusable now.
    for (const { point, row } of this.logs.listUndelivered(
      entity.id,
      entity.lastDeliveredSeq,
      since,
    )) {
      if (row.userId === null) continue;
      const reason =
        point.decision === 'follow'
          ? 'follow'
          : calledReason(
              triggerKindSchema.nullable().parse(point.signal),
              pointRouteSchema.parse(point.route),
              entity.isAtOnlyGroup,
            );
      triggers.push({
        ref: this.refOf(row, reason, this.inbound.senderOf(row.userId), point.id),
        arrivedAt: now,
        retried: false,
      });
    }
    if (triggers.length === 0 && unjudged.length === 0) return;

    const state = this.stateOf(entity.id);
    for (const row of unjudged) {
      // Routed by an ingest that came first; its request is already on the way.
      if (state.queue.has(row.id)) continue;
      state.queue.add({
        row,
        signal: triggerKindSchema.nullable().parse(row.triggerKind),
        raisedInFlight: null,
        arrivedAt: now,
        recovered: true,
      });
    }
    for (const t of triggers) this.addTrigger(entity.id, state, t, assumedSpeaker(now), false);
    this.logger.info(
      { entityId: entity.id, triggers: triggers.length, unjudged: unjudged.length },
      'Recovered undelivered messages',
    );
  }

  /** Runs inside quiesce's finally block, so it logs instead of replacing fn's error. */
  private rescheduleFromStore(entityIds: readonly string[]): void {
    const now = this.clock.now();
    for (const entityId of entityIds) {
      try {
        const entity = this.entities.get(entityId);
        if (entity) this.recoverEntity(entity, now);
      } catch (err) {
        this.logger.error({ err, entityId }, 'Failed to reschedule triggers after quiesce');
        this.alert('GATEWAY_RECOVERY_FAILED', 'error', '恢复待回复的消息失败', {
          entityId,
          error: String(err),
        });
      }
    }
  }

  // === Batch timer ===

  private reschedule(entityId: string, state: EntityGatewayState): void {
    if (state.phase === 'waiting') this.schedule(entityId, state);
    else if (state.phase === 'chime') this.scheduleChime(entityId, state);
  }

  /**
   * (Re)arms the batch timer of a waiting entity at batchFireAt. An invalid judgment config
   * drops the triggers with an alert. Fired wakeups with no trigger beside them wait for no
   * speaker and no verdict: their turn is due at once, or at the retry time after a turn that
   * could not start.
   */
  private schedule(entityId: string, state: EntityGatewayState): void {
    this.cancelTimer(state);
    const wait = this.waitForTriggers(entityId, state);
    const now = this.clock.now();
    if (!wait) {
      if (!state.wakeupPending) {
        this.toIdle(entityId, state);
        return;
      }
      const fireAt = state.wakeupRetryAt ?? state.retryAt ?? now;
      state.timer = this.clock.setTimeout(
        () => this.onTimer(entityId, state),
        Math.max(0, fireAt - now),
      );
      return;
    }
    const fireAt = batchFireAt(
      {
        speakers: [...state.speakers.values()],
        firstTriggerAt: firstArrival(state.triggers),
        retryAt: state.retryAt,
        immediate: state.triggers.every((t) => t.ref.reason === 'dm'),
        now,
      },
      wait,
    );
    state.timer = this.clock.setTimeout(
      () => this.onTimer(entityId, state),
      Math.max(0, fireAt - now),
    );
  }

  private mergeWindowMs(entityId: string): number {
    const { judgmentMergeWindowMs } = this.settings.get().gateway;
    const wait = this.loadWaitConfig(entityId);
    return wait
      ? effectiveMergeWindowMs(judgmentMergeWindowMs, wait.waitMinMs)
      : judgmentMergeWindowMs;
  }

  private loadWaitConfig(entityId: string): WaitConfig | null {
    const entity = this.entities.get(entityId);
    if (!entity?.enabled) return null;
    const cfg = this.judgmentConfig(entity);
    return cfg ? waitConfigOf(cfg) : null;
  }

  /**
   * The wait config of a batch with triggers; null for one without. Triggers that cannot be
   * waited for (a disabled entity, an invalid judgment config) are dropped, and fired wakeups
   * then go on alone: their turn needs no wait config, and a disabled entity's rows end as missed.
   */
  private waitForTriggers(entityId: string, state: EntityGatewayState): WaitConfig | null {
    if (state.triggers.length === 0) return null;
    const wait = this.loadWaitConfig(entityId);
    if (!wait) {
      this.endOpenChimes(entityId, state.triggers, 'abandoned');
      state.triggers = [];
    }
    return wait;
  }

  /**
   * The batch fires when nothing that arrived by the time it became due is still being judged,
   * or at waitMax after its first trigger. Otherwise it holds until the deadline while the open
   * merge window is sent at once; each applied request reschedules it. Wakeups alone fire at once.
   */
  private onTimer(entityId: string, state: EntityGatewayState): void {
    if (this.states.get(entityId) !== state || state.phase !== 'waiting') return;
    state.timer = null;
    const wait = this.waitForTriggers(entityId, state);
    if (!wait) {
      if (state.wakeupPending && this.firedWakeups.toDeliver(entityId)) this.fire(entityId, state);
      else this.toIdle(entityId, state);
      return;
    }
    const now = this.clock.now();
    const deadline = firstArrival(state.triggers) + wait.waitMaxMs;
    const dueAt = state.dueAt ?? now;
    if (now >= deadline || !state.queue.pendingAtOrBefore(dueAt)) {
      this.fire(entityId, state);
      return;
    }
    if (state.dueAt === null) {
      state.dueAt = now;
      state.queue.flushNow();
    }
    state.timer = this.clock.setTimeout(() => this.onTimer(entityId, state), deadline - now);
  }

  private fire(entityId: string, state: EntityGatewayState): void {
    const batch = [...state.triggers].sort(byRefSeq);
    state.triggers = [];
    state.speakers.clear();
    state.retryAt = null;
    state.dueAt = null;
    state.wakeupRetryAt = null;
    // The turn reads every fired row, so from here on only a new notify sets it again; a turn
    // that fails before that read leaves its rows to finishRun as leftovers.
    state.wakeupPending = false;
    this.begin(entityId, state, batch, null);
  }

  /** The owner's turn; the triggers and wakeups that wait keep waiting for the one after it. */
  private fireOwner(entityId: string, state: EntityGatewayState): void {
    this.cancelTimer(state);
    this.begin(entityId, state, [], this.ownerInbox.take(entityId));
  }

  private begin(
    entityId: string,
    state: EntityGatewayState,
    batch: readonly PendingTrigger[],
    owner: readonly OwnerMessage[] | null,
  ): void {
    const gate = deferred();
    const run: ActiveRun = {
      turnId: newId('trn'),
      startedAt: this.clock.now(),
      cancelled: false,
      abort: new AbortController(),
      compactionDueAt: null,
      lookup: null,
      memory: null,
      habits: null,
      inspectAvailable: false,
      autoVision: false,
      mediaPending: false,
      stickerTarget: false,
      visible: new Set(),
      batch: new Map(batch.map((t) => [t.ref.messageId, t])),
      cursor: null,
      triggers: [],
      noteOmitted: 0,
      steers: [],
      pendingSteer: [],
      gate,
      chain: gate.promise,
      closed: owner !== null,
      wakeups: [],
      owner,
    };
    state.phase = 'running';
    state.run = run;
    state.running = this.executeTurn(entityId, state, batch, run)
      .catch((err): RunOutcome => {
        this.logger.error({ err, entityId }, 'Turn start failed');
        this.alert('GATEWAY_TURN_FAILED', 'error', '轮次启动失败', {
          entityId,
          error: String(err),
        });
        return NO_OUTCOME;
      })
      .then((outcome) => {
        try {
          this.finishRun(entityId, state, run, outcome);
        } catch (err) {
          // Nobody awaits this promise except halt(), so it must never reject.
          this.logger.error({ err, entityId }, 'Failed to finish a turn');
          state.triggers = [];
          this.toIdle(entityId, state);
        }
      });
  }

  // === Turns ===

  /**
   * Runs the turn, then closes the run to steers and drains the flushes already on its chain, so
   * every steer has moved its triggers before endTurn writes the cursor back and finishRun
   * decides between idle and a follow-up turn. A spoken chime the turn did not answer ends
   * 'cancelled' when the run was cancelled, otherwise 'abandoned'.
   */
  private async executeTurn(
    entityId: string,
    state: EntityGatewayState,
    batch: readonly PendingTrigger[],
    run: ActiveRun,
  ): Promise<RunOutcome> {
    let started: StartedTurn | null = null;
    try {
      started = run.owner
        ? await this.startOwnerTurn(entityId, state, run, run.owner)
        : await this.startTurn(entityId, state, batch, run);
    } finally {
      // Every exit opens the gate; flushes that run from now on see a closed run and hand their
      // triggers to the follow-up turn.
      run.gate.resolve();
      run.closed = true;
      await run.chain;
      const answered = new Set((started?.triggers ?? []).map((t) => t.ref.messageId));
      this.endOpenChimes(
        entityId,
        batch.filter((t) => !answered.has(t.ref.messageId)),
        run.cancelled ? 'cancelled' : 'abandoned',
      );
      if (run.owner) {
        const error = notStartedReason(started);
        if (error === null) this.ownerInbox.settle(run.owner, run.turnId);
        else this.ownerInbox.fail(run.owner, error);
      }
    }
    if (!started) {
      const dueAt = run.compactionDueAt;
      return dueAt === null
        ? NO_OUTCOME
        : { ...NOTHING_LEFT, idleCompactAfterMs: Math.max(0, dueAt - this.clock.now()) };
    }
    this.inFlight += 1;
    try {
      return {
        ...this.endTurn(entityId, state, run, started),
        idleCompactAfterMs: started.result?.idleCompactAfterMs ?? null,
      };
    } finally {
      this.leaveFlight();
    }
  }

  /**
   * Delivers the batch through the cursor and runs the turn; null when it gives up before the
   * cursor write. Steers pending at or below toSeq join the batch right before it is built, and
   * the gate opens right after the cursor write, so no steer writes the cursor before the turn.
   */
  private async startTurn(
    entityId: string,
    state: EntityGatewayState,
    batch: readonly PendingTrigger[],
    run: ActiveRun,
  ): Promise<StartedTurn | null> {
    this.inFlight += 1;
    try {
      // A turn never overlaps an idle compaction and never waits for its summary, only for the
      // abort.
      run.compactionDueAt = await this.idleCompactions.end(entityId);
      if (run.cancelled) return null;
      // A session restarted for a changed prompt holds none of the chat, so the batch is built
      // like a first turn: recent context, own messages included.
      const prepared = await this.runner.prepareSession(entityId);
      const { restarted } = prepared;
      if (run.cancelled) return null;
      run.inspectAvailable = prepared.toolNames.has(INSPECT_MEDIA_TOOL);
      run.autoVision = prepared.autoVision;
      // The turn takes every fired row the store holds now; those that must not be delivered
      // (a disabled entity among them) end here.
      state.wakeupPending = false;
      const wakeups = this.firedWakeups.settle(entityId, this.clock.now());
      run.wakeups = wakeups;
      const settings = this.settings.get();
      const entity = this.entities.get(entityId);
      if (!entity?.enabled) return null;
      const view = viewOf(entity);
      const toSeq = this.messages.maxSeqInView(view);
      const cursor = entity.lastDeliveredSeq;
      const firstDelivery = cursor === null || restarted;
      const belowCursor = (seq: number) => cursor !== null && seq <= cursor;
      let triggers = this.answerable(entityId, run, batch, cursor);
      if (triggers.length === 0 && wakeups.length === 0) return null;

      const window = firstDelivery
        ? this.messages.listInView(view, {
            afterSeq: null,
            toSeq,
            limit: settings.gateway.initialContextMessages,
            excludeOutbound: false,
          })
        : this.messages.listInView(view, {
            afterSeq: cursor,
            toSeq,
            limit: settings.gateway.maxDeliveredMessages,
            excludeOutbound: true,
          });
      // Downloads of every row; descriptions of the rows from the first trigger on, which the
      // batch shows as <chat>. A batch of wakeups alone shows every row as <chat>.
      const triggerIds = triggers.map((t) => t.ref.messageId);
      const firstSeq =
        triggers.length > 0 ? Math.min(...triggers.map((t) => t.ref.seq)) : -Infinity;
      const chatRowIds = new Set([
        ...window.rows.filter((r) => r.seq >= firstSeq).map((r) => r.id),
        ...triggerIds,
      ]);
      const allRowIds = [...new Set([...window.rows.map((r) => r.id), ...triggerIds])];
      await this.waitForMedia(entityId, run, { allRowIds, chatRowIds: [...chatRowIds] });
      if (run.cancelled) return null;

      const preReply = await this.preReply(entity, run, prepared, triggers, toSeq);
      if (run.cancelled) return null;
      run.lookup = preReply.lookupHint ? prepared.webSearch : null;
      const thinkingFloor = preReply.lookupHint
        ? readGroupOptions(this.handle, entity.modelGroupId).lookupThinkingFloor
        : null;

      // Triggers that arrived while the turn was prepared are answered by it when their rows are
      // already in its range; a DM's second message joins the first one's turn this way. They
      // change the targets and the note only: pre_reply was asked about the batch before them.
      const joining: PendingTrigger[] = [];
      for (const t of run.pendingSteer.filter((p) => p.ref.seq <= toSeq)) {
        const index = triggers.findIndex((k) => k.ref.messageId === t.ref.messageId);
        const known = triggers[index];
        if (!known) {
          joining.push(t);
          continue;
        }
        const merged = mergeTrigger(known, t);
        triggers[index] = merged;
        run.batch.set(merged.ref.messageId, merged);
      }
      run.pendingSteer = run.pendingSteer.filter((p) => p.ref.seq > toSeq);
      for (const t of this.answerable(entityId, run, joining, cursor)) {
        triggers.push(t);
        run.batch.set(t.ref.messageId, t);
      }
      triggers.sort(byRefSeq);
      if (joining.length > 0) this.dropIdleSpeakers(state, run);

      triggers = this.withoutCovered(entityId, run, triggers, preReply.coveredIds);
      if (triggers.length === 0 && wakeups.length === 0) return null;

      // Triggers outside the newest-N window are delivered anyway, so <reply_target> never names
      // a message the model cannot see.
      const inWindow = new Set(window.rows.map((r) => r.id));
      const addedBack = this.messages.listInViewByIds(
        view,
        triggers.filter((t) => !inWindow.has(t.ref.messageId)).map((t) => t.ref.messageId),
      );
      const rows = [...window.rows, ...addedBack].sort((a, b) => a.seq - b.seq);
      const answered = this.shownTriggers(entityId, rows, triggers);
      if (answered.length === 0 && wakeups.length === 0) return null;
      // Rows added back from below the cursor were outside the window's range, never omitted.
      const omitted =
        window.omitted - addedBack.filter((r) => firstDelivery || !belowCursor(r.seq)).length;

      const refs = answered.map((t) => t.ref);
      const ctx = { view, selfDisplayName: this.loadPersonaRow(entity.personaId).name };
      const mediaUpdate = this.lateDescriptions(entityId, ctx, rows, firstDelivery, cursor);
      run.memory = this.turnMemory(entity, toSeq, refs, preReply.recallIds, prepared);
      const { habitRepeats, habitLongChars } = this.personaCapabilities(entity.personaId);
      run.habits = styleHabits(
        this.messages.recentOutboundTexts(view, {
          toSeq,
          limit: settings.gateway.habitWindow,
        }),
        {
          window: settings.gateway.habitWindow,
          repeats: habitRepeats,
          longChars: habitLongChars,
        },
      );
      let batchInput: TurnBatch;
      try {
        batchInput = buildTurnBatch({
          rows,
          omitted,
          triggers: refs,
          isFirstDelivery: firstDelivery,
          lookup: run.lookup,
          habits: run.habits,
          memory: run.memory,
          mediaUpdate,
          inspectAvailable: run.inspectAvailable,
          autoVision: run.autoVision,
          maxVisible: settings.media.autoVisionMaxImages,
          replyWaitedRowIds: chatRowIds,
          viewBuilder: this.viewBuilder,
          ctx,
          timeZone: settings.timeZone,
          maxOcrChars: settings.media.maxOcrChars,
          now: new Date(this.clock.now()),
          toSeq,
          wakeups,
          lateNoteSec: settings.wakeup.lateNoteSec,
        });
      } catch (err) {
        this.logger.error({ err, entityId }, 'Failed to build the turn message');
        this.alert('GATEWAY_BATCH_FAILED', 'error', '无法生成本轮消息，已跳过', {
          entityId,
          error: String(err),
        });
        // The same input would fail on every retry.
        this.firedWakeups.miss(entityId, wakeups, 'missed_turn_failed');
        return null;
      }

      // Written before the turn, so a message is never delivered twice even if the process dies
      // mid-turn; a turn that could not start puts it back in endTurn. The wakeups move with the
      // cursor; a conflict leaves them fired for finishRun to retry.
      if (!this.deliver(entityId, run, cursor, toSeq, wakeups)) return null;
      run.triggers = refs;
      // The note of a first delivery leaves the omitted count out, so steers add to zero.
      run.noteOmitted = firstDelivery ? 0 : omitted;
      run.mediaPending = batchInput.mediaPending;
      run.stickerTarget = batchInput.stickerTarget;
      run.visible = new Set(batchInput.visibleMedia.map((v) => v.contentId));
      this.markPointsTurn(entityId, pointIdsOf(answered), run.turnId);
      this.noteShownMedia(entityId, run, mediaUpdate, batchInput);
      for (const t of answered) {
        if (t.ref.pointId === null && state.queue.has(t.ref.messageId)) {
          state.answeredUnjudged.set(t.ref.messageId, run.turnId);
        }
      }
      const spoke = refs.length > 0 ? this.markChimesStarted(entityId, refs) : [];
      run.gate.resolve();

      const result = await this.runTurn({
        entityId,
        turnId: run.turnId,
        userMessage: batchInput.userMessage,
        turnNote: batchInput.turnNote,
        delivered: batchInput.delivered,
        viewMaxSeq: toSeq,
        triggers: refs,
        triggerType: refs.length > 0 ? modeOf(topReason(refs)) : 'wakeup',
        // A prompt a stranger had a hand in keeps the turn under the injection check.
        triggeredByNonOperator:
          refs.some((t) => !t.byOperator) || wakeups.some((w) => w.originNonOperator),
        wakeups,
        thinkingLevel: preReply.thinkingLevel,
        thinkingFloor,
        visibleMedia: batchInput.visibleMedia,
        // Entries that could not be read are not in her context.
        recalledMemoryIds: run.memory === null ? [] : preReply.recallIds,
        deliverNew: () => this.deliverNew(entityId, state, run),
      });
      return { result, toSeq, cursorBefore: cursor, triggers: answered, spoke };
    } finally {
      this.leaveFlight();
    }
  }

  /**
   * A turn that answers the owner. It shows the chat's new rows as context, up to the first
   * trigger that waits: that one and what follows it stay above the cursor for the turn that
   * replies to them. null when it gives up before the cursor write.
   */
  private async startOwnerTurn(
    entityId: string,
    state: EntityGatewayState,
    run: ActiveRun,
    messages: readonly OwnerMessage[],
  ): Promise<StartedTurn | null> {
    this.inFlight += 1;
    try {
      run.compactionDueAt = await this.idleCompactions.end(entityId);
      if (run.cancelled) return null;
      const { restarted } = await this.runner.prepareSession(entityId);
      if (run.cancelled) return null;
      const settings = this.settings.get();
      const entity = this.entities.get(entityId);
      if (!entity?.enabled) return null;
      const view = viewOf(entity);
      const cursor = entity.lastDeliveredSeq;
      const firstDelivery = cursor === null || restarted;
      const waitingFrom = Math.min(...state.triggers.map((t) => t.ref.seq));
      const toSeq = Math.max(
        cursor ?? 0,
        Math.min(this.messages.maxSeqInView(view), waitingFrom - 1),
      );
      const { rows, omitted } = this.messages.listInView(view, {
        afterSeq: firstDelivery ? null : cursor,
        toSeq,
        limit: firstDelivery
          ? settings.gateway.initialContextMessages
          : settings.gateway.maxDeliveredMessages,
        excludeOutbound: !firstDelivery,
      });
      await this.waitForMedia(entityId, run, {
        allRowIds: rows.map((r) => r.id),
        chatRowIds: [],
      });
      if (run.cancelled) return null;

      const ctx = { view, selfDisplayName: this.loadPersonaRow(entity.personaId).name };
      const mediaUpdate = this.lateDescriptions(entityId, ctx, rows, firstDelivery, cursor);
      const batch = buildOwnerBatch({
        messages,
        rows,
        omitted,
        isFirstDelivery: firstDelivery,
        mediaUpdate,
        viewBuilder: this.viewBuilder,
        ctx,
        timeZone: settings.timeZone,
        maxOcrChars: settings.media.maxOcrChars,
        now: new Date(this.clock.now()),
        toSeq,
      });
      if (!this.deliver(entityId, run, cursor, toSeq, [])) return null;
      this.noteShownMedia(entityId, run, mediaUpdate, batch);
      run.gate.resolve();
      const result = await this.runTurn({
        entityId,
        turnId: run.turnId,
        userMessage: batch.userMessage,
        turnNote: batch.turnNote,
        delivered: batch.delivered,
        viewMaxSeq: toSeq,
        triggers: [],
        triggerType: 'owner',
        triggeredByNonOperator: false,
        wakeups: [],
        thinkingLevel: null,
        thinkingFloor: null,
        visibleMedia: [],
        recalledMemoryIds: [],
        approveSend: this.sendApprovals.forTurn(entityId),
      });
      return { result, toSeq, cursorBefore: cursor, triggers: [], spoke: [] };
    } finally {
      this.leaveFlight();
    }
  }

  /**
   * Waits for the downloads and cards of every row, and for the descriptions of the chat rows; a
   * card still pending after its wait shows its title alone. halt() ends the wait at once: stop
   * and reset must not sit out a describe call or a card search.
   */
  private async waitForMedia(
    entityId: string,
    run: ActiveRun,
    rows: { allRowIds: readonly string[]; chatRowIds: readonly string[] },
  ): Promise<void> {
    const { cardWaitMs } = this.settings.get().bilibili;
    try {
      await this.clockWait(() =>
        untilAborted(
          Promise.all([
            this.turnMedia.waitForReply(rows),
            this.cards.waitForMessages(rows.allRowIds, cardWaitMs),
          ]),
          run.abort.signal,
        ),
      );
    } catch (err) {
      if (!run.cancelled) this.logger.error({ err, entityId }, 'Waiting for media failed');
    }
  }

  /** Late descriptions of earlier attachments; without them on a failure, for a later turn. */
  private lateDescriptions(
    entityId: string,
    ctx: MessageViewContext,
    rows: readonly MessageRow[],
    firstDelivery: boolean,
    cursor: number | null,
  ): MediaUpdate | null {
    try {
      return this.turnMedia.collectUpdates(entityId, ctx, {
        rowIds: new Set(rows.map((r) => r.id)),
        firstDelivery,
        cursor,
      });
    } catch (err) {
      this.logger.error({ err, entityId }, 'Failed to collect late media descriptions');
      return null;
    }
  }

  /**
   * Delivered from here on, as the cursor is: a crash mid-turn loses the update instead of
   * repeating what the session file may already hold.
   */
  private noteShownMedia(
    entityId: string,
    run: ActiveRun,
    update: MediaUpdate | null,
    batch: TurnBatch,
  ): void {
    if (update !== null) {
      const { keys } = update;
      this.writeMedia(entityId, 'claim', () => this.turnMedia.claim(entityId, keys, run.turnId));
    }
    this.writeMedia(entityId, 'record', () =>
      this.turnMedia.recordPending(entityId, batch.pendingMedia),
    );
  }

  /** The runner's turn; null when it threw. Called with the turn's start counted by settled(). */
  private async runTurn(input: RunEntityTurnInput): Promise<RunEntityTurnResult | null> {
    const { entityId } = input;
    this.logger.info(
      {
        entityId,
        triggerType: input.triggerType,
        delivered: input.delivered,
        triggers: input.triggers.length,
        wakeups: input.wakeups.length,
      },
      'Turn started',
    );
    // The turn itself is not counted: a replay turn spends it on the virtual clock.
    this.leaveFlight();
    try {
      const result = await this.runner.runTurn(input);
      this.logger.info(
        { entityId, outcome: result.outcome, error: result.error, snapshotId: result.snapshotId },
        'Turn finished',
      );
      const { outcome, error } = result;
      if (outcome === 'error' || outcome === 'timeout') this.alertFailedTurn(input, outcome, error);
      return result;
    } catch (err) {
      // Same as an 'error' outcome: the cursor stays, the triggers are not retried.
      this.logger.error({ err, entityId }, 'Turn runner threw');
      this.alertFailedTurn(input, 'error', String(err));
      return null;
    } finally {
      this.inFlight += 1;
    }
  }

  /**
   * The memories pre_reply chose for the user message and, with the recall tool, whom she has
   * memories of for the note. A failure leaves both out; the turn still starts.
   */
  private turnMemory(
    entity: EntityRow,
    toSeq: number,
    triggers: readonly TriggerRef[],
    recallIds: readonly string[],
    tools: ReplyTools,
  ): TurnMemory | null {
    if (!this.memory) return null;
    try {
      return this.memory.turnMemory({
        entity,
        toSeq,
        triggers,
        recallIds,
        recallToolAvailable: tools.toolNames.has(RECALL_MEMORY_TOOL),
      });
    } catch (err) {
      this.logger.error({ err, entityId: entity.id }, 'Failed to read the memories of the turn');
      return null;
    }
  }

  /**
   * pre_reply for the batch: a lookup hint for the note, a thinking level for the turn, the
   * memories to recall and the triggers that need no reply. An entity without judgment, a failed
   * request or an engine error leaves the turn as it would be without it; none of them keeps the
   * turn from starting. An abort (the run was cancelled) returns the same and the caller checks
   * run.cancelled.
   */
  private async preReply(
    entity: EntityRow,
    run: ActiveRun,
    tools: ReplyTools,
    triggers: readonly PendingTrigger[],
    toSeq: number,
  ): Promise<{
    lookupHint: boolean;
    thinkingLevel: ThinkingLevel | null;
    recallIds: readonly string[];
    coveredIds: readonly string[];
  }> {
    const none = { lookupHint: false, thinkingLevel: null, recallIds: [], coveredIds: [] };
    const engine = this.judgment;
    if (!engine?.isConfigured(entity)) return none;
    // A trigger whose row left the view is not answered (shownTriggers), so it is not asked about.
    const shown = new Map(
      this.messages
        .listInViewByIds(
          viewOf(entity),
          triggers.map((t) => t.ref.messageId),
        )
        .map((r) => [r.id, r.seq]),
    );
    const asked = triggers.filter((t) => shown.get(t.ref.messageId) === t.ref.seq);
    if (asked.length === 0) return none;
    try {
      const outcome = await engine.preReply(
        { entity, turnId: run.turnId, triggers: asked.map((t) => t.ref), toSeq, tools },
        run.abort.signal,
      );
      return {
        lookupHint: outcome.lookupHint,
        thinkingLevel: outcome.thinkingLevel,
        recallIds: outcome.recall,
        coveredIds: outcome.covered,
      };
    } catch (err) {
      if (run.cancelled) return none;
      this.logger.error({ err, entityId: entity.id }, 'pre_reply failed');
      this.alert('GATEWAY_PRE_REPLY_FAILED', 'error', '回复前判断出错，本轮按默认设置回复', {
        entityId: entity.id,
        error: String(err),
      });
      return none;
    }
  }

  /**
   * The triggers a turn still answers: above the cursor, or below it with a point no turn
   * delivered (a turn can show a message as context while its verdict is still pending), and not
   * retried past triggerMaxAgeSec. The others leave the run's batch, so a verdict that arrives
   * for one during the run makes it a trigger again instead of attaching to the run.
   */
  private answerable(
    entityId: string,
    run: ActiveRun,
    candidates: readonly PendingTrigger[],
    cursor: number | null,
  ): PendingTrigger[] {
    const belowCursor = (seq: number) => cursor !== null && seq <= cursor;
    const unanswered = this.logs.listUndeliveredPointIds(
      pointIdsOf(candidates.filter((t) => belowCursor(t.ref.seq))),
    );
    const undelivered = candidates.filter(
      (t) => !belowCursor(t.ref.seq) || (t.ref.pointId !== null && unanswered.has(t.ref.pointId)),
    );
    for (const t of candidates) {
      if (!undelivered.includes(t)) run.batch.delete(t.ref.messageId);
    }
    const minCreatedAt = this.clock.now() - this.settings.get().gateway.triggerMaxAgeSec * 1000;
    const expired = undelivered.filter((t) => t.retried && t.ref.createdAt < minCreatedAt);
    if (expired.length > 0) {
      const messageIds = expired.map((t) => t.ref.messageId);
      this.logger.warn({ entityId, messageIds }, 'Gave up retrying triggers past triggerMaxAgeSec');
      this.alert('GATEWAY_RETRY_EXPIRED', 'warn', '轮次一直未能启动，已放弃回复过旧的消息', {
        entityId,
        messageIds,
      });
    }
    return undelivered.filter((t) => !expired.includes(t));
  }

  /**
   * The triggers without those her own messages already answered. A dropped one stays in the
   * chat as context, and its point ends as covered, so neither the turn nor a recovery raises it
   * again; a real @ or a quote that came in after pre_reply was asked keeps its trigger.
   */
  private withoutCovered(
    entityId: string,
    run: ActiveRun,
    triggers: PendingTrigger[],
    coveredIds: readonly string[],
  ): PendingTrigger[] {
    const dropped = triggers.filter(
      (t) => coveredIds.includes(t.ref.messageId) && COVERABLE_REASONS.has(t.ref.reason),
    );
    if (dropped.length === 0) return triggers;
    const now = this.clock.now();
    for (const { ref } of dropped) {
      run.batch.delete(ref.messageId);
      if (ref.pointId !== null) {
        this.updatePoint(entityId, ref.pointId, { decision: 'covered', turnId: run.turnId }, now);
      }
    }
    this.logger.info(
      { entityId, messageIds: dropped.map((t) => t.ref.messageId) },
      'Her last messages already answered these',
    );
    return triggers.filter((t) => !dropped.includes(t));
  }

  /** The triggers whose row is among `rows`; a row that left the entity view is not answered. */
  private shownTriggers(
    entityId: string,
    rows: readonly MessageRow[],
    triggers: readonly PendingTrigger[],
  ): PendingTrigger[] {
    const shown = new Map(rows.map((r) => [r.id, r.seq]));
    const lost = triggers.filter((t) => shown.get(t.ref.messageId) !== t.ref.seq);
    if (lost.length > 0) {
      this.logger.warn(
        { entityId, messageIds: lost.map((t) => t.ref.messageId) },
        'Trigger rows left the entity view before delivery',
      );
    }
    return triggers.filter((t) => shown.get(t.ref.messageId) === t.ref.seq);
  }

  /**
   * A chime the turn answers spoke when it is the turn's top reason; with a called trigger in
   * the batch it was upgraded. Returns the points marked spoke.
   */
  private markChimesStarted(entityId: string, refs: readonly TriggerRef[]): string[] {
    const end: ChimeEnd = topReason(refs) === 'chime' ? 'spoke' : 'upgraded';
    const pointIds = refs.flatMap((t) =>
      t.reason === 'chime' && t.pointId !== null ? [t.pointId] : [],
    );
    const now = this.clock.now();
    for (const id of pointIds) this.updatePoint(entityId, id, { chimeEnd: end }, now);
    return end === 'spoke' ? pointIds : [];
  }

  /**
   * Settles what the turn did not deliver. A turn that did not start puts the cursor, its points
   * and its chimes back and retries every trigger. Otherwise steers the runner reports
   * undelivered (always a tail) put the cursor back to the last delivered one and their triggers
   * wait for the follow-up turn. A runner that threw leaves everything delivered, like an error.
   */
  private endTurn(
    entityId: string,
    state: EntityGatewayState,
    run: ActiveRun,
    started: StartedTurn,
  ): TurnSettlement {
    const { result } = started;
    // A runner that threw counts as started, like an error outcome: the model may have seen the
    // update. A turn that did not start hands its late descriptions to the next turn.
    const turnStarted = result === null || result.outcome !== 'not_started';
    this.writeMedia(entityId, 'settle', () =>
      this.turnMedia.settle(entityId, run.turnId, turnStarted),
    );
    if (!result) return NOTHING_LEFT;
    const now = this.clock.now();
    if (result.outcome === 'not_started') {
      // The runner queues steers only while the turn streams, so nothing was steered.
      if (run.steers.length > 0) {
        throw new Error(`Turn ${run.turnId} did not start but has ${run.steers.length} steers`);
      }
      // The wakeups go back to fired with the cursor, for the retry to deliver.
      const restored = this.handle.db.transaction(
        () => {
          if (
            !this.entities.compareAndSetDeliveredSeq(
              entityId,
              run.cursor,
              started.cursorBefore,
              now,
            )
          ) {
            return false;
          }
          this.wakeups.revertDelivered(run.turnId, now);
          return true;
        },
        { behavior: 'immediate' },
      );
      if (!restored) {
        this.logger.warn(
          { entityId, toSeq: run.cursor, cursor: started.cursorBefore },
          'Could not restore the cursor after not_started',
        );
        this.alert('GATEWAY_CURSOR_CONFLICT', 'warn', '轮次未启动，但投递游标已被修改，未重试', {
          entityId,
          expected: run.cursor,
          restore: started.cursorBefore,
        });
        return NOTHING_LEFT;
      }
      for (const t of started.triggers) state.answeredUnjudged.delete(t.ref.messageId);
      this.markPointsTurn(entityId, pointIdsOf(started.triggers), null);
      // The retry marks them again once it starts; a cancelled run has no retry.
      const chimeEnd = run.cancelled ? 'cancelled' : null;
      for (const id of started.spoke) this.updatePoint(entityId, id, { chimeEnd }, now);
      return {
        retry: run.cancelled ? null : started.triggers,
        requeue: [],
        retryWakeups: run.wakeups.length > 0,
      };
    }

    const reported = new Map(result.steers.map((s) => [s.steerId, s.delivered]));
    let deliveredTo = started.toSeq;
    const undelivered: SteerRecord[] = [];
    for (const steer of run.steers) {
      const delivered = reported.get(steer.steerId);
      if (delivered === undefined) {
        throw new Error(`Turn ${run.turnId} did not report steer ${steer.steerId}`);
      }
      if (!delivered) {
        undelivered.push(steer);
      } else if (undelivered.length > 0) {
        throw new Error(
          `Turn ${run.turnId} delivered steer ${steer.steerId} after an undelivered one`,
        );
      } else {
        deliveredTo = steer.toSeq;
      }
    }
    if (undelivered.length === 0) return NOTHING_LEFT;
    if (!this.entities.compareAndSetDeliveredSeq(entityId, run.cursor, deliveredTo, now)) {
      this.logger.warn(
        { entityId, expected: run.cursor, restore: deliveredTo },
        'Could not restore the cursor after undelivered steers',
      );
      this.alert(
        'GATEWAY_CURSOR_CONFLICT',
        'warn',
        '插入的消息没有送达，但投递游标已被修改，未重试',
        { entityId, expected: run.cursor, restore: deliveredTo },
      );
      return NOTHING_LEFT;
    }
    run.cursor = deliveredTo;
    const requeue = undelivered.flatMap((s) => s.triggers);
    for (const t of requeue) {
      run.batch.delete(t.ref.messageId);
      state.answeredUnjudged.delete(t.ref.messageId);
    }
    this.markPointsTurn(entityId, pointIdsOf(requeue), null);
    this.logger.info(
      { entityId, steers: undelivered.map((s) => s.steerId) },
      'Undelivered steers wait for the follow-up turn',
    );
    return { retry: null, requeue, retryWakeups: false };
  }

  private finishRun(
    entityId: string,
    state: EntityGatewayState,
    run: ActiveRun,
    outcome: RunOutcome,
  ): void {
    state.running = null;
    state.run = null;
    if (this.states.get(entityId) !== state) {
      this.resolveIdle(state, true);
      return;
    }
    // Fired wakeups of a halted run stay fired; the halting caller's resume or the next start
    // delivers them.
    if (run.cancelled || this.stopped || this.isSuspended(entityId)) {
      state.triggers = [];
      this.toIdle(entityId, state);
      return;
    }
    // A follow-up turn cancels it before it starts.
    if (outcome.idleCompactAfterMs !== null) {
      this.idleCompactions.arm(entityId, outcome.idleCompactAfterMs);
    }
    for (const t of outcome.requeue) this.pushTrigger(state, { ...t, retried: false });
    const now = this.clock.now();
    const retryAt = now + this.settings.get().gateway.notStartedRetrySec * 1000;
    if (outcome.retry) {
      for (const t of outcome.retry) this.pushTrigger(state, { ...t, retried: true });
    }
    // Only a notify during the run sets it, since the turn cleared it when it read the rows.
    const notified = state.wakeupPending;
    const left = this.firedWakeups.settle(entityId, now);
    // A turn that could not start is retried at that pace, also when a wakeup fired meanwhile:
    // an adapter or provider that is down is never retried at once. So are rows the run did not
    // take (a cursor conflict, a failure before the cursor write); a wakeup that fired during
    // the run gets the follow-up turn at once.
    const retried = outcome.retry || outcome.retryWakeups || (left.length > 0 && !notified);
    if (retried) state.retryAt = retryAt;
    const again = retried && left.length > 0;
    // The owner's turn takes no wakeups, so it says nothing about theirs.
    if (!run.owner) state.wakeupTries = again ? state.wakeupTries + 1 : 0;
    if (again) state.wakeupRetryAt = now + this.firedWakeups.retryMs(state.wakeupTries);
    state.wakeupPending = left.length > 0;
    // The owner comes before the follow-up turn, or a busy group would keep them waiting.
    if (this.ownerInbox.hasQueued(entityId)) {
      this.fireOwner(entityId, state);
      return;
    }
    if (state.triggers.length === 0 && !state.wakeupPending) {
      this.toIdle(entityId, state);
      return;
    }
    state.phase = 'waiting';
    try {
      this.schedule(entityId, state);
    } catch (err) {
      this.logger.error({ err, entityId }, 'Failed to schedule the follow-up turn');
      state.triggers = [];
      this.toIdle(entityId, state);
    }
  }

  // === Steering ===

  /**
   * Moves the trigger into the run's steer queue (out of the follow-up triggers when its @ came
   * first) and appends a flush to the run's chain.
   */
  private queueSteer(
    entityId: string,
    state: EntityGatewayState,
    run: ActiveRun,
    trigger: PendingTrigger,
  ): void {
    let next = trigger;
    const index = state.triggers.findIndex((t) => t.ref.messageId === trigger.ref.messageId);
    const known = state.triggers[index];
    if (known) {
      next = mergeTrigger(known, next);
      state.triggers.splice(index, 1);
    }
    const queuedIndex = run.pendingSteer.findIndex((t) => t.ref.messageId === next.ref.messageId);
    const queued = run.pendingSteer[queuedIndex];
    if (queued) run.pendingSteer[queuedIndex] = mergeTrigger(queued, next);
    else run.pendingSteer.push(next);
    run.chain = run.chain.then(() => this.flushSteers(entityId, state, run));
  }

  /** RunEntityTurnInput.deliverNew, behind the flushes already on the run's chain. */
  private deliverNew(
    entityId: string,
    state: EntityGatewayState,
    run: ActiveRun,
  ): Promise<boolean> {
    const flushed = run.chain.then(() => this.flushSteers(entityId, state, run, true));
    run.chain = flushed;
    return flushed;
  }

  /**
   * One flush on the run's chain: steers every pending trigger into the turn, or hands them to
   * the follow-up turn when the turn never started its cursor or has ended. With `announced` the
   * new messages go in without a trigger as well. Never rejects; false when the turn did not
   * take what there was.
   */
  private async flushSteers(
    entityId: string,
    state: EntityGatewayState,
    run: ActiveRun,
    announced = false,
  ): Promise<boolean> {
    const pending = run.pendingSteer.splice(0).sort(byRefSeq);
    if (pending.length === 0 && !announced) return true;
    this.inFlight += 1;
    try {
      const from = run.cursor;
      if (from === null || run.closed || run.cancelled || !this.isCurrent(entityId, state)) {
        this.toFollowUp(state, pending);
        return false;
      }
      return await this.steerInto(entityId, state, run, from, pending, announced);
    } catch (err) {
      this.logger.error({ err, entityId }, 'Steering failed');
      this.alert('GATEWAY_STEER_FAILED', 'error', '消息未能插入正在进行的回复，改为下一轮回复', {
        entityId,
        error: String(err),
      });
      this.toFollowUp(state, pending);
      return false;
    } finally {
      this.leaveFlight();
    }
  }

  /**
   * Steers the rows after the run's cursor, with the new reply targets, into the running turn,
   * once their media downloads are in (ingestWaitMs at most). Follow-up triggers up to the
   * steer's seq join it, since the cursor moving past them would leave them shown but unanswered.
   * One that waits for its verdict joins only with `announced`, where she is told to answer the
   * new messages now. The cursor moves before the runner is asked, so the turn's own end
   * cannot race it; a turn that is not streaming puts it back and the follow-up turn answers the
   * triggers. false when the turn did not take them.
   */
  private async steerInto(
    entityId: string,
    state: EntityGatewayState,
    run: ActiveRun,
    from: number,
    pending: readonly PendingTrigger[],
    announced: boolean,
  ): Promise<boolean> {
    // The run answers these already; a verdict attached their point to it.
    const fresh = pending.filter((t) => !run.batch.has(t.ref.messageId));
    if (fresh.length === 0 && !announced) return true;
    const entity = this.entities.get(entityId);
    if (!entity?.enabled) {
      this.toFollowUp(state, fresh);
      return false;
    }
    const settings = this.settings.get();
    const view = viewOf(entity);
    const toSeq = this.messages.maxSeqInView(view);
    const window = this.messages.listInView(view, {
      afterSeq: from,
      toSeq,
      limit: settings.gateway.maxDeliveredMessages,
      excludeOutbound: true,
    });
    const freshIds = new Set(fresh.map((t) => t.ref.messageId));
    const followUps = state.triggers.filter(
      (t) =>
        t.ref.seq <= toSeq &&
        !freshIds.has(t.ref.messageId) &&
        !run.batch.has(t.ref.messageId) &&
        (announced || t.ref.pointId !== null || !state.queue.has(t.ref.messageId)),
    );
    const candidates = [...fresh, ...followUps].sort(byRefSeq);
    const inWindow = new Set(window.rows.map((r) => r.id));
    const addedBack = this.messages.listInViewByIds(
      view,
      candidates.filter((t) => !inWindow.has(t.ref.messageId)).map((t) => t.ref.messageId),
    );
    const rows = [...window.rows, ...addedBack].sort((a, b) => a.seq - b.seq);
    // Everything new is on its way into the turn already.
    if (rows.length === 0) return true;
    try {
      await this.clockWait(() =>
        this.media.waitForMessages(
          rows.map((r) => r.id),
          settings.media.ingestWaitMs,
        ),
      );
    } catch (err) {
      this.logger.error({ err, entityId }, 'Waiting for media downloads failed');
    }
    if (run.closed || run.cancelled || !this.isCurrent(entityId, state)) {
      this.toFollowUp(state, fresh);
      return false;
    }
    const triggers = this.shownTriggers(entityId, rows, candidates);
    if (triggers.length === 0 && !announced) return true;
    const omitted = window.omitted - addedBack.filter((r) => r.seq > from).length;
    const refs = triggers.map((t) => t.ref);
    const all = [...run.triggers, ...refs].sort((a, b) => a.seq - b.seq);
    const noteOmitted = run.noteOmitted + omitted;
    const now = this.clock.now();
    const steer = buildSteerBatch({
      rows,
      triggers: refs,
      inspectAvailable: run.inspectAvailable,
      autoVision: run.autoVision,
      maxVisible: settings.media.autoVisionMaxImages,
      turnVisible: run.visible,
      viewBuilder: this.viewBuilder,
      ctx: { view, selfDisplayName: this.loadPersonaRow(entity.personaId).name },
      timeZone: settings.timeZone,
      maxOcrChars: settings.media.maxOcrChars,
      now: new Date(now),
    });
    const mediaPending = run.mediaPending || steer.mediaPending;
    const stickerTarget = run.stickerTarget || steer.stickerTarget;
    const turnNote = buildTurnNote({
      triggers: all,
      omitted: noteOmitted,
      isFirstDelivery: false,
      lookup: run.lookup,
      habits: run.habits,
      memory: run.memory,
      stickerTarget,
      mediaPending,
      hasWakeups: run.wakeups.length > 0,
    });

    if (!this.entities.compareAndSetDeliveredSeq(entityId, from, toSeq, now)) {
      this.logger.warn(
        { entityId, expected: from, toSeq },
        'Delivery cursor changed; steer dropped',
      );
      this.alert(
        'GATEWAY_CURSOR_CONFLICT',
        'warn',
        '投递游标被并发修改，插入的消息改为下一轮回复',
        {
          entityId,
          expected: from,
          toSeq,
        },
      );
      this.toFollowUp(state, triggers);
      return false;
    }
    const steerId = newId('str');
    let disposition: SteerDisposition;
    try {
      disposition = await this.runner.steer(entityId, {
        steerId,
        userMessage: steer.userMessage,
        turnNote,
        toSeq,
        triggers: all,
        triggerType: modeOf(topReason(all)),
        triggeredByNonOperator: all.some((t) => !t.byOperator),
        visibleMedia: steer.visibleMedia,
        announced,
      });
    } catch (err) {
      this.logger.error({ err, entityId }, 'Turn runner steer threw');
      this.alert('GATEWAY_STEER_FAILED', 'error', '消息未能插入正在进行的回复，改为下一轮回复', {
        entityId,
        error: String(err),
      });
      disposition = 'not_taken';
    }
    if (disposition === 'not_taken') {
      if (!this.entities.compareAndSetDeliveredSeq(entityId, toSeq, from, this.clock.now())) {
        this.logger.warn(
          { entityId, expected: toSeq, restore: from },
          'Could not restore the cursor after a steer the turn did not take',
        );
        this.alert(
          'GATEWAY_CURSOR_CONFLICT',
          'warn',
          '消息插入回复失败，投递游标已被修改，未重试',
          { entityId, expected: toSeq, restore: from },
        );
        return false;
      }
      this.toFollowUp(state, triggers);
      return false;
    }
    run.cursor = toSeq;
    run.triggers = all;
    run.noteOmitted = noteOmitted;
    run.mediaPending = mediaPending;
    run.stickerTarget = stickerTarget;
    for (const v of steer.visibleMedia) run.visible.add(v.contentId);
    run.steers.push({ steerId, toSeq, triggers });
    // The steer shows its rows as they are now, the triggers it added back from below the cursor
    // included, so what earlier batches recorded for them goes. A steer the turn never delivers
    // is delivered again by the follow-up turn, whose batch drops these rows before recording
    // its own.
    this.writeMedia(entityId, 'record', () => {
      this.turnMedia.dropUnclaimed(
        entityId,
        rows.map((r) => r.id),
      );
      this.turnMedia.recordPending(entityId, steer.pendingMedia);
    });
    const steered = new Set(triggers.map((t) => t.ref.messageId));
    state.triggers = state.triggers.filter((t) => !steered.has(t.ref.messageId));
    for (const t of triggers) {
      run.batch.set(t.ref.messageId, t);
      if (t.ref.pointId === null && state.queue.has(t.ref.messageId)) {
        state.answeredUnjudged.set(t.ref.messageId, run.turnId);
      }
    }
    this.markPointsTurn(entityId, pointIdsOf(triggers), run.turnId);
    this.dropIdleSpeakers(state, run);
    this.logger.info(
      { entityId, steerId, triggers: triggers.length, toSeq },
      'Steered into the running turn',
    );
    return true;
  }

  /** Triggers the run does not answer wait for the follow-up turn. */
  private toFollowUp(state: EntityGatewayState, triggers: readonly PendingTrigger[]): void {
    for (const t of triggers) this.pushTrigger(state, t);
  }

  /** A speaker whose triggers were all steered waits for nothing any more. */
  private dropIdleSpeakers(state: EntityGatewayState, run: ActiveRun): void {
    const waiting = new Set([...state.triggers, ...run.pendingSteer].map((t) => t.ref.userId));
    for (const userId of [...state.speakers.keys()]) {
      if (!waiting.has(userId)) state.speakers.delete(userId);
    }
  }

  /**
   * Cancels the timer and the judgment queue, drops pending triggers and, when a turn is in
   * progress, cancels it and waits for it to end; then waits for an aborted judgment request to
   * return, so nothing of it lands afterwards. The caller has suspended the entity or stopped the
   * gateway, so nothing new is routed meanwhile.
   */
  private async halt(entityId: string): Promise<void> {
    this.receiveScopes.cancel(entityId);
    // Started before the state is looked at and awaited on every path: an idle compaction
    // outlives the entity's state, which is released once the entity is idle.
    const compaction = this.idleCompactions.end(entityId);
    this.ownerInbox.failQueued(
      entityId,
      this.stopped ? RESTARTED : '这个聊天刚刚被清空上下文、停用或修改，请重新发送',
    );
    const state = this.states.get(entityId);
    if (!state) {
      await compaction;
      return;
    }
    state.queue.cancel();
    this.cancelTimer(state);
    this.cancelChime(entityId, state);
    this.endOpenChimes(entityId, state.triggers, 'cancelled');
    state.triggers = [];
    state.speakers.clear();
    state.retryAt = null;
    state.dueAt = null;
    const running = state.running;
    if (running && state.run) {
      state.run.cancelled = true;
      state.run.abort.abort();
      try {
        await this.runner.abortTurn(entityId);
      } catch (err) {
        this.logger.error({ err, entityId }, 'abortTurn failed');
      }
      await running;
    } else if (state.phase !== 'idle') {
      this.toIdle(entityId, state);
    }
    await compaction;
    await state.queue.whenIdle();
  }

  // === Wakeups ===

  /**
   * The cursor write of a turn and its wakeups' delivery, together or not at all; false, with an
   * alert, when something else moved the cursor.
   */
  private deliver(
    entityId: string,
    run: ActiveRun,
    cursor: number | null,
    toSeq: number,
    wakeups: readonly WakeupRef[],
  ): boolean {
    const now = this.clock.now();
    const delivered = this.handle.db.transaction(
      () => {
        if (!this.entities.compareAndSetDeliveredSeq(entityId, cursor, toSeq, now)) return false;
        this.wakeups.markDelivered(
          wakeups.map((w) => w.id),
          run.turnId,
          now,
        );
        return true;
      },
      { behavior: 'immediate' },
    );
    if (delivered) {
      run.cursor = toSeq;
      return true;
    }
    this.logger.warn(
      { entityId, expected: cursor, toSeq },
      'Delivery cursor changed; batch dropped',
    );
    this.alert('GATEWAY_CURSOR_CONFLICT', 'warn', '投递游标被并发修改，本轮已丢弃', {
      entityId,
      expected: cursor,
      toSeq,
    });
    return false;
  }

  /**
   * After a suspension ends: wakeups that fired while it held were not taken up. Only the
   * outermost resume gets past the suspension check. Runs in finally blocks, so it logs.
   */
  private renotifyFired(entityId: string): void {
    if (this.stopped || this.isSuspended(entityId)) return;
    try {
      if (this.wakeups.listFired(entityId).length === 0) return;
    } catch (err) {
      this.logger.error({ err, entityId }, 'Failed to read fired wakeups after a suspension');
      return;
    }
    this.notifyWakeups(entityId);
  }

  // === State ===

  private stateOf(entityId: string): EntityGatewayState {
    const known = this.states.get(entityId);
    if (known) return known;
    const queue = new EntityJudgmentQueue({
      clock: this.clock,
      mergeWindowMs: () => this.mergeWindowMs(entityId),
      maxPerRequest: () => this.settings.get().gateway.judgmentMaxMessagesPerRequest,
      run: (batch, signal) => this.judgeBatch(entityId, state, batch, signal),
      onIdle: () => {
        this.release(entityId, state);
        this.resolveIdle(state);
      },
    });
    const state: EntityGatewayState = {
      phase: 'idle',
      timer: null,
      retryAt: null,
      dueAt: null,
      triggers: [],
      speakers: new Map(),
      chime: null,
      queue,
      answeredUnjudged: new Map(),
      running: null,
      run: null,
      idleWaiters: [],
      wakeupPending: false,
      wakeupTries: 0,
      wakeupRetryAt: null,
    };
    this.states.set(entityId, state);
    return state;
  }

  /** The state is still the entity's and the entity may act on what it learns. */
  private isCurrent(entityId: string, state: EntityGatewayState): boolean {
    return this.states.get(entityId) === state && !this.stopped && !this.isSuspended(entityId);
  }

  private isIdle(state: EntityGatewayState): boolean {
    return state.phase === 'idle' && !state.queue.busy;
  }

  /**
   * Fired wakeups stay fired in the store: the paths that come here with some pending (a halt, a
   * failure) leave them to the resume's notify or the next start.
   */
  private toIdle(entityId: string, state: EntityGatewayState): void {
    this.cancelTimer(state);
    state.phase = 'idle';
    state.retryAt = null;
    state.wakeupRetryAt = null;
    state.dueAt = null;
    state.wakeupPending = false;
    if (state.triggers.length === 0) state.speakers.clear();
    if (this.ownerInbox.hasQueued(entityId) && this.isCurrent(entityId, state)) {
      this.fireOwner(entityId, state);
      return;
    }
    this.release(entityId, state);
    this.resolveIdle(state);
  }

  /** Goes idle unless fired wakeups wait for a turn; they get one on their own. */
  private idleOrWakeups(entityId: string, state: EntityGatewayState): void {
    if (!state.wakeupPending) {
      this.toIdle(entityId, state);
      return;
    }
    state.phase = 'waiting';
    this.schedule(entityId, state);
  }

  /** Forgets a state with nothing left: idle, no triggers, no turn, nothing being judged. */
  private release(entityId: string, state: EntityGatewayState): void {
    if (
      this.states.get(entityId) === state &&
      state.phase === 'idle' &&
      state.triggers.length === 0 &&
      !state.chime &&
      !state.running &&
      !state.queue.busy
    ) {
      this.states.delete(entityId);
    }
  }

  private dropState(entityId: string): void {
    const state = this.states.get(entityId);
    if (!state) return;
    state.queue.cancel();
    this.cancelTimer(state);
    this.states.delete(entityId);
    this.resolveIdle(state, true);
  }

  private resolveIdle(state: EntityGatewayState, force = false): void {
    if (!force && !this.isIdle(state)) return;
    const waiters = state.idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  private cancelTimer(state: EntityGatewayState): void {
    state.timer?.cancel();
    state.timer = null;
  }

  /** Ends one unit of counted work; the last one wakes the settled() callers. */
  private leaveFlight(): void {
    this.inFlight -= 1;
    if (this.inFlight > 0) return;
    const waiters = this.settleWaiters;
    this.settleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  private suspend(entityId: string): void {
    this.suspended.set(entityId, (this.suspended.get(entityId) ?? 0) + 1);
  }

  private resume(entityId: string): void {
    const depth = (this.suspended.get(entityId) ?? 0) - 1;
    if (depth > 0) this.suspended.set(entityId, depth);
    else this.suspended.delete(entityId);
  }

  private isSuspended(entityId: string): boolean {
    return this.suspended.has(entityId);
  }

  // === Points ===

  /** Writing a point never changes behaviour: a failure is reported and routing goes on. */
  private updatePoint(entityId: string, pointId: string, patch: PointPatch, now: number): void {
    try {
      this.logs.updatePoint(pointId, patch, now);
    } catch (err) {
      this.reportPointFailure(entityId, err);
    }
  }

  private markPointsTurn(
    entityId: string,
    pointIds: readonly string[],
    turnId: string | null,
  ): void {
    if (pointIds.length === 0) return;
    try {
      this.logs.setPointsTurn(pointIds, turnId, this.clock.now());
    } catch (err) {
      this.reportPointFailure(entityId, err);
    }
  }

  /**
   * Writing a late-description record never changes the turn: a failure only costs the
   * <media_update> of a later turn, so it is logged and the turn goes on.
   */
  private writeMedia(entityId: string, write: MediaWrite, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.logger.error({ err, entityId }, MEDIA_WRITE_FAILURES[write]);
    }
  }

  private reportPointFailure(entityId: string, err: unknown): void {
    this.logger.error({ err, entityId }, 'Failed to update a judgment point');
    this.alert('JUDGMENT_LOG_FAILED', 'error', '判断记录写入失败', {
      entityId,
      error: String(err),
    });
  }

  // === Lookups ===

  /**
   * The persona's judgment config, or null with an alert when it fails the strict schema. The
   * alert is recorded once per stored value: saving the persona changes updated_at and allows
   * the next one.
   */
  private judgmentConfig(entity: EntityRow): PersonaJudgmentConfig | null {
    const row = this.handle.db
      .select({
        id: personas.id,
        json: personas.judgmentConfigJson,
        updatedAt: personas.updatedAt,
      })
      .from(personas)
      .where(eq(personas.id, entity.personaId))
      .get();
    if (!row) throw new Error(`Persona ${entity.personaId} of entity ${entity.id} is missing`);
    try {
      return parsePersonaJudgmentConfig(row.json, this.judgmentTuning);
    } catch (err) {
      const key = `${row.id}@${row.updatedAt}`;
      if (this.configAlerts.get(entity.id) !== key) {
        this.configAlerts.set(entity.id, key);
        this.logger.error(
          { err, entityId: entity.id, personaId: row.id },
          'Invalid judgment config',
        );
        this.alert('GATEWAY_JUDGMENT_CONFIG_INVALID', 'error', '角色的判断配置无效，消息未排队', {
          entityId: entity.id,
          personaId: row.id,
          error: String(err),
        });
      }
      return null;
    }
  }

  private loadPersonaRow(personaId: string): { name: string; aliasesJson: string } {
    const row = this.handle.db
      .select({ name: personas.name, aliasesJson: personas.aliasesJson })
      .from(personas)
      .where(eq(personas.id, personaId))
      .get();
    if (!row) throw new Error(`Persona ${personaId} is missing`);
    return row;
  }

  private personaCapabilities(personaId: string): PersonaCapabilities {
    const row = this.handle.db
      .select({ capabilitiesJson: personas.capabilitiesJson })
      .from(personas)
      .where(eq(personas.id, personaId))
      .get();
    if (!row) throw new Error(`Persona ${personaId} is missing`);
    return parsePersonaCapabilities(row.capabilitiesJson);
  }

  /**
   * Null when the stored aliases do not validate: the message is still stored, but the entity
   * routes nothing, the same as for an invalid judgment config.
   */
  private loadTriggerPersona(entity: EntityRow): { name: string; aliases: string[] } | null {
    const row = this.loadPersonaRow(entity.personaId);
    try {
      return { name: row.name, aliases: parsePersonaAliases(row.aliasesJson) };
    } catch (err) {
      this.logger.error(
        { err, entityId: entity.id, personaId: entity.personaId },
        'Invalid persona aliases',
      );
      this.alert('GATEWAY_PERSONA_ALIASES_INVALID', 'error', '角色的别名配置无效，消息未排队', {
        entityId: entity.id,
        personaId: entity.personaId,
        error: String(err),
      });
      return null;
    }
  }

  private requireRow(messageId: string): MessageRow {
    const row = this.messages.getById(messageId);
    if (!row) throw new Error(`Message ${messageId} is missing`);
    return row;
  }

  private refOf(
    row: MessageRow,
    reason: TriggerReason,
    sender: SenderInfo,
    pointId: string | null,
  ): TriggerRef {
    return {
      messageId: row.id,
      seq: row.seq,
      userId: row.userId,
      reason,
      createdAt: row.createdAt,
      byOperator: sender.isOperator,
      pointId,
    };
  }

  /** One unread alert per chat counts its failed turns, as every message may start one more. */
  private alertFailedTurn(
    { entityId, turnId }: RunEntityTurnInput,
    outcome: 'error' | 'timeout',
    error: string | null,
  ): void {
    let chat = entityId;
    try {
      const entity = this.entities.get(entityId);
      if (entity) chat = chatNameOf(this.handle, entity.groupId).name;
    } catch (err) {
      this.logger.error({ err, entityId }, 'Failed to look up the name of a chat');
    }
    const title = `「${chat}」有一轮回复${outcome === 'timeout' ? '超时' : '失败'}`;
    this.alert(
      'GATEWAY_TURN_FAILED',
      'error',
      title,
      { entityId, turnId, error },
      { source: `entity:${entityId}`, countInto: 'unread' },
    );
  }

  private alert(
    code: AlertCode,
    severity: AlertSeverity,
    title: string,
    detail: Record<string, unknown>,
    options: Partial<Pick<AlertInput, 'source' | 'countInto'>> = {},
  ): void {
    try {
      this.alerts.record({
        code,
        severity,
        source: 'gateway',
        title,
        detail,
        now: this.clock.now(),
        ...options,
      });
    } catch (err) {
      this.logger.error({ err, code }, 'Failed to record an alert');
    }
  }
}
