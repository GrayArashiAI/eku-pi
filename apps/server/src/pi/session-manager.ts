import fs from 'node:fs';
import path from 'node:path';
import { type AssistantMessage, getCurrentSystemMessage } from '@earendil-works/pi-ai';
import {
  type AgentBeforeSettleEvent,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionFactory,
  ModelRuntime,
  type ProviderConfig,
  type SessionBeforeCompactEvent,
  type SessionCompactEvent,
  type SessionEntry,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import {
  type AlertCode,
  type AlertSeverity,
  chatTypeSchema,
  type ModelFallbackStep,
  modelGroupRolesSchema,
  parsePersonaAliases,
  parsePersonaCapabilities,
  parsePersonaJudgmentConfig,
  type ThinkingLevel,
  thinkingLevelSchema,
} from '@eku-pi/shared';
import { and, eq } from 'drizzle-orm';
import { AlertRepository } from '../db/alerts.js';
import { EntityRepository, type EntityRow } from '../db/entities.js';
import { newId } from '../db/ids.js';
import { MessageRepository, viewOf } from '../db/messages.js';
import { ownerNamesOf } from '../db/owners.js';
import { accounts, groupMappings, modelGroups, personas, usageLedger } from '../db/schema.js';
import { TurnSnapshotRepository } from '../db/turn-snapshots.js';
import { withMediaPendingNote } from '../gateway/turn-input.js';
import type {
  IdleCompactionResult,
  PreparedSession,
  RunEntityTurnInput,
  RunEntityTurnResult,
  SteerDisposition,
  SteerInput,
  TriggerRef,
  TurnOutcome,
  TurnRunner,
} from '../gateway/types.js';
import { withUnsentNote } from '../gateway/unsent-note.js';
import { RECALL_MEMORY_TOOL } from '../memory/note.js';
import {
  leftToSeqForCut,
  loadTurnStarts,
  oldestKeptTurnEnd,
  seqBelowNewest,
  turnStartsOnBranch,
} from '../memory/positions.js';
import { classifyProviderError, type KeyPool, stepLabel } from '../providers/key-pool.js';
import { type RoleChain, readRoleSteps, roleChain } from '../providers/role-chain.js';
import { filterUsableSteps, type UsableStep } from '../providers/usable-steps.js';
import type { InspectTurnPort } from '../tools/inspect-media.js';
import type { CardSources } from '../tools/link-card.js';
import {
  type PreSendContext,
  type PreSendPort,
  SEND_MESSAGE_TOOL,
  type SendMessageOffer,
  type SendMessageToolContext,
} from '../tools/send-message.js';
import { STAY_SILENT_TOOL } from '../tools/stay-silent.js';
import { WEB_SEARCH_TOOL } from '../tools/web-search.js';
import type { TurnNotes } from '../transcript/session-steps.js';
import { type Clock, RealClock } from '../util/clock.js';
import { errorText } from '../util/error-text.js';
import type { ToolTime } from '../util/tool-budget.js';
import { toPiTokens } from './compaction.js';
import { GoogleSearch } from './google-search.js';
import type {
  CompactionHandler,
  ConversationScope,
  MemoryExtractionHook,
  MemoryExtractionRequest,
  RuntimeScope,
  SummaryModelCall,
} from './hooks.js';
import { assistantText, type OneShotLlm } from './one-shot.js';
import { buildChatSystemPrompt } from './prompt-builder.js';
import { transformContextForProvider } from './provider-closure.js';
import { PI_DEFAULT_THINKING_LEVEL, registerProviders } from './provider-registration.js';
import {
  MODEL_SECTION_TEXT,
  runtimePromptSections,
  storedPromptDiffers,
} from './session-prompt.js';
import { isolates, SessionTools, type SessionToolsOptions } from './session-tools.js';
import { listedSkills } from './skills.js';
import { withTemperature } from './temperature.js';
import { refusesRequiredToolCall, requireToolCall } from './tool-choice.js';
import { TurnClock } from './turn-clock.js';
import { injectTurnImages, userMessageText } from './turn-images.js';
import { appendTurnNote } from './turn-note.js';
import { TurnPictures } from './turn-pictures.js';
import {
  deliverSteer,
  dropCutMemories,
  dropQueued,
  type EntityRuntime,
  hasSpokenInGroup,
  isAssistant,
  MAX_UNSENT_RETRIES,
  stopRequestTimer,
  stopTimer,
  type TurnState,
  type TurnSteer,
  timeoutMessage,
  turnVisionMode,
  visionModeOf,
} from './turn-state.js';
import { TypingIndicator } from './typing-indicator.js';
import { unsentTextOf, withTextAsCall } from './unsent-text.js';
import { sumUsage } from './usage.js';

/** What pi's compact() throws when the branch has nothing before its kept tail to summarize. */
const PI_NOTHING_TO_COMPACT: ReadonlySet<string> = new Set([
  'Nothing to compact (session too small)',
  'Already compacted',
]);

/** Lowest first. */
const THINKING_ORDER = thinkingLevelSchema.options;

/** The higher of the two; a null floor leaves the level as it is. */
function maxLevel(level: ThinkingLevel, floor: ThinkingLevel | null): ThinkingLevel {
  if (floor === null) return level;
  return THINKING_ORDER.indexOf(floor) > THINKING_ORDER.indexOf(level) ? floor : level;
}

export interface EntitySessionManagerOptions extends SessionToolsOptions {
  keyPool: KeyPool;
  sessionsDir: string;
  compactionHandler: CompactionHandler;
  /** Runs the chat summary request outside the session. */
  oneShot: Pick<OneShotLlm, 'call'>;
  memoryHook: MemoryExtractionHook;
  /** Absent: sends are never checked. */
  preSend?: PreSendPort;
  clock?: Clock;
  inMemorySessions?: boolean;
  /** Test fakes. A provider id listed here is registered from this config instead of its DB row,
   *  after the rows. The DB row still supplies the context window, output limit, compaction policy
   *  and closure flag. */
  extraProviderRegistrations?: Array<{ providerId: string; config: ProviderConfig }>;
}

/** What pi holds of a chat right now, ahead of the session file. */
export interface LiveSession {
  /** null while the chat has no session loaded; its file then holds everything. */
  session: {
    /** The session file's name. */
    id: string;
    entries: readonly SessionEntry[];
    /** The answer the model is writing; its entry follows the last one. */
    writing: AssistantMessage | null;
    /** The running turn's, once its batch is in the session. */
    notes: TurnNotes | null;
  } | null;
  /**
   * While a turn runs, the seq up to which the model has the chat's messages; the entity's cursor
   * is ahead of it then. null between turns.
   */
  receivedToSeq: number | null;
}

/** Requests to the step's model carry Google Search now. */
function searchesOnGoogle(search: GoogleSearch, step: UsableStep): boolean {
  return step.provider.kind === 'google' && search.available(step.provider.id, step.step.modelId);
}

export class EntitySessionManager implements TurnRunner {
  private readonly runtimes = new Map<string, EntityRuntime>();
  /**
   * Entities whose stored session was replaced for a changed prompt and in whose new one no turn
   * has started, with whether prepareSession has reported it. Kept apart from the runtime, which
   * may be built again before that turn.
   */
  private readonly restarted = new Map<string, boolean>();
  /**
   * Entities with a runTurn or an idle compaction in progress, mapped to a promise that settles
   * when it ends.
   */
  private readonly running = new Map<string, Promise<void>>();
  /**
   * Entities whose turn has not put its batch into the session yet, mapped to the seq below the
   * batch's first row.
   */
  private readonly incoming = new Map<string, number>();
  /** Running entities whose abort arrived before their turn state existed. */
  private readonly abortBeforeStart = new Set<string>();
  /**
   * Main models, by step label, that refused a request because it required a tool call. Kept until
   * a restart, after which the first request finds out again.
   */
  private readonly freeToolChoice = new Set<string>();
  /** Bumped by every invalidate, so a runtime built while one ran is treated as stale. */
  private generation = 0;
  /** Gemini models whose service refused Google Search, and until when; see GoogleSearch. */
  private readonly googleSearchPaused = new Map<string, number>();
  /** The ones already alerted, so a key that never has the search alerts once per process. */
  private readonly googleSearchAlerted = new Set<string>();
  private readonly clock: Clock;
  private readonly alerts: AlertRepository;
  private readonly entitiesRepo: EntityRepository;
  private readonly messages: MessageRepository;
  private readonly snapshots: TurnSnapshotRepository;
  private readonly turnClock: TurnClock;
  private readonly pictures: TurnPictures;
  private readonly tools: SessionTools;

  constructor(private readonly opts: EntitySessionManagerOptions) {
    this.clock = opts.clock ?? new RealClock();
    this.alerts = new AlertRepository(opts.handle);
    this.entitiesRepo = new EntityRepository(opts.handle);
    this.messages = new MessageRepository(opts.handle);
    this.snapshots = new TurnSnapshotRepository(opts.handle);
    this.turnClock = new TurnClock(opts, this.clock);
    this.pictures = new TurnPictures(opts);
    this.tools = new SessionTools(opts, this.clock, (...alert) => this.recordAlert(...alert));
    // The time zone is the only app setting inside the system prompt.
    opts.settings.onChange((next, prev) => {
      if (next.timeZone !== prev.timeZone) this.invalidate({ kind: 'all' });
    });
  }

  isRunning(entityId: string): boolean {
    return this.running.has(entityId);
  }

  live(entityId: string): LiveSession {
    const runtime = this.runtimes.get(entityId);
    const incoming = this.incoming.get(entityId);
    const turn = runtime?.turn;
    const steers = turn?.steers.filter((s) => s.delivered) ?? [];
    const receivedToSeq =
      incoming ?? (turn ? Math.max(turn.input.viewMaxSeq, ...steers.map((s) => s.toSeq)) : null);
    const file = runtime?.session.sessionFile;
    if (!runtime || file === undefined) return { session: null, receivedToSeq };
    const message = runtime.session.state.streamingMessage;
    return {
      session: {
        id: path.basename(file),
        entries: runtime.sessionManager.getBranch(),
        writing: message?.role === 'assistant' ? message : null,
        notes: turn && incoming === undefined ? { turnNote: turn.input.turnNote, steers } : null,
      },
      receivedToSeq,
    };
  }

  async abortTurn(entityId: string): Promise<void> {
    const done = this.running.get(entityId);
    const runtime = this.runtimes.get(entityId);
    if (!done) return;
    if (runtime?.idle) {
      // The compaction handler's request listens to the idle controller; pi's own controller
      // stops the rest of compact().
      runtime.idle.abort.abort();
      runtime.session.abortCompaction();
    } else if (runtime?.turn) {
      const turn = runtime.turn;
      turn.abortRequested = true;
      stopTimer(turn);
      await runtime.session.abort();
      runtime.session.clearQueue();
    } else {
      // The turn is still being prepared; it checks this before prompting.
      this.abortBeforeStart.add(entityId);
    }
    await done;
  }

  /**
   * Queues the message into the streaming turn. pi delivers the text before the turn's next model
   * call (message_start), and only then do its note, triggers and reply mode take over the turn
   * and seenToSeq rise. A non-operator's message switches the injection check on at once, since
   * any later send may follow it. pi's steer runs the input handlers before it queues, so the
   * call is tracked and awaited before the turn's final clearQueue.
   *
   * Once she has spoken in a group chat's turn it takes no more: what she just said may already
   * answer the message, which only pre_reply of the follow-up turn asks about. An announced one
   * still goes in, since she is writing another message that has to fit it.
   */
  async steer(entityId: string, input: SteerInput): Promise<SteerDisposition> {
    const runtime = this.runtimes.get(entityId);
    const turn = runtime?.turn;
    if (
      !runtime ||
      !turn?.started ||
      turn.loopEnded ||
      turn.abortRequested ||
      turn.timedOut ||
      (!input.announced && hasSpokenInGroup(runtime, turn)) ||
      !runtime.session.isStreaming
    ) {
      return 'not_taken';
    }
    const newest = input.triggers[input.triggers.length - 1];
    if (!newest) throw new Error('A steer needs at least one trigger');
    const known = new Set([
      ...turn.input.triggers.map((t) => t.seq),
      ...turn.steers.flatMap((s) => s.triggerSeqs),
    ]);
    const steer: TurnSteer = {
      steerId: input.steerId,
      text: input.userMessage,
      toSeq: input.toSeq,
      triggerSeqs: input.triggers.filter((t) => !known.has(t.seq)).map((t) => t.seq),
      turnNote: input.turnNote,
      trigger: newest,
      triggers: input.triggers,
      triggerType: input.triggerType,
      visibleMedia: input.visibleMedia,
      delivered: false,
      announced: input.announced,
      dropped: false,
    };
    const previousNonOperator = turn.sendCtx.triggeredByNonOperator;
    turn.steers.push(steer);
    turn.sendCtx.triggeredByNonOperator ||= input.triggeredByNonOperator;
    try {
      await this.queueSteer(runtime, turn, steer);
    } catch (err) {
      turn.steers.splice(turn.steers.indexOf(steer), 1);
      turn.sendCtx.triggeredByNonOperator = previousNonOperator;
      throw err;
    }
    // She spoke while pi ran the input handlers.
    dropQueued(runtime, turn);
    return 'queued';
  }

  private queueSteer(runtime: EntityRuntime, turn: TurnState, steer: TurnSteer): Promise<unknown> {
    steer.dropped = false;
    const queued = runtime.session.steer(steer.text);
    turn.steersInFlight.push(queued);
    return queued;
  }

  /**
   * Has pi show every message the turn has not, right behind the call that runs now: what is
   * queued or was dropped when she spoke, then what the gateway has not steered yet.
   */
  private async announceNew(runtime: EntityRuntime, turn: TurnState): Promise<boolean> {
    if (!turn.input.deliverNew) return false;
    for (const steer of turn.steers) {
      if (steer.dropped) await this.queueSteer(runtime, turn, steer);
    }
    const taken = await turn.input.deliverNew();
    // Asked for last, so that a steer the gateway was still preparing counts as well.
    for (const steer of turn.steers) {
      if (!steer.delivered) steer.announced = true;
    }
    return taken;
  }

  /**
   * Called once the prompt loop is over: no steer is taken any more, the calls still queueing
   * finish, and whatever pi has not delivered is dropped, so it never reaches a later turn.
   */
  private async closeSteering(runtime: EntityRuntime, turn: TurnState): Promise<void> {
    turn.loopEnded = true;
    await Promise.allSettled(turn.steersInFlight);
    runtime.session.clearQueue();
  }

  /**
   * Once she has spoken, neither another model nor a second attempt takes over a failed request.
   * The steers that only such a request has carried count as undelivered again and leave the
   * context, so the follow-up turn answers them. Returns the turn's entries with what that added.
   */
  private returnUnanswered(
    runtime: EntityRuntime,
    turn: TurnState,
    entries: SessionEntry[],
  ): SessionEntry[] {
    if (turn.sentMessageIds.length === 0 && !turn.unclearSend) return entries;
    const answered = entries.findLastIndex(
      (e) =>
        e.type === 'message' &&
        isAssistant(e.message) &&
        e.message.stopReason !== 'error' &&
        e.message.stopReason !== 'aborted',
    );
    const carried = new Map<string | null, string>();
    for (const e of entries.slice(answered + 1)) {
      if (e.type === 'message') carried.set(userMessageText(e.message), e.id);
    }
    const first = turn.steers.findIndex((s) => s.delivered && carried.has(s.text));
    if (first === -1) return entries;
    const { sessionManager } = runtime;
    const last = sessionManager.getLeafId();
    for (const steer of turn.steers.slice(first)) {
      steer.delivered = false;
      const entryId = carried.get(steer.text);
      if (entryId) sessionManager.appendContextEdit(entryId, null);
    }
    runtime.session.refreshContext();
    return [...entries, ...this.entriesAfter(sessionManager, last)];
  }

  invalidate(scope: RuntimeScope): void {
    this.generation++;
    for (const runtime of [...this.runtimes.values()]) {
      if (!this.matches(runtime, scope)) continue;
      if (this.running.has(runtime.entityId)) {
        runtime.stale = true;
      } else {
        this.disposeRuntime(runtime);
      }
    }
  }

  async disposeEntity(entityId: string): Promise<void> {
    await this.abortTurn(entityId);
    const runtime = this.runtimes.get(entityId);
    if (runtime) this.disposeRuntime(runtime);
    this.restarted.delete(entityId);
  }

  async disposeAll(): Promise<void> {
    for (const id of [...new Set([...this.runtimes.keys(), ...this.running.keys()])]) {
      await this.disposeEntity(id);
    }
  }

  async prepareSession(entityId: string): Promise<PreparedSession> {
    if (this.running.has(entityId)) {
      throw new Error(`Entity ${entityId} has a running turn`);
    }
    const unprepared: PreparedSession = {
      restarted: false,
      toolNames: new Set(),
      webSearch: null,
      thinkingSupported: false,
      autoVision: false,
    };
    try {
      const entity = this.entitiesRepo.get(entityId);
      if (!entity?.enabled) return unprepared;
      const runtime = await this.getRuntime(entity);
      const usable = this.usableSteps(runtime, this.mainChain(runtime).steps);
      // The turn's pictures are chosen for the step the turn will start on.
      const first = this.startingStep(usable);
      const restarted = this.restarted.has(entityId);
      if (restarted) this.restarted.set(entityId, true);
      return {
        restarted,
        toolNames: runtime.toolNames,
        webSearch: runtime.toolNames.has(WEB_SEARCH_TOOL)
          ? 'tool'
          : first && runtime.googleSearch && searchesOnGoogle(runtime.googleSearch, first)
            ? 'native'
            : null,
        thinkingSupported: usable.some((s) => s.model.supportsThinking),
        autoVision: first !== undefined && visionModeOf(first) === 'auto_current_turn',
      };
    } catch (err) {
      // runTurn builds the runtime again and reports the failure as not_started.
      this.opts.logger.debug({ err, entityId }, 'runtime not prepared');
      return unprepared;
    }
  }

  /**
   * Ends the entity's session. Every row of the view has then left her context: the gateway
   * moves the delivery cursor to the same maximum right after, so none of them is delivered again.
   */
  async resetEntitySession(entityId: string): Promise<void> {
    await this.abortTurn(entityId);
    const entity = this.entitiesRepo.get(entityId);
    if (!entity) throw new Error(`Entity ${entityId} not found`);
    const runtime = this.runtimes.get(entityId);

    this.reportPosition(this.scopeOf(entity), 'reset', () =>
      this.messages.maxSeqInView(viewOf(entity)),
    );

    if (runtime) this.disposeRuntime(runtime);
    const now = this.clock.now();
    this.entitiesRepo.setActiveSessionPath(entityId, null, now);
    this.entitiesRepo.setContextStarted(entityId, now, now);
  }

  /**
   * Tells the memory hook that the view's rows up to the computed seq have left her context. A
   * failure is an alert, never an exception: the session goes on whatever memory records.
   */
  private reportPosition(
    scope: ConversationScope,
    reason: MemoryExtractionRequest['reason'],
    leftToSeq: () => number | null,
  ): void {
    try {
      const seq = leftToSeq();
      // No row of the view has left.
      if (seq === null || seq <= 0) return;
      this.opts.memoryHook.extract({ scope, reason, leftToSeq: seq });
    } catch (err) {
      this.positionFailed(scope.entityId, reason, err);
    }
  }

  private positionFailed(entityId: string, reason: string, err: unknown): void {
    this.opts.logger.error({ err, entityId, reason }, 'memory position not recorded');
    this.recordAlert('MEMORY_POSITION_FAILED', 'warn', entityId, '记录记忆整理位置失败', {
      reason,
      error: String(err),
    });
  }

  async runTurn(input: RunEntityTurnInput): Promise<RunEntityTurnResult> {
    if (this.running.has(input.entityId)) {
      throw new Error(`Entity ${input.entityId} already has a running turn`);
    }
    let finish = () => {};
    this.running.set(
      input.entityId,
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    this.incoming.set(input.entityId, (input.delivered?.fromSeq ?? input.viewMaxSeq + 1) - 1);
    try {
      return await this.runTurnInner(input);
    } finally {
      this.running.delete(input.entityId);
      this.incoming.delete(input.entityId);
      this.abortBeforeStart.delete(input.entityId);
      const runtime = this.runtimes.get(input.entityId);
      if (runtime) {
        runtime.turn?.typing?.end();
        runtime.turn = null;
        if (runtime.stale) this.disposeRuntime(runtime);
      }
      finish();
    }
  }

  /**
   * Compacts the session between turns, once its cache has expired. It holds the entity's slot
   * in `running` like a turn, so prepareSession and runTurn refuse to overlap it and abortTurn
   * stops it.
   */
  async compactIdle(entityId: string): Promise<IdleCompactionResult> {
    if (this.running.has(entityId)) {
      throw new Error(`Entity ${entityId} has a running turn`);
    }
    const runtime = this.runtimes.get(entityId);
    if (!runtime || runtime.stale) return 'skipped';
    // Measured again on the session as it is now, not as the turn that armed the timer saw it.
    if (!this.aboveIdleRatio(runtime)) return 'skipped';

    let finish = () => {};
    this.running.set(
      entityId,
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const idle = { abort: new AbortController() };
    runtime.idle = idle;
    try {
      // Nothing is awaited before this call, so an abort lands inside compact(), where the
      // compaction handler sees the idle controller.
      await runtime.session.compact();
      return 'compacted';
    } catch (err) {
      const message = errorText(err);
      if (PI_NOTHING_TO_COMPACT.has(message)) return 'skipped';
      if (idle.abort.signal.aborted) return 'aborted';
      // A failed summary already raised COMPACTION_FAILED in the handler.
      this.opts.logger.warn({ err, entityId }, 'idle compaction failed');
      return 'failed';
    } finally {
      this.running.delete(entityId);
      this.abortBeforeStart.delete(entityId);
      runtime.idle = null;
      if (runtime.stale) this.disposeRuntime(runtime);
      finish();
    }
  }

  /**
   * The session's context is at least the active model's idle-compaction ratio of the point
   * where pi compacts on its own (context window minus the reserve). Unknown right after a
   * compaction, until a model has answered again.
   */
  private aboveIdleRatio(runtime: EntityRuntime): boolean {
    const row = runtime.activeStep.model;
    if (row.idleCompactRatio <= 0) return false;
    const tokens = runtime.session.getContextUsage()?.tokens ?? null;
    if (tokens === null) return false;
    const label = stepLabel(runtime.activeStep);
    const policy = runtime.policies.get(label);
    if (!policy) throw new Error(`No compaction policy for ${label}`);
    return tokens >= row.idleCompactRatio * (row.contextWindow - policy.reserveTokens);
  }

  /** The active model's cache TTL when the session is worth compacting while idle. */
  private idleCompactAfterMs(runtime: EntityRuntime): number | null {
    try {
      return this.aboveIdleRatio(runtime) ? runtime.activeStep.model.cacheTtlSec * 1000 : null;
    } catch (err) {
      // The turn has ended; a session that cannot be measured is just not compacted early.
      this.opts.logger.error({ err, entityId: runtime.entityId }, 'context usage not measured');
      return null;
    }
  }

  private async runTurnInner(input: RunEntityTurnInput): Promise<RunEntityTurnResult> {
    const startedAt = this.clock.now();
    const notStarted = (error: string): RunEntityTurnResult => ({
      outcome: 'not_started',
      snapshotId: null,
      error,
      steers: [],
      idleCompactAfterMs: null,
    });

    let runtime: EntityRuntime;
    let entity: EntityRow;
    let turn: TurnState;
    try {
      const found = this.entitiesRepo.get(input.entityId);
      if (!found?.enabled) throw new Error(`Entity ${input.entityId} is missing or disabled`);
      entity = found;
      const adapter = this.opts.getAdapter(entity.accountId);
      if (!adapter) throw new Error(`No running adapter for account ${entity.accountId}`);
      // A turn whose reply cannot go out would still count as the delivery of its messages and
      // wakeups, so nothing would bring them up again. The owner reads the reply on the web page.
      if (input.triggerType !== 'owner' && adapter.canReach && !(await adapter.canReach())) {
        throw new Error(`Account ${entity.accountId} cannot reach its platform now`);
      }
      runtime = await this.getRuntime(entity);
      // The prompt changed after prepareSession: the batch counts on a context that the new
      // session does not have. The retry builds it again.
      if (this.restarted.get(entity.id) === false) {
        throw new Error('The session was replaced while the batch was built');
      }
      const begun = this.beginTurn(runtime, entity, input);
      turn = begun.turn;
      await this.activateStep(runtime, turn, begun.first);
      // An abort during preparation has no stream to stop, so the prompt must not start.
      if (turn.abortRequested || this.abortBeforeStart.has(input.entityId)) {
        await this.closeSteering(runtime, turn);
        return notStarted('aborted before the turn started');
      }
    } catch (err) {
      const message = errorText(err);
      this.opts.logger.warn({ err, entityId: input.entityId }, 'turn not started');
      return notStarted(message);
    }

    const { session, sessionManager } = runtime;
    const leafBefore = sessionManager.getLeafId();
    let thrown: string | null = null;
    let promptText = input.userMessage;

    turn.typing?.show();
    this.turnClock.startTimer(runtime, turn);
    while (true) {
      try {
        await session.prompt(promptText, {
          expandPromptTemplates: false,
          preflightResult: (disposition) => {
            // pi reports "started" once the batch has gone into a run. A throw before that never
            // showed the batch to a model, so the gateway may deliver it again; a throw after it
            // may follow a delivered send_message, so the turn ends as an error and the batch is
            // not re-run.
            if (disposition === 'started') {
              turn.started = true;
              this.restarted.delete(entity.id);
            }
          },
        });
      } catch (err) {
        const message = errorText(err);
        if (!turn.started) {
          stopTimer(turn);
          await this.closeSteering(runtime, turn);
          this.opts.logger.warn({ err, entityId: entity.id }, 'prompt preflight failed');
          return notStarted(message);
        }
        thrown = message;
        break;
      }
      if (!turn.timedOut || turn.abortRequested) break;

      if (turn.timedOut === 'request') {
        this.opts.keyPool.recordFailure(
          { providerId: runtime.activeStep.provider.id, modelId: runtime.activeStep.step.modelId },
          { category: 'timeout', message: timeoutMessage(turn) },
        );
        turn.rotation?.failed(runtime.activeStep.step);
      }
      const next =
        turn.timedOut === 'request' && turn.sentMessageIds.length === 0 && !turn.unclearSend
          ? this.nextCandidate(turn)
          : null;
      if (!next) break;

      try {
        // Steers of the first attempt go into the retried prompt, not into pi's queue.
        await Promise.allSettled(turn.steersInFlight);
        session.clearQueue();
        // Remove the first attempt from the projection so the next model sees the batch once.
        this.editOutEntriesAfter(sessionManager, leafBefore);
        session.refreshContext();
        await this.activateStep(runtime, turn, next);
      } catch (err) {
        this.opts.logger.error({ err, entityId: entity.id }, 'retry after timeout failed');
        // The retry had begun, so its failure is the turn's outcome.
        turn.timedOut = null;
        thrown = errorText(err);
        break;
      }
      turn.timedOut = null;
      if (turn.abortRequested) break;
      // Nothing can steer before the retried prompt starts: the session is not streaming.
      promptText = [input.userMessage, ...turn.steers.map((s) => s.text)].join('\n');
      turn.folded = { text: promptText, steers: [...turn.steers] };
      // The retried model sees the batch and the steers only. What a pre-send bounce or read_chat
      // showed the first attempt is gone, so the turn's view and pre-send state start over from
      // that prompt, and a send is checked against every message it has not shown.
      turn.seenToSeq = input.viewMaxSeq;
      for (const s of turn.steers) deliverSteer(turn, s);
      turn.preSendCheckedToSeq = input.viewMaxSeq;
      turn.revisionsLeft = turn.maxRevisions;
      turn.skipFreshCheckOnce = false;
      turn.sendBlocked = false;
      turn.unsentText = '';
      turn.unsentRetriesLeft = MAX_UNSENT_RETRIES;
      // The batch comes with its memories again; what the memory tools returned is gone.
      turn.recalledMemoryIds = new Set(input.recalledMemoryIds);
      this.turnClock.startTimer(runtime, turn);
    }
    stopTimer(turn);
    await this.closeSteering(runtime, turn);

    let turnEntries: SessionEntry[] = [];
    try {
      turnEntries = this.entriesAfter(sessionManager, leafBefore);
    } catch (err) {
      this.opts.logger.error(
        { err, entityId: entity.id },
        'cannot read this turn from the session',
      );
      thrown ??= errorText(err);
    }
    const assistants = turnEntries
      .filter((e): e is Extract<SessionEntry, { type: 'message' }> => e.type === 'message')
      .map((e) => e.message)
      .filter(isAssistant);
    const lastAssistant = assistants[assistants.length - 1];

    let outcome: Exclude<TurnOutcome, 'not_started'>;
    let error: string | null = null;
    if (turn.timedOut) {
      outcome = 'timeout';
      error = timeoutMessage(turn);
    } else if (thrown !== null) {
      outcome = 'error';
      error = thrown;
    } else if (turn.abortRequested || lastAssistant?.stopReason === 'aborted') {
      outcome = 'aborted';
      error = lastAssistant?.errorMessage ?? null;
    } else if (!lastAssistant || lastAssistant.stopReason === 'error') {
      outcome = 'error';
      error = lastAssistant?.errorMessage ?? 'the model returned no reply';
    } else {
      outcome = 'completed';
      this.opts.keyPool.markSuccess(runtime.activeStep.provider.id);
      turn.rotation?.answered(runtime.activeStep.step);
    }

    if (outcome === 'error' || outcome === 'timeout') {
      turnEntries = this.returnUnanswered(runtime, turn, turnEntries);
    }

    const wroteText = assistants.some(
      (m) => m.stopReason !== 'error' && m.stopReason !== 'aborted' && assistantText(m) !== '',
    );
    // Unsent text is no anomaly after a blocked send, where the check told the model not to send,
    // or after stay_silent, which she calls to keep quiet. The owner reads her text as it is.
    const uncalledSendAnomaly =
      outcome === 'completed' &&
      input.triggerType !== 'owner' &&
      turn.sentMessageIds.length === 0 &&
      wroteText &&
      !turn.sendBlocked &&
      !turn.calledTools.includes(STAY_SILENT_TOOL);
    const usage = sumUsage(assistants.map((m) => m.usage));
    const durationMs = Math.max(0, this.clock.now() - startedAt);
    const active = runtime.activeStep;

    // The snapshot describes what the model saw: a steer pi never delivered, or one that went
    // back, is answered by the follow-up turn instead.
    const delivered = turn.steers.filter((s) => s.delivered);
    const lastSteer = delivered[delivered.length - 1];
    let snapshotId: string | null = input.turnId;
    try {
      const now = this.clock.now();
      this.snapshots.insert({
        id: snapshotId,
        entityId: entity.id,
        groupId: entity.groupId,
        triggerType: lastSteer?.triggerType ?? input.triggerType,
        outcome,
        providerId: active.provider.id,
        modelId: active.step.modelId,
        systemPromptHash: runtime.systemPromptHash,
        sessionFile: session.sessionFile ?? null,
        fromEntryId: turnEntries[0]?.id ?? null,
        toEntryId: turnEntries[turnEntries.length - 1]?.id ?? null,
        deliveredFromSeq: input.delivered?.fromSeq ?? null,
        deliveredToSeq: input.delivered?.toSeq ?? null,
        turnEntriesJson: JSON.stringify(turnEntries),
        turnNote: lastSteer?.turnNote ?? input.turnNote,
        recalledMemoryIdsJson: JSON.stringify([...turn.recalledMemoryIds]),
        steeredJson: JSON.stringify(
          delivered.map((s) => ({
            steerId: s.steerId,
            toSeq: s.toSeq,
            triggerSeqs: s.triggerSeqs,
            turnNote: s.turnNote,
          })),
        ),
        sentMessageIdsJson: JSON.stringify(turn.sentMessageIds),
        uncalledSendAnomaly,
        inputTokens: usage.inputTokens,
        cachedInputTokens: usage.cachedInputTokens,
        outputTokens: usage.outputTokens,
        estimatedCostUsd: usage.costUsd,
        durationMs,
        error,
        createdAt: now,
      });
      this.opts.handle.db
        .insert(usageLedger)
        .values({
          id: newId('usg'),
          entityId: entity.id,
          groupId: entity.groupId,
          role: 'main',
          providerId: active.provider.id,
          modelId: active.step.modelId,
          inputTokens: usage.inputTokens,
          cachedInputTokens: usage.cachedInputTokens,
          outputTokens: usage.outputTokens,
          estimatedCostUsd: usage.costUsd,
          durationMs,
          createdAt: now,
        })
        .run();
    } catch (err) {
      snapshotId = null;
      this.opts.logger.error({ err, entityId: entity.id }, 'failed to store the turn snapshot');
    }

    return {
      outcome,
      snapshotId,
      error,
      steers: turn.steers.map((s) => ({ steerId: s.steerId, delivered: s.delivered })),
      idleCompactAfterMs: this.idleCompactAfterMs(runtime),
    };
  }

  /** Resolves this turn's steps, activates the first candidate and installs the turn state. */
  private beginTurn(
    runtime: EntityRuntime,
    entity: EntityRow,
    input: RunEntityTurnInput,
  ): { turn: TurnState; first: UsableStep } {
    const chain = this.mainChain(runtime);
    const steps = this.usableSteps(runtime, chain.steps);
    const first = this.startingStep(steps);
    if (!first) throw new Error('No usable main model step');

    const account = this.opts.handle.db
      .select()
      .from(accounts)
      .where(eq(accounts.id, entity.accountId))
      .get();
    if (!account) throw new Error(`Account ${entity.accountId} not found`);
    // A turn that wakeups alone or the owner started has no trigger.
    const newest = input.triggers[input.triggers.length - 1] ?? null;
    if (!newest && input.wakeups.length === 0 && input.triggerType !== 'owner') {
      throw new Error('A turn needs at least one trigger or wakeup');
    }

    // Sends are checked only where judgment works; the rewrite cap is read from the persona's
    // judgment config when the turn starts.
    const port = this.opts.preSend?.isConfigured(entity) ? this.opts.preSend : null;
    const maxRevisions = port ? this.loadJudgmentConfig(entity.personaId).preSendMaxRevisions : 0;
    const preSend: PreSendContext | null = port
      ? {
          check: port.check,
          freshCheckEnabled: runtime.chatType === 'group',
          injectionCheck: runtime.capabilities.preSendInjectionCheck,
          getCheckedToSeq: () => turn.preSendCheckedToSeq,
          setCheckedToSeq: (seq) => {
            turn.preSendCheckedToSeq = seq;
          },
          revisionsLeft: () => turn.revisionsLeft,
          consumeRevision: () => {
            if (turn.revisionsLeft <= 0) throw new Error('No rewrite is left in this turn');
            turn.revisionsLeft -= 1;
            if (turn.revisionsLeft === 0) turn.skipFreshCheckOnce = true;
          },
          takeSkipFreshCheck: () => {
            const skip = turn.skipFreshCheckOnce;
            turn.skipFreshCheckOnce = false;
            return skip;
          },
        }
      : null;
    const { approveSend } = input;
    const sendCtx: SendMessageToolContext = {
      entityId: entity.id,
      turnId: input.turnId,
      view: viewOf(entity),
      personaId: entity.personaId,
      chatType: runtime.chatType,
      platformTargetId: runtime.platformTargetId,
      allowMarkdown: account.markdownEnabled,
      splitMessages: runtime.capabilities.splitMessages,
      allowReplyQuote: runtime.sendOffer.replyQuote,
      allowMention: runtime.sendOffer.mentions,
      isAtOnlyGroup: entity.isAtOnlyGroup,
      trigger: newest,
      triggers: input.triggers,
      triggerType: input.triggerType,
      wakeups: input.wakeups,
      triggeredByNonOperator: input.triggeredByNonOperator,
      timeZone: this.opts.settings.get().timeZone,
      getSeenToSeq: () => turn.seenToSeq,
      raiseSeenToSeq: (seq) => {
        turn.seenToSeq = Math.max(turn.seenToSeq, seq);
      },
      preSend,
      approve: approveSend
        ? async (draft, signal) => {
            const resume = this.turnClock.pause(runtime, turn);
            try {
              return await approveSend(draft, signal);
            } finally {
              resume();
            }
          }
        : null,
      onBlock: () => {
        turn.sendBlocked = true;
      },
      announceNew: () => this.announceNew(runtime, turn),
      onSentMessageRecord: (id) => {
        turn.sentMessageIds.push(id);
        turn.typing?.sent();
        dropQueued(runtime, turn);
      },
      onUnclearSend: () => {
        turn.unclearSend = true;
      },
    };
    const turn: TurnState = {
      input,
      steps,
      rotation: chain.rotation,
      tried: new Set(),
      sendCtx,
      sentMessageIds: [],
      unclearSend: false,
      refusedBy: new Set(),
      sentPictures: false,
      refusedPictures: new Set(),
      calledTools: [],
      seenToSeq: input.viewMaxSeq,
      lastStatus: undefined,
      errorEntry: null,
      timedOut: null,
      abortRequested: false,
      requestTimer: null,
      timer: null,
      timerDeadline: null,
      pausedRemainingMs: null,
      pauses: 0,
      openSpans: 0,
      spanSince: null,
      toolBudgetUsedMs: 0,
      turnTimeoutMs: this.opts.settings.get().gateway.turnTimeoutSec * 1000,
      turnNote: input.turnNote,
      folded: null,
      toolImages: new Map(),
      imageCache: new Map(),
      started: false,
      loopEnded: false,
      steers: [],
      steersInFlight: [],
      preSendCheckedToSeq: input.viewMaxSeq,
      maxRevisions,
      revisionsLeft: maxRevisions,
      skipFreshCheckOnce: false,
      sendBlocked: false,
      unsentText: '',
      unsentRetriesLeft: MAX_UNSENT_RETRIES,
      recalledMemoryIds: new Set(input.recalledMemoryIds),
      typing: this.typingOf(runtime, entity, newest),
    };
    // Nothing queued for an earlier turn may reach this one.
    runtime.session.clearQueue();
    runtime.turn = turn;
    return { turn, first };
  }

  private typingOf(
    runtime: EntityRuntime,
    entity: EntityRow,
    newest: TriggerRef | null,
  ): TypingIndicator | null {
    const adapter = this.opts.getAdapter(entity.accountId);
    if (runtime.chatType !== 'dm' || !newest || !adapter?.showTyping) return null;
    const platformMsgId = this.messages.getById(newest.messageId)?.platformMsgId;
    if (!platformMsgId) return null;
    const show = adapter.showTyping.bind(adapter);
    return new TypingIndicator({
      show: (seconds) => show({ platformUserId: runtime.platformTargetId, platformMsgId, seconds }),
      clock: this.clock,
      onFailure: (detail) =>
        this.opts.logger.warn({ entityId: entity.id, ...detail }, 'typing indicator not shown'),
    });
  }

  /**
   * The untried step to go on with. One that is cooling down is better than no reply: a cooldown
   * covers the whole service, and the failed step may just have put its other models under one.
   */
  private nextCandidate(turn: TurnState): UsableStep | null {
    const untried = turn.steps.filter(
      (s) => !turn.tried.has(s) && !turn.refusedBy.has(s.provider.id),
    );
    return (
      untried.find((s) => !this.opts.keyPool.isInCooldown(s.provider.id)) ?? untried[0] ?? null
    );
  }

  /**
   * setModel only when the model differs, then always the thinking level: pi would otherwise
   * carry the previous step's level over to the new model. A turn's pre_reply choice replaces
   * every step's own level for that turn, and the turn's lookup floor raises whatever level that
   * gives (pi clamps the result to the model); the next turn sets its own.
   */
  private async activateStep(runtime: EntityRuntime, turn: TurnState | null, step: UsableStep) {
    const model = runtime.modelRuntime.getModel(step.provider.id, step.step.modelId);
    if (!model) throw new Error(`Model ${stepLabel(step)} is not registered in pi`);
    const current = runtime.session.model;
    if (current?.provider !== model.provider || current?.id !== model.id) {
      await runtime.session.setModel(model);
    }
    runtime.session.setThinkingLevel(
      maxLevel(
        turn?.input.thinkingLevel ?? step.step.thinkingLevel ?? PI_DEFAULT_THINKING_LEVEL,
        turn?.input.thinkingFloor ?? null,
      ),
    );
    runtime.activeStep = step;
    turn?.tried.add(step);
  }

  private entriesAfter(sessionManager: SessionManager, leafBefore: string | null): SessionEntry[] {
    const branch = sessionManager.getBranch();
    if (leafBefore === null) return branch;
    const index = branch.findIndex((e) => e.id === leafBefore);
    if (index < 0) throw new Error(`Entry ${leafBefore} is no longer on the session branch`);
    return branch.slice(index + 1);
  }

  private editOutEntriesAfter(sessionManager: SessionManager, leafBefore: string | null): void {
    const entries = this.entriesAfter(sessionManager, leafBefore);
    const alreadyEdited = new Set(
      entries.flatMap((e) => (e.type === 'context_edit' ? [e.targetId] : [])),
    );
    for (const entry of entries) {
      if (alreadyEdited.has(entry.id)) continue;
      // The roles pi accepts for a context edit; a system entry keeps the prompt for later runs.
      const editable =
        entry.type === 'custom_message' ||
        (entry.type === 'message' &&
          (entry.message.role === 'user' ||
            entry.message.role === 'assistant' ||
            entry.message.role === 'toolResult'));
      if (editable) sessionManager.appendContextEdit(entry.id, null);
    }
  }

  /**
   * The step a turn starts on: the first one not cooling down. When every step is cooling down,
   * the one whose cooldown ends first gets one early attempt.
   */
  private startingStep(steps: readonly UsableStep[]): UsableStep | undefined {
    const notCooling = steps.find((s) => !this.opts.keyPool.isInCooldown(s.provider.id));
    if (notCooling) return notCooling;
    return [...steps].sort(
      (a, b) =>
        (this.opts.keyPool.getCooldownUntil(a.provider.id) ?? 0) -
        (this.opts.keyPool.getCooldownUntil(b.provider.id) ?? 0),
    )[0];
  }

  /** The main steps in the order a turn that starts now tries them. */
  private mainChain(runtime: EntityRuntime): RoleChain {
    return roleChain(this.opts.handle, this.clock, runtime.mainList);
  }

  private usableSteps(
    runtime: Pick<EntityRuntime, 'alerted'>,
    steps: readonly ModelFallbackStep[],
  ): UsableStep[] {
    return filterUsableSteps({
      handle: this.opts.handle,
      alerts: this.alerts,
      role: 'main',
      resolved: this.opts.keyPool.resolveSteps(steps),
      now: this.clock.now(),
      alerted: runtime.alerted,
      // Only chat models can run a pi session.
      accepts: (row) => (row.category === 'llm' ? null : 'not_llm'),
    });
  }

  private matches(runtime: EntityRuntime, scope: RuntimeScope): boolean {
    switch (scope.kind) {
      case 'all':
        return true;
      case 'entity':
        return runtime.entityId === scope.entityId;
      case 'persona':
        return runtime.deps.personaId === scope.personaId;
      case 'modelGroup':
        return runtime.deps.modelGroupId === scope.modelGroupId;
      case 'provider':
        return runtime.deps.providerIds.has(scope.providerId);
      case 'stickerPack':
        return runtime.deps.stickerPackIds.has(scope.packId);
    }
  }

  private disposeRuntime(runtime: EntityRuntime): void {
    if (runtime.turn) stopTimer(runtime.turn);
    if (this.runtimes.get(runtime.entityId) === runtime) this.runtimes.delete(runtime.entityId);
    try {
      runtime.session.dispose();
    } catch (err) {
      this.opts.logger.error({ err, entityId: runtime.entityId }, 'session dispose failed');
    }
  }

  private scopeOf(entity: EntityRow): ConversationScope {
    return {
      entityId: entity.id,
      groupId: entity.groupId,
      accountId: entity.accountId,
      personaId: entity.personaId,
    };
  }

  private recordAlert(
    code: AlertCode,
    severity: AlertSeverity,
    entityId: string,
    title: string,
    detail: Record<string, unknown>,
  ): void {
    this.alerts.record({
      code,
      severity,
      source: `entity:${entityId}`,
      title,
      detail: { entityId, ...detail },
      now: this.clock.now(),
    });
  }

  private googleSearch(entityId: string): GoogleSearch {
    return new GoogleSearch({
      clock: this.clock,
      pausedUntil: this.googleSearchPaused,
      sendTool: SEND_MESSAGE_TOOL,
      onRefused: ({ providerId, modelId }, reason) => {
        this.opts.logger.warn({ entityId, providerId, modelId, reason }, 'Google Search refused');
        const key = `${providerId}/${modelId}`;
        if (this.googleSearchAlerted.has(key)) return;
        this.googleSearchAlerted.add(key);
        this.alerts.record({
          code: 'GOOGLE_SEARCH_REFUSED',
          severity: 'warn',
          source: `provider:${providerId}`,
          title: `${modelId} 用不了 Google 自带的搜索，回复时先不搜索`,
          detail: { providerId, modelId, reason },
          now: this.clock.now(),
        });
      },
    });
  }

  private async getRuntime(entity: EntityRow): Promise<EntityRuntime> {
    const existing = this.runtimes.get(entity.id);
    if (existing) {
      if (existing.missesBash) void this.lookForSandbox(existing);
      const changed =
        existing.deps.personaId !== entity.personaId ||
        existing.deps.modelGroupId !== entity.modelGroupId;
      if (!existing.stale && !changed) return existing;
      this.disposeRuntime(existing);
    }
    const generation = this.generation;
    const runtime = await this.createRuntime(entity);
    if (this.generation !== generation) runtime.stale = true;
    this.runtimes.set(entity.id, runtime);
    return runtime;
  }

  /**
   * The sandbox may have been starting, or broken, when the runtime was built; once it isolates,
   * the next call builds the runtime again, with bash. No turn waits for the answer, since a
   * sandbox that hangs would hold up every one of them.
   */
  private async lookForSandbox(runtime: EntityRuntime): Promise<void> {
    if (isolates(await this.opts.sandbox.health.get())) runtime.stale = true;
  }

  private async createRuntime(entity: EntityRow): Promise<EntityRuntime> {
    // Before anything else, whether memory is on or not. A runtime is built only before a turn's
    // prompt starts, so every row an earlier persona sent is at or below the view's newest row,
    // where the switch is recorded.
    try {
      this.opts.memoryHook.sessionStarting(this.scopeOf(entity));
    } catch (err) {
      this.positionFailed(entity.id, 'persona_change', err);
    }
    const db = this.opts.handle.db;
    const persona = db.select().from(personas).where(eq(personas.id, entity.personaId)).get();
    if (!persona) throw new Error(`Persona ${entity.personaId} not found`);
    const capabilities = parsePersonaCapabilities(persona.capabilitiesJson);
    const group = db
      .select()
      .from(modelGroups)
      .where(eq(modelGroups.id, entity.modelGroupId))
      .get();
    if (!group) throw new Error(`Model group ${entity.modelGroupId} not found`);
    const roles = modelGroupRolesSchema.parse(JSON.parse(group.rolesJson));
    const mapping = db
      .select()
      .from(groupMappings)
      .where(
        and(
          eq(groupMappings.groupId, entity.groupId),
          eq(groupMappings.accountId, entity.accountId),
        ),
      )
      .get();
    if (!mapping) {
      throw new Error(
        `No group mapping for account ${entity.accountId} and group ${entity.groupId}`,
      );
    }
    const chatType = chatTypeSchema.parse(entity.chatType);
    const platformTargetId =
      chatType === 'dm' ? mapping.platformGroupId.replace(/^dm:/, '') : mapping.platformGroupId;

    const alerted = new Set<string>();
    const mainList = readRoleSteps(this.opts.handle, group.id, 'main');
    const mainChain = roleChain(this.opts.handle, this.clock, mainList);
    const usableMain = this.usableSteps({ alerted }, mainChain.steps);
    const firstMain = usableMain[0];
    if (!firstMain) throw new Error('No usable main model step');

    const modelRuntime = await ModelRuntime.create({
      refreshOnCreate: false,
      allowModelNetwork: false,
      modelsPath: null,
    });
    const webSearch =
      capabilities.webSearchEnabled && this.opts.external.search.isAvailable(entity.modelGroupId);
    // Without a search service in the group, a Gemini model searches by itself.
    const googleSearch =
      capabilities.webSearchEnabled && !webSearch && (roles.web_search ?? []).length === 0
        ? this.googleSearch(entity.id)
        : null;
    // The summary request runs outside the session, on a runtime of its own.
    const registeredProviders = usableMain.map((s) => s.provider);
    const policies = registerProviders({
      modelRuntime,
      handle: this.opts.handle,
      providers: registeredProviders,
      extras: this.opts.extraProviderRegistrations ?? [],
      googleSearch,
    });
    const firstModel = modelRuntime.getModel(firstMain.provider.id, firstMain.step.modelId);
    if (!firstModel) throw new Error(`Model ${stepLabel(firstMain)} is not registered in pi`);
    const firstPolicy = policies.get(stepLabel(firstMain));
    if (!firstPolicy) throw new Error(`No compaction policy for ${stepLabel(firstMain)}`);

    const cwd = `/workspaces/${entity.id}`;
    const view = viewOf(entity);
    const holder: { runtime: EntityRuntime | null } = { runtime: null };
    const currentTurn = () => holder.runtime?.turn ?? null;
    const inspectTurn = (): InspectTurnPort => {
      const runtime = holder.runtime;
      const turn = runtime?.turn;
      if (!runtime || !turn) throw new Error('inspect_media called outside a turn');
      return this.pictures.inspectPort(runtime, turn);
    };
    const toolTime: ToolTime = {
      begin: (turnSignal) => this.turnClock.beginToolSpan(holder.runtime, turnSignal),
    };

    const account = db
      .select({ markdownEnabled: accounts.markdownEnabled })
      .from(accounts)
      .where(eq(accounts.id, entity.accountId))
      .get();
    if (!account) throw new Error(`Account ${entity.accountId} not found`);
    const { stickers: stickerList, packIds } = this.tools.loadStickers(entity.personaId);
    const cardSources: CardSources = {
      videos: capabilities.bilibiliEnabled && this.opts.external.bilibili.available(),
      pages: capabilities.fetchUrlEnabled,
    };
    const mainSeesImages = usableMain.some((s) => visionModeOf(s) !== 'disabled');
    const opens = await this.tools.openedMediaOffer(entity, capabilities, {
      chatType,
      platformTargetId,
      mainSeesImages,
    });
    const sendOffer: SendMessageOffer = {
      stickers: stickerList.length > 0,
      openedMedia: opens.fromWeb || opens.forwards || opens.groupInfo.avatars,
      files: capabilities.workspace !== 'off',
      cards:
        capabilities.allowLinkCard && (cardSources.videos || cardSources.pages)
          ? cardSources
          : null,
      replyQuote: capabilities.allowReplyQuote,
      // QQ makes a real @ only of a Markdown tag, and a DM has nobody to call in.
      mentions: capabilities.allowMention && chatType === 'group' && account.markdownEnabled,
    };

    // Before the prompt, whose memory section says whether recall_memory is there.
    const tools = await this.tools.buildTools({
      entity,
      capabilities,
      chatType,
      platformTargetId,
      sendOffer,
      groupInfoOffer: opens.groupInfo,
      opensFromWeb: opens.fromWeb,
      opensForwards: opens.forwards,
      mainSeesImages,
      webSearch,
      personaName: persona.name,
      view,
      cwd,
      currentTurn,
      inspectTurn,
      toolTime,
    });
    const activeTools = new Set(tools.map((t) => t.name));

    const { timeZone } = this.opts.settings.get();
    const systemPromptText = buildChatSystemPrompt({
      personaName: persona.name,
      aliases: parsePersonaAliases(persona.aliasesJson),
      ownerNames: ownerNamesOf(this.opts.handle, entity),
      systemPrompt: persona.systemPrompt,
      background: persona.background,
      chatType,
      stickers: stickerList,
      timeZone,
      memory: capabilities.memoryEnabled
        ? { recallTool: activeTools.has(RECALL_MEMORY_TOOL) }
        : null,
      styleHabits: {
        repeats: capabilities.habitRepeats > 0,
        long: capabilities.habitLongChars > 0,
      },
    });
    const systemPromptHash = this.snapshots.ensureSystemPrompt(systemPromptText, this.clock.now());

    const entitySessionDir = path.join(this.opts.sessionsDir, entity.id);
    if (!this.opts.inMemorySessions) fs.mkdirSync(entitySessionDir, { recursive: true });
    let sessionManager: SessionManager;
    let reopened = false;
    if (this.opts.inMemorySessions) {
      sessionManager = SessionManager.inMemory(cwd);
    } else if (entity.activePiSessionPath && fs.existsSync(entity.activePiSessionPath)) {
      sessionManager = SessionManager.open(entity.activePiSessionPath, entitySessionDir, cwd);
      reopened = true;
    } else {
      // Without a path the context was cleared (a reset, another account), so no turn may bring
      // the chat back into it.
      if (!entity.activePiSessionPath) this.restarted.delete(entity.id);
      else {
        // pi writes the file with the first assistant reply, so a session that never got one
        // has a path but no file.
        this.opts.logger.warn(
          { entityId: entity.id, file: entity.activePiSessionPath },
          'session file not found; starting a new session',
        );
      }
      sessionManager = SessionManager.create(cwd, entitySessionDir);
    }

    const settingsManager = SettingsManager.inMemory({
      compaction: {
        enabled: true,
        reserveTokens: firstPolicy.reserveTokens,
        keepRecentTokens: firstPolicy.keepRecentTokens,
        modelOverrides: Object.fromEntries(policies),
      },
      // pi's own retry would ask the same model again for minutes before the next step gets its
      // turn. The provider's part of it only says how often and after which wait at most
      // repeatQuickFailures sends a request again; whatever takes longer goes to the next step.
      retry: { enabled: false, provider: { maxRetries: 2, maxRetryDelayMs: 5_000 } },
      // Registered prices would otherwise start paid cache-warming requests while idle.
      cacheWarming: 'off',
      // Steers queued before one model call all reach it.
      steeringMode: 'all',
    });
    const compactionSettings = settingsManager.getCompactionSettings.bind(settingsManager);
    // Read anew for every compaction, so the kept part is measured on the session as it is then.
    settingsManager.getCompactionSettings = (model) => {
      const settings = compactionSettings(model);
      const keepRecentTokens = toPiTokens(settings.keepRecentTokens, sessionManager.getBranch());
      return { ...settings, keepRecentTokens };
    };

    const extension: ExtensionFactory = (pi) => {
      pi.on('before_agent_start', (event) => {
        // pi rebuilds the options from scratch on every run, so these are re-applied each time.
        if (capabilities.hideModelName)
          event.systemPromptOptions.sections.model = MODEL_SECTION_TEXT;
        event.systemPromptOptions.sections.cwd = cwd;
        return undefined;
      });
      pi.on('context', async (event) => {
        const runtime = holder.runtime;
        if (!runtime) return undefined;
        const active = runtime.activeStep;
        const model = runtime.modelRuntime.getModel(active.provider.id, active.step.modelId);
        const transformed = transformContextForProvider(event.messages, {
          activeProvider: active.provider.id,
          activeApi: String(model?.api ?? ''),
          activeModelId: active.step.modelId,
          injectToolTerminationClosure: active.model.toolTerminationClosure,
        });
        const turn = runtime.turn;
        if (!turn) return { messages: transformed };
        // The turn's images go into request copies only, so the session file holds text and a
        // later turn sees the descriptions alone.
        const mode = turnVisionMode(turn, active);
        const blocks = await this.pictures.turnImageBlocks(turn, mode);
        turn.sentPictures =
          mode !== 'disabled' &&
          [...blocks.userBlocks.values(), ...blocks.toolBlocks.values()].some((b) => b.length > 0);
        const messages = injectTurnImages(transformed, { mode, ...blocks });
        const note = this.pictures.missesUndescribedPicture(runtime, turn, mode)
          ? withMediaPendingNote(turn.turnNote)
          : turn.turnNote;
        const told = turn.unsentText === '' ? note : withUnsentNote(note, turn.unsentText);
        // Added last, so the history before the note is the same as in the requests of later
        // turns, which do not carry this note.
        return { messages: appendTurnNote(messages, told, this.clock.now()) };
      });
      pi.on('before_provider_request', (event) => {
        const runtime = holder.runtime;
        if (!runtime) return undefined;
        const turn = runtime.turn;
        if (turn) {
          // A status from an earlier request must not classify this one.
          turn.lastStatus = undefined;
          this.turnClock.armRequestTimer(runtime, turn);
        }
        const active = runtime.activeStep;
        const model = runtime.modelRuntime.getModel(active.provider.id, active.step.modelId);
        const api = String(model?.api ?? '');
        const payload = withTemperature(event.payload, api, active.step.temperature);
        // She answers the owner in plain text.
        if (turn?.input.triggerType === 'owner') return payload;
        if (this.freeToolChoice.has(stepLabel(active))) return payload;
        return requireToolCall(payload, api);
      });
      pi.on('after_provider_response', (event) => {
        const turn = currentTurn();
        // Fires before a successful body is consumed, so the request is still in flight.
        if (turn) turn.lastStatus = event.status;
      });
      pi.on('message_start', (event) => {
        const turn = currentTurn();
        if (!turn) return undefined;
        if (event.message.role === 'user') this.incoming.delete(turn.input.entityId);
        // pi delivers steers in the order they were queued, each as its own user message.
        const head = turn.steers.find((s) => !s.delivered);
        if (head && userMessageText(event.message) === head.text) deliverSteer(turn, head);
        return undefined;
      });
      pi.on('message_end', (event) => {
        const runtime = holder.runtime;
        const turn = currentTurn();
        if (!runtime || !turn || !isAssistant(event.message)) return undefined;
        stopRequestTimer(turn);
        const message = withTextAsCall(turn, event.message, runtime.toolNames);
        return message ? { message } : undefined;
      });
      pi.on('turn_end', (event) => {
        const turn = currentTurn();
        const message = event.message;
        if (!turn || !isAssistant(message)) return undefined;
        if (message.stopReason === 'error') {
          turn.errorEntry = { id: event.messageEntryId, message };
          return undefined;
        }
        turn.unsentText = unsentTextOf(turn, message);
        if (turn.unsentText === '') return undefined;
        const again = turn.unsentRetriesLeft > 0;
        if (again) turn.unsentRetriesLeft -= 1;
        // It leaves her context even when it is the turn's last word, because she writes the way
        // her earlier answers were written. pi goes on by itself when a steer is waiting.
        return {
          entries: [
            ...event.entries,
            { type: 'context_edit' as const, targetId: event.messageEntryId, replacement: null },
          ],
          continue: again,
        };
      });
      pi.on('agent_before_settle', async (event) => {
        const runtime = holder.runtime;
        const turn = currentTurn();
        if (!runtime || !turn || event.outcome !== 'error') return undefined;
        return this.fallbackAfterError(runtime, turn, event);
      });
      pi.on('session_before_compact', async (event) => {
        const runtime = holder.runtime;
        if (!runtime) return { cancel: true };
        return this.compact(runtime, event);
      });
      // pi calls this only once the compaction entry is saved, so a cancelled, aborted or failed
      // compaction changes nothing here.
      pi.on('session_compact', (event) => {
        const runtime = holder.runtime;
        if (runtime) this.compacted(runtime, event);
      });
      pi.on('tool_call', (event) => {
        const turn = currentTurn();
        turn?.calledTools.push(event.toolName);
        // She goes on working after a message only when she uses another tool.
        if (event.toolName !== SEND_MESSAGE_TOOL && event.toolName !== STAY_SILENT_TOOL) {
          turn?.typing?.show();
        }
        return undefined;
      });
    };

    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir: entitySessionDir,
      settingsManager,
      noExtensions: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      noSkills: true,
      skillsOverride: () => ({
        skills: listedSkills(this.tools.skillsOf(entity)),
        diagnostics: [],
      }),
      systemPromptOverride: () => systemPromptText,
      appendSystemPromptOverride: () => [],
      extensionFactories: [extension],
    });
    await resourceLoader.reload();

    let restarted = false;
    if (reopened) {
      const messages = sessionManager.buildSessionProjection().messages;
      const stored = getCurrentSystemMessage(messages)?.sections;
      const current = runtimePromptSections({
        systemPromptText,
        skills: resourceLoader.getSkills().skills,
        cwd,
        hideModelName: capabilities.hideModelName,
      });
      if (stored && storedPromptDiffers(stored, current)) {
        this.opts.logger.info(
          { entityId: entity.id, file: entity.activePiSessionPath },
          'system prompt changed; starting a new session',
        );
        // The new session's first turn delivers the newest rows again; everything below them
        // has left her context.
        this.reportPosition(this.scopeOf(entity), 'prompt_change', () =>
          seqBelowNewest(
            this.messages,
            view,
            this.opts.settings.get().gateway.initialContextMessages,
          ),
        );
        sessionManager = SessionManager.create(cwd, entitySessionDir);
        restarted = true;
        this.restarted.set(entity.id, false);
      }
    }

    const { session } = await createAgentSession({
      cwd,
      agentDir: entitySessionDir,
      modelRuntime,
      model: firstModel,
      // Always explicit: a reopened session file would otherwise restore its last level.
      thinkingLevel: firstMain.step.thinkingLevel ?? PI_DEFAULT_THINKING_LEVEL,
      noTools: 'builtin',
      customTools: tools,
      resourceLoader,
      sessionManager,
      settingsManager,
    });
    await session.bindExtensions({
      onError: (error) => {
        this.opts.logger.error({ entityId: entity.id, error }, 'pi extension handler failed');
        this.recordAlert(
          'PI_EXTENSION_ERROR',
          'error',
          entity.id,
          `pi 扩展处理 ${error.event} 时出错`,
          {
            event: error.event,
            error: error.error,
          },
        );
      },
    });

    if (!this.opts.inMemorySessions && session.sessionFile) {
      this.entitiesRepo.setActiveSessionPath(entity.id, session.sessionFile, this.clock.now());
    }
    // A reopened session keeps her context; a new or restarted one starts it empty.
    if (!reopened || restarted) {
      const now = this.clock.now();
      this.entitiesRepo.setContextStarted(entity.id, now, now);
    }

    const extraIds = new Set((this.opts.extraProviderRegistrations ?? []).map((e) => e.providerId));
    const providerIds = new Set(registeredProviders.map((p) => p.id));
    for (const id of extraIds) providerIds.add(id);
    // An edit to one of these providers can change which tools the runtime has: web_search (a
    // main step's service can search too), bilibili_subtitles (and its description) and
    // inspect_media.
    for (const role of ['main', 'web_search', 'transcribe', 'media_describe'] as const) {
      for (const step of roles[role] ?? []) providerIds.add(step.providerId);
    }

    const runtime: EntityRuntime = {
      entityId: entity.id,
      scope: this.scopeOf(entity),
      session,
      sessionManager,
      modelRuntime,
      systemPromptHash,
      deps: {
        personaId: entity.personaId,
        modelGroupId: entity.modelGroupId,
        providerIds,
        stickerPackIds: packIds,
      },
      stale: false,
      missesBash: capabilities.workspace === 'commands' && !activeTools.has('bash'),
      turn: null,
      idle: null,
      activeStep: firstMain,
      policies,
      capabilities,
      sendOffer,
      chatType,
      platformTargetId,
      toolNames: activeTools,
      googleSearch,
      mainList,
      alerted,
    };
    holder.runtime = runtime;
    await this.activateStep(runtime, null, firstMain);
    return runtime;
  }

  private loadJudgmentConfig(personaId: string) {
    const row = this.opts.handle.db
      .select({ json: personas.judgmentConfigJson })
      .from(personas)
      .where(eq(personas.id, personaId))
      .get();
    if (!row) throw new Error(`Persona ${personaId} not found`);
    return parsePersonaJudgmentConfig(row.json);
  }

  /** agent_before_settle with an error outcome: classify, then continue on the next step. */
  private async fallbackAfterError(
    runtime: EntityRuntime,
    turn: TurnState,
    event: AgentBeforeSettleEvent,
  ) {
    const errorEntry = turn.errorEntry;
    turn.errorEntry = null;
    if (!errorEntry) return undefined;

    const active = runtime.activeStep;
    const classified = classifyProviderError(
      new Error(errorEntry.message.errorMessage ?? 'provider error'),
      {
        status: turn.lastStatus,
        assistant: errorEntry.message,
        contextWindow: active.model.contextWindow,
      },
    );
    // Without the error the context ends on the batch or a tool result, which pi can continue.
    const askAgain = () => {
      this.turnClock.startTimer(runtime, turn);
      return {
        entries: [
          ...event.entries,
          { type: 'context_edit' as const, targetId: errorEntry.id, replacement: null },
        ],
        continue: true,
      };
    };
    // The model works, only not with that parameter, so the turn stays on it.
    if (refusesRequiredToolCall(classified) && !this.freeToolChoice.has(stepLabel(active))) {
      this.freeToolChoice.add(stepLabel(active));
      this.opts.logger.info(
        { entityId: runtime.entityId, step: stepLabel(active) },
        'the model takes no required tool call; asking without it from now on',
      );
      return askAgain();
    }
    // Whether a model sees pictures is often a guess. Without them she still has their
    // descriptions, and inspect_media asks the model for pictures.
    if (turn.sentPictures && classified.category === 'invalid_request') {
      turn.refusedPictures.add(active);
      const { modelId } = active.step;
      this.alerts.record({
        code: 'MODEL_REFUSED_PICTURE',
        severity: 'info',
        source: `provider:${active.provider.id}/${modelId}`,
        title: `模型 ${modelId} 拒绝了原图，已自动改用文字描述`,
        detail: {
          entityId: runtime.entityId,
          error: classified.message,
          advice: '模型不能看图时，在「服务与密钥」里把它的「默认看图方式」改成「仅文字描述」',
        },
        now: this.clock.now(),
        countInto: 'any',
      });
      return askAgain();
    }
    // Recorded even after a send: the row's health does not depend on what the turn already did.
    this.opts.keyPool.recordFailure(
      { providerId: active.provider.id, modelId: active.step.modelId },
      classified,
    );
    turn.rotation?.failed(active.step);
    this.opts.logger.warn(
      { entityId: runtime.entityId, step: stepLabel(active), category: classified.category },
      'main model step failed',
    );

    // Re-running after a send would speak twice.
    if (turn.sentMessageIds.length > 0) return undefined;
    if (classified.category === 'auth' || classified.category === 'billing') {
      turn.refusedBy.add(active.provider.id);
    }
    const next = this.nextCandidate(turn);
    if (!next) return undefined;

    await this.activateStep(runtime, turn, next);
    return askAgain();
  }

  private async compact(runtime: EntityRuntime, event: SessionBeforeCompactEvent) {
    // An idle compaction's abort may land before pi's controller existed, so the summary listens
    // to both.
    const signal = runtime.idle
      ? AbortSignal.any([event.signal, runtime.idle.abort.signal])
      : event.signal;
    try {
      signal.throwIfAborted();
      const { preparation } = event;
      const { summary } = await this.opts.compactionHandler.compact(
        {
          messagesToSummarize: preparation.messagesToSummarize,
          turnPrefixMessages: preparation.turnPrefixMessages,
          previousSummary: preparation.previousSummary,
          signal,
        },
        this.summaryModelCall(runtime),
      );
      return {
        compaction: {
          summary,
          firstKeptEntryId: preparation.firstKeptEntryId,
          tokensBefore: preparation.tokensBefore,
        },
      };
    } catch (err) {
      // A throwing handler would make pi write its own coding-oriented summary.
      if (signal.aborted) {
        // The turn timed out or was aborted, or the idle compaction gave way to a turn; each
        // reports that itself.
        this.opts.logger.info({ entityId: runtime.entityId }, 'compaction aborted; cancelled');
        return { cancel: true };
      }
      this.opts.logger.error({ err, entityId: runtime.entityId }, 'compaction failed; cancelled');
      this.recordAlert('COMPACTION_FAILED', 'warn', runtime.entityId, '上下文压缩失败，已取消', {
        reason: event.reason,
        error: String(err),
      });
      return { cancel: true };
    }
  }

  /**
   * A compaction was saved: the rows of the turns before its cut have left her context, which now
   * reaches back to the oldest turn the cut keeps. The running turn has no snapshot yet, so with
   * nothing older kept her context starts now.
   */
  private compacted(runtime: EntityRuntime, event: SessionCompactEvent): void {
    const now = this.clock.now();
    if (runtime.turn) {
      dropCutMemories(
        runtime.turn,
        runtime.sessionManager.getBranch(),
        event.compactionEntry.firstKeptEntryId,
      );
    }
    let contextStartedAt = now;
    this.reportPosition(runtime.scope, 'compaction', () => {
      const branch = runtime.sessionManager.getBranch();
      const branchIds = branch.map((e) => e.id);
      const turns = loadTurnStarts(this.opts.handle, runtime.entityId, branchIds);
      const cut = {
        branchIds,
        firstKeptEntryId: event.compactionEntry.firstKeptEntryId,
        turnStarts: turnStartsOnBranch(branch, turns),
      };
      contextStartedAt = oldestKeptTurnEnd(cut) ?? now;
      return leftToSeqForCut(cut);
    });
    this.entitiesRepo.setContextStarted(runtime.entityId, contextStartedAt, now);
  }

  /** The chat summary request, on the compaction_summary steps or else the main ones. */
  private summaryModelCall(runtime: EntityRuntime): SummaryModelCall {
    return async ({ systemPrompt, userText, signal }) => {
      const { text } = await this.opts.oneShot.call({
        role: 'compaction_summary',
        fallbackRole: 'main',
        modelGroupId: runtime.deps.modelGroupId,
        entityId: runtime.entityId,
        groupId: runtime.scope.groupId,
        systemPrompt,
        userText,
        // A summary of a long session takes as long as a memory merge.
        timeoutMs: this.opts.settings.get().memory.compactRequestTimeoutSec * 1000,
        // A model that spends its output on thinking answers nothing, or stops in the middle; the
        // next step may not.
        accept: (answer, stopReason) => {
          if (answer.trim() === '') throw new Error('empty summary');
          if (stopReason === 'length') throw new Error('summary cut off at the output limit');
        },
        signal,
      });
      return text;
    };
  }
}
