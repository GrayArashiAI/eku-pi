import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type {
  AgentSession,
  ModelRuntime,
  SessionEntry,
  SessionManager,
} from '@earendil-works/pi-coding-agent';
import type {
  CompactionPolicy,
  PersonaCapabilities,
  TriggerType,
  VisionMode,
} from '@eku-pi/shared';
import type { RunEntityTurnInput, TriggerRef } from '../gateway/types.js';
import type { ModelImage } from '../media/media-files.js';
import type { VisibleMediaRef } from '../media/turn-media.js';
import type { RoleRotation, RoleStepList } from '../providers/role-chain.js';
import type { UsableStep } from '../providers/usable-steps.js';
import type { SendMessageOffer, SendMessageToolContext } from '../tools/send-message.js';
import type { TimerHandle } from '../util/clock.js';
import type { GoogleSearch } from './google-search.js';
import type { ConversationScope } from './hooks.js';
import { assistantText } from './one-shot.js';
import { effectiveVisionMode } from './provider-registration.js';
import { userMessageText } from './turn-images.js';
import type { TypingIndicator } from './typing-indicator.js';

/** Limit of one main model request. */
export const MAIN_REQUEST_TIMEOUT_MS = 180_000;

/** How often a turn asks her again after an answer she did not send. */
export const MAX_UNSENT_RETRIES = 2;

/** A message the gateway steered into the turn, in the order pi delivers them. */
export interface TurnSteer {
  steerId: string;
  text: string;
  toSeq: number;
  /** The triggers this steer added to the turn. */
  triggerSeqs: number[];
  /** The turn's note, newest trigger, triggers and reply mode once the model has seen it. */
  turnNote: string;
  trigger: TriggerRef;
  triggers: readonly TriggerRef[];
  triggerType: TriggerType;
  /** Pictures whose images go with this steer's message. */
  visibleMedia: readonly VisibleMediaRef[];
  /** pi put it into the session (or the timeout retry folded it into its prompt). */
  delivered: boolean;
  /** A turned-back send says these messages came, so speaking does not drop them. */
  announced: boolean;
  /** Speaking took it out of pi's queue. */
  dropped: boolean;
}

export interface ToolImage {
  image: ModelImage;
  /**
   * The call found the picture shown with the turn's user messages: its result goes without the
   * image to a step that gets those images, and with it to any other.
   */
  shown: boolean;
}

export interface TurnState {
  input: RunEntityTurnInput;
  steps: UsableStep[];
  /** null when the main role falls back to its first step instead of rotating. */
  rotation: RoleRotation | null;
  tried: Set<UsableStep>;
  sendCtx: SendMessageToolContext;
  sentMessageIds: string[];
  /** A send got no answer from QQ, so the group may have a message no row was written for. */
  unclearSend: boolean;
  /** Services that turned the account down this turn, so their other models would refuse too. */
  refusedBy: Set<string>;
  calledTools: string[];
  seenToSeq: number;
  /** HTTP status of the current provider request; reset when a request starts. */
  lastStatus: number | undefined;
  errorEntry: { id: string; message: AssistantMessage } | null;
  /**
   * Which timer ended the attempt: 'request' when one model request ran for its whole limit,
   * which blames the step; 'turn' when the attempt as a whole ran out, which blames no one.
   */
  timedOut: 'request' | 'turn' | null;
  abortRequested: boolean;
  /**
   * The model request timer: armed at before_provider_request, cancelled at the assistant
   * message_end, so it runs only while a request is in flight.
   */
  requestTimer: TimerHandle | null;
  /** The main-turn timer; null while it is paused or stopped. */
  timer: TimerHandle | null;
  /** When the armed timer fires; null while it is paused or stopped. */
  timerDeadline: number | null;
  /** Time the timer had left when an external tool paused it; null unless paused. */
  pausedRemainingMs: number | null;
  /** External tool calls running now; the timer is paused while any is. */
  openSpans: number;
  /** When the current stretch of open external tool calls began; null with none open. */
  spanSince: number | null;
  /** External-tool time of the stretches that have ended. */
  toolBudgetUsedMs: number;
  /** The main-turn timer's length: gateway.turnTimeoutSec when the attempt started. */
  turnTimeoutMs: number;
  /** Goes into every request of the turn; each delivered steer replaces it. */
  turnNote: string;
  /**
   * The prompt of the retry after a timeout, which folds the batch and these steers into one
   * message; its images are theirs, in order. null until a retry.
   */
  folded: { text: string; steers: readonly TurnSteer[] } | null;
  /** Images inspect_media attached, by tool call: they go with that call's result. */
  toolImages: Map<string, ToolImage[]>;
  /**
   * What the turn's models see of each visible picture, read once per turn, so every request of
   * the turn carries the same images; null when it cannot be read. The turn holds bytes, not
   * pins, so nothing is released when it ends.
   */
  imageCache: Map<string, ModelImage | null>;
  /** The prompt has gone into a pi run, so the batch may have reached a model. */
  started: boolean;
  /** The prompt loop has returned: no steer is taken any more. */
  loopEnded: boolean;
  steers: TurnSteer[];
  /** session.steer calls still running pi's input handlers before they queue. */
  steersInFlight: Promise<unknown>[];
  /** Max inbound seq a pre-send check of this turn covered; starts at the batch's toSeq. */
  preSendCheckedToSeq: number;
  /** The persona's preSendMaxRevisions when the turn started; 0 when sends are not checked. */
  maxRevisions: number;
  /** Rewrites the pre-send check may still ask for; starts at maxRevisions. */
  revisionsLeft: number;
  /** Set by the last allowed rewrite: the next send skips the fresh-message questions. */
  skipFreshCheckOnce: boolean;
  /** The pre-send check blocked a send, so she was told not to say it. */
  sendBlocked: boolean;
  /**
   * What the last answer said without a tool call, so nobody in the chat saw it; '' when it called
   * one. The next request says so.
   */
  unsentText: string;
  /** How often the turn may still ask her again after such an answer. */
  unsentRetriesLeft: number;
  /** Memory ids in her context from this turn: the batch's, recall_memory's and remember's. */
  recalledMemoryIds: Set<string>;
  /** null in a group, and in a turn that answers no message. */
  typing: TypingIndicator | null;
}

