import type { ThinkingLevel, TriggerReason, TriggerType, WakeupCreator } from '@eku-pi/shared';
import type { ReplyTools } from '../judgment/engine.js';
import type { VisibleMediaRef } from '../media/turn-media.js';
import type { ApproveSend } from './send-approvals.js';

export type TurnOutcome = 'completed' | 'error' | 'aborted' | 'timeout' | 'not_started';

export interface TriggerRef {
  messageId: string;
  seq: number;
  userId: string | null;
  reason: TriggerReason;
  createdAt: number;
  byOperator: boolean;
  /** Judgment point of the message; null when no on_message request covered it. */
  pointId: string | null;
}

/** A fired wakeup a turn delivers. */
export interface WakeupRef {
  id: string;
  /** Shown as w{no}. */
  no: number;
  fireAt: number;
  prompt: string;
  createdBy: WakeupCreator;
  /** A member who is not an operator spoke in a turn that created or changed it. */
  originNonOperator: boolean;
}

/** What the runtime offers the coming turn; pre_reply asks only the questions it can act on. */
export interface PreparedSession extends ReplyTools {
  restarted: boolean;
  /**
   * The main step the turn would start on (the first usable one not cooling down) sees the
   * turn's pictures (auto_current_turn).
   */
  autoVision: boolean;
}

export interface RunEntityTurnInput {
  entityId: string;
  /** Allocated by the gateway; becomes the turn snapshot's id and outbound rows' turn_id. */
  turnId: string;
  /** The turn's user message as it is stored in the session. */
  userMessage: string;
  /**
   * Added to every request of this turn and never stored in the session: a note left in the
   * session would show every later turn the old notes.
   */
  turnNote: string;
  delivered: { fromSeq: number; toSeq: number } | null;
  /** The view's max seq when the turn started (the batch's toSeq). */
  viewMaxSeq: number;
  /**
   * Ascending seq; the newest drives the passive reply token. Empty for a turn that wakeups alone
   * or the owner started.
   */
  triggers: readonly TriggerRef[];
  /**
   * modeOf(top reason of the triggers), 'wakeup' for a turn of wakeups alone, 'owner' for one the
   * owner started outside the chat; written to the outbound rows' reply_mode.
   */
  triggerType: TriggerType;
  /**
   * True when any trigger in the batch came from a non-operator, or a delivered wakeup was
   * created or changed in a turn where one spoke.
   */
  triggeredByNonOperator: boolean;
  /** Fired wakeups this turn delivers, by fire_at. */
  wakeups: readonly WakeupRef[];
  /**
   * pre_reply's choice; replaces every main step's own level for this turn only (pi clamps it to
   * the model). null: each step runs at its configured level.
   */
  thinkingLevel: ThinkingLevel | null;
  /** Lowest thinking level for this turn (the lookup floor), applied on top of thinkingLevel; null = none. */
  thinkingFloor: ThinkingLevel | null;
  /**
   * Pictures whose images go with the user message in the turn's requests while the active step
   * sees images; never stored in the session.
   */
  visibleMedia: readonly VisibleMediaRef[];
  /**
   * Ids of the memories in userMessage; the snapshot records them with the ones the memory tools
   * add, so later turns do not recall them again while they are still in her context.
   */
  recalledMemoryIds: readonly string[];
  /**
   * Steers the messages after the delivery cursor into this turn, for a send they turned back.
   * false when they stay for a later turn. Absent: such a send shows them in its result.
   */
  deliverNew?: () => Promise<boolean>;
  /** Every message goes to the chat only after this agreed. Absent: they go at once. */
  approveSend?: ApproveSend;
}

export interface RunEntityTurnResult {
  outcome: TurnOutcome;
  snapshotId: string | null;
  error: string | null;
  /** Every steer the runner queued into this turn, in order; undelivered ones are always a tail. */
  steers: ReadonlyArray<{ steerId: string; delivered: boolean }>;
  /**
   * After this many ms without a new turn, the session is worth compacting while idle: its
   * context is at least the active model's idle-compaction ratio of the compaction threshold, and
   * the delay is that model's cache TTL, after which the next request misses the cache anyway.
   * null: no idle compaction (below the ratio, ratio 0, token count unknown, or not started).
   */
  idleCompactAfterMs: number | null;
}

export type IdleCompactionResult = 'compacted' | 'skipped' | 'failed' | 'aborted';

/** Messages that arrived during a turn and are queued into it (pi's steer). */
export interface SteerInput {
  steerId: string;
  /** <chat>, and <reply_target> for new triggers, stored in the session once pi delivers it. */
  userMessage: string;
  /** Replaces the turn's note from the next request on. */
  turnNote: string;
  /** The turn's seen seq rises to this once the steer is delivered. */
  toSeq: number;
  /** The turn's triggers after this steer, ascending seq. */
  triggers: readonly TriggerRef[];
  triggerType: TriggerType;
  triggeredByNonOperator: boolean;
  /** Pictures whose images go with this message, as RunEntityTurnInput.visibleMedia. */
  visibleMedia: readonly VisibleMediaRef[];
  /** A send was turned back for these messages: it says they came, so the turn has to show them. */
  announced: boolean;
}

export type SteerDisposition = 'queued' | 'not_taken';

/** Implemented by EntitySessionManager. runTurn never throws for provider or tool failures. */
export interface TurnRunner {
  /**
   * Loads the entity's runtime before the gateway builds a batch; a new runtime first makes the
   * entity's persona the reader of the view through the memory hook. A stored session whose
   * system prompt differs from the current one is replaced by a new session, so the model never
   * sees two prompts. The new session's first turn delivers the newest `initialContextMessages`
   * rows again, so the rows below them are reported to the memory hook as left before the
   * replacement. `restarted` stays true until a turn starts in the new session; the gateway then
   * builds the batch like the entity's first turn. Never throws: a runtime that cannot be built
   * reports no tools and no thinking, and runTurn reports the failure.
   */
  prepareSession(entityId: string): Promise<PreparedSession>;
  runTurn(input: RunEntityTurnInput): Promise<RunEntityTurnResult>;
  /**
   * Queues the message into the running turn; 'not_taken' when no turn is streaming (not yet
   * started, or ended), or when she has already spoken in a group chat's turn. Speaking there also
   * drops the steers pi has not delivered yet. Neither holds for an announced steer. A 'queued'
   * steer that pi has not delivered when the turn ends is reported in RunEntityTurnResult.steers
   * as undelivered and never reaches a later turn.
   */
  steer(entityId: string, input: SteerInput): Promise<SteerDisposition>;
  /** Aborts the running turn, or the running idle compaction, and waits for it to end. */
  abortTurn(entityId: string): Promise<void>;
  /**
   * Compacts the idle session when its context is still at least the idle-compaction ratio.
   * Throws when a turn is running; the caller never overlaps the two. 'skipped': no current
   * runtime, below the ratio, or nothing to compact; 'aborted': abortTurn stopped it; 'failed':
   * the summary request failed, so nothing was saved. A saved compaction reports its memory
   * position like any other.
   */
  compactIdle(entityId: string): Promise<IdleCompactionResult>;
  /**
   * Reports every row of the entity's view (its newest seq) to the memory hook as left, disposes
   * the runtime, clears entities.active_pi_session_path and sets entities.context_started_at.
   * Reads no session file. Does not touch the cursor.
   */
  resetEntitySession(entityId: string): Promise<void>;
}