export interface EntityRuntime {
  entityId: string;
  scope: ConversationScope;
  session: AgentSession;
  sessionManager: SessionManager;
  modelRuntime: ModelRuntime;
  systemPromptHash: string;
  deps: {
    personaId: string;
    modelGroupId: string;
    providerIds: Set<string>;
    stickerPackIds: Set<string>;
  };
  stale: boolean;
  /** The persona may use bash, but the sandbox could not isolate it when the runtime was built. */
  missesBash: boolean;
  turn: TurnState | null;
  /**
   * Set while an idle compaction runs. Its controller exists before pi's own, so an abort that
   * lands while pi is still starting the compaction stops the summary request too.
   */
  idle: { abort: AbortController } | null;
  activeStep: UsableStep;
  /** Effective compaction policy of every registered model, keyed "providerId/modelId". */
  policies: ReadonlyMap<string, CompactionPolicy>;
  capabilities: PersonaCapabilities;
  /** What the runtime's send_message offers; a turn allows the same. */
  sendOffer: SendMessageOffer;
  chatType: 'group' | 'dm';
  platformTargetId: string;
  /** Names of the tools the session registered. */
  toolNames: ReadonlySet<string>;
  /** Google Search inside Gemini's requests; null when it is off or web_search is there. */
  googleSearch: GoogleSearch | null;
  mainList: RoleStepList;
  /** MODEL_STEP_UNUSABLE alerts already recorded by this runtime. */
  alerted: Set<string>;
}

export function isAssistant(message: AgentMessage): message is AssistantMessage {
  return message.role === 'assistant';
}

/**
 * The text of an answer that called no tool, which nobody in the chat sees; '' when nothing is
 * wrong with it. The owner reads her text as it is, and after a blocked send she was told not to
 * speak.
 */
export function unsentTextOf(turn: TurnState, message: AssistantMessage): string {
  if (turn.input.triggerType === 'owner' || turn.sendBlocked) return '';
  if (message.stopReason !== 'stop' || message.content.some((c) => c.type === 'toolCall'))
    return '';
  return assistantText(message);
}

export function visionModeOf(step: UsableStep): VisionMode {
  return effectiveVisionMode(step.model, step.step);
}

/** Ends both timers for good: an external tool that ends later does not restart the turn timer. */
export function stopTimer(turn: TurnState): void {
  turn.timer?.cancel();
  turn.timer = null;
  turn.timerDeadline = null;
  turn.pausedRemainingMs = null;
  stopRequestTimer(turn);
}

export function stopRequestTimer(turn: TurnState): void {
  turn.requestTimer?.cancel();
  turn.requestTimer = null;
}

export function timeoutMessage(turn: TurnState): string {
  return turn.timedOut === 'request'
    ? `main model request timed out after ${MAIN_REQUEST_TIMEOUT_MS} ms`
    : `main turn timed out after ${turn.turnTimeoutMs} ms`;
}

export function hasSpokenInGroup(runtime: EntityRuntime, turn: TurnState): boolean {
  return runtime.chatType === 'group' && turn.sentMessageIds.length > 0;
}

/** The follow-up turn answers what she had not seen when she spoke in a group. */
export function dropQueued(runtime: EntityRuntime, turn: TurnState): void {
  const queued = turn.steers.filter((s) => !s.delivered);
  if (!hasSpokenInGroup(runtime, turn) || queued.some((s) => s.announced)) return;
  runtime.session.clearQueue();
  for (const s of queued) s.dropped = true;
}

/** A cut behind the running turn's batch took the memories in it out of her context. */
export function dropCutMemories(
  turn: TurnState,
  branch: readonly SessionEntry[],
  firstKeptEntryId: string,
): void {
  const batchText = turn.folded?.text ?? turn.input.userMessage;
  // pi may compact before it appends the batch, which is then not on the branch.
  const batch = branch.findLastIndex(
    (e) => e.type === 'message' && userMessageText(e.message) === batchText,
  );
  const cut = branch.findIndex((e) => e.id === firstKeptEntryId);
  if (batch >= 0 && batch < cut) turn.recalledMemoryIds.clear();
}

/**
 * The model has seen the steer, so the turn's note, reply targets and reply mode become its
 * own. A send written before this keeps the turn's earlier ones.
 */
export function deliverSteer(turn: TurnState, steer: TurnSteer): void {
  steer.delivered = true;
  turn.seenToSeq = Math.max(turn.seenToSeq, steer.toSeq);
  turn.turnNote = steer.turnNote;
  turn.sendCtx.trigger = steer.trigger;
  turn.sendCtx.triggers = steer.triggers;
  turn.sendCtx.triggerType = steer.triggerType;
}
