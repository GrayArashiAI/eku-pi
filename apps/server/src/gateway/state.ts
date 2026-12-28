import type {
  ChimeDetail,
  OwnerMessage,
  PointRoute,
  TriggerKind,
  TriggerReason,
} from '@eku-pi/shared';
import type { EntityRow } from '../db/entities.js';
import type { MessageRow } from '../db/messages.js';
import type { WebSearchWay } from '../judgment/engine.js';
import type { Cadence } from '../judgment/pacing.js';
import type { TurnMemory } from '../memory/note.js';
import type { TimerHandle } from '../util/clock.js';

import type { EntityJudgmentQueue, QueuedMessage } from './judgment-queue.js';
import type { StyleHabits } from './style-habits.js';
import { REASON_PRECEDENCE } from './trigger.js';
import type { RunEntityTurnResult, TriggerRef, WakeupRef } from './types.js';
import type { SpeakerWait } from './waits.js';

export interface PendingTrigger {
  ref: TriggerRef;
  /** Gateway arrival time of the message; the batch's waitMax runs from the earliest one. */
  arrivedAt: number;
  /**
   * A turn with it could not start. The age limit is checked when a message is routed and again
   * when such a turn is retried; waiting for the speakers or for a running turn never expires a
   * trigger.
   */
  retried: boolean;
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

export function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** A chime that passed its threshold and waits for a pause in the group. */
export interface ChimeWait {
  /** Reason 'chime'; it joins the batch when the chime speaks or a trigger upgrades the wait. */
  trigger: PendingTrigger;
  score: number;
  effective: number;
  excess: number;
  /** The pause the chime message itself started, kept in the point's detail. */
  pauseMs: number;
  /** Arrival and sender cadence of the newest judged message: the pause restarts from it. */
  lastArrivedAt: number;
  lastCadenceMs: number;
  /** Judged messages after the chime message. */
  newMessages: number;
  /** The newest still score; only it decides at the end. */
  still: number | null;
  stills: Array<{ logId: string; score: number; at: number }>;
}

/** Triggers the runner queued into the running turn with one steer. */
export interface SteerRecord {
  steerId: string;
  /** The cursor after this steer. */
  toSeq: number;
  triggers: PendingTrigger[];
}

export interface ActiveRun {
  /** Becomes the turn snapshot's id and the outbound rows' turn_id. */
  turnId: string;
  startedAt: number;
  /** Set by stop/quiesce/forget/reset: the run must not start a turn or schedule a follow-up. */
  cancelled: boolean;
  /** Aborted together with `cancelled`; cancels the pre_reply request. */
  abort: AbortController;
  /** When the idle compaction the run cancelled was due; null when none was armed. */
  compactionDueAt: number | null;
  /**
   * How pre_reply wants the facts looked up; steer notes keep it, since each replaces the turn's
   * note.
   */
  lookup: WebSearchWay | null;
  /** What memory added to the turn; steer notes keep its note line for the same reason. */
  memory: TurnMemory | null;
  /** Her habits when the turn started; steer notes keep them for the same reason. */
  habits: StyleHabits | null;
  /** The runtime has inspect_media; steer notes check their own rows with it. */
  inspectAvailable: boolean;
  /** The step the turn starts on sees pictures; steers pick their visible pictures with it. */
  autoVision: boolean;
  /**
   * The note's undescribed-attachment line is on. A steer's note turns it on for the rest of the
   * turn: attachments the turn showed without a description stay that way within it.
   */
  mediaPending: boolean;
  /** The note's sticker line is on; steer notes keep it for the same reason as the lookup line. */
  stickerTarget: boolean;
  /**
   * Content ids whose images go with the turn's user messages: the batch's and the queued
   * steers'. autoVisionMaxImages limits them all together.
   */
  visible: Set<string>;
  /**
   * What the run answers, steers included, by message id; a verdict that arrives during the run
   * attaches its point here.
   */
  batch: Map<string, PendingTrigger>;
  /** The delivered seq as this run knows it: null until the turn's cursor write, then raised by each steer. */
  cursor: number | null;
  /** The turn's triggers as the runner knows them, steered ones included; ascending seq. */
  triggers: TriggerRef[];
  /** The omitted count the turn note states; a steer adds the rows it leaves out. */
  noteOmitted: number;
  steers: SteerRecord[];
  /** Triggers that arrived during the run, waiting for the next flush on `chain`. */
  pendingSteer: PendingTrigger[];
  /**
   * Opens right after the turn's cursor write (or when the turn gives up before it), so no steer
   * writes the cursor before the turn has.
   */
  gate: Deferred;
  /** Steer flushes, one at a time, behind the gate; drained before the turn's final cursor write. */
  chain: Promise<unknown>;
  /**
   * Triggers wait for the follow-up turn instead of being steered: the turn has ended, or it
   * answers the owner.
   */
  closed: boolean;
  /** What the owner wrote, for a turn that answers nothing else; null in every other turn. */
  owner: readonly OwnerMessage[] | null;
  /** Fired wakeups the turn delivers; set when the turn reads them. */
  wakeups: readonly WakeupRef[];
}

export interface EntityGatewayState {
  phase: GatewayPhase;
  timer: TimerHandle | null;
  /** After a turn that could not start, the next attempt waits at least until then. */
  retryAt: number | null;
  /**
   * When the batch first became due while messages that had arrived by then were still being
   * judged; only those messages are waited for, so a busy group cannot starve the batch.
   */
  dueAt: number | null;
  triggers: PendingTrigger[];
  /** By user id: everyone with a pending trigger. */
  speakers: Map<string, SpeakerWait>;
  /** Set in phase 'chime'. */
  chime: ChimeWait | null;
  /** Outlives the idle phase while busy, so a late verdict still finds this state. */
  queue: EntityJudgmentQueue;
  /**
   * Message id -> turn id: triggers a delivered turn answered while their judgment was still
   * pending (an @ fired at waitMax). Their verdict links the point to that turn instead of
   * answering the message again.
   */
  answeredUnjudged: Map<string, string>;
  running: Promise<void> | null;
  run: ActiveRun | null;
  idleWaiters: Array<() => void>;
  /**
   * Fired wakeups wait for this state's next turn. Set when they are announced and for the rows
   * a run left fired; cleared when a run begins, since its turn reads every fired row.
   */
  wakeupPending: boolean;
  /**
   * Turns in a row that left their wakeups undelivered. Wakeups that wait alone are retried at
   * wakeupRetryAt, later each time; a batch with triggers takes them along at its own pace.
   */
  wakeupTries: number;
  wakeupRetryAt: number | null;
}

export interface SenderInfo {
  /** users.is_bot_manual or a platform bot flag on any mapping. */
  isBot: boolean;
  isOperator: boolean;
}

/** What endTurn settles of a run's triggers. */
export interface TurnSettlement {
  /** Triggers to put back after a turn that could not start. */
  retry: PendingTrigger[] | null;
  /** Steered triggers pi never delivered; the follow-up turn answers them. */
  requeue: PendingTrigger[];
  /** The turn could not start and its wakeups went back to fired. */
  retryWakeups: boolean;
}

export interface RunOutcome extends TurnSettlement {
  /**
   * The runner's RunEntityTurnResult.idleCompactAfterMs. A run that started no turn puts back the
   * compaction it cancelled; null without either.
   */
  idleCompactAfterMs: number | null;
}

/** A turn whose cursor write succeeded; endTurn settles what it did not deliver. */
export interface StartedTurn {
  /** null when the runner threw. */
  result: RunEntityTurnResult | null;
  toSeq: number;
  cursorBefore: number | null;
  triggers: PendingTrigger[];
  /** Chime points the start marked spoke; a turn that did not start clears them again. */
  spoke: string[];
}

export const NOTHING_LEFT: TurnSettlement = { retry: null, requeue: [], retryWakeups: false };
export const NO_OUTCOME: RunOutcome = { ...NOTHING_LEFT, idleCompactAfterMs: null };

/** Why the owner's messages reached no model; null when a turn had them. */
export function notStartedReason(started: StartedTurn | null): string | null {
  if (!started) return '这一轮没有开始，请重新发送';
  const { result } = started;
  return result?.outcome === 'not_started' ? (result.error ?? '这一轮没有开始') : null;
}

/**
 * Why a 'called' verdict is answered: the explicit signal, the at-only group (every message there
 * is an @), the failure fallback (only a name prefix can call her then), or to.self.
 */
export function calledReason(
  signal: TriggerKind | null,
  route: PointRoute,
  atOnly: boolean,
): TriggerReason {
  if (signal === 'dm') throw new Error('A DM message is never judged');
  if (signal === 'at' || signal === 'reply') return signal;
  if (atOnly) return 'at';
  return route === 'fallback' ? 'alias' : 'wake';
}

/**
 * In an at-only group every message counts as addressed to her, which a notice that somebody came
 * or left is not.
 */
export function isUnaskedNotice(entity: EntityRow, row: MessageRow): boolean {
  return entity.isAtOnlyGroup && row.memberEvent !== null;
}

export function assumedSpeaker(arrivedAt: number): SpeakerWait {
  return {
    lastArrivedAt: arrivedAt,
    done: 'assumed',
    cadenceMs: null,
    followOnly: false,
    splitter: false,
  };
}

export function pointIdsOf(triggers: readonly PendingTrigger[]): string[] {
  return triggers.flatMap((t) => (t.ref.pointId === null ? [] : [t.ref.pointId]));
}

export function bySeq(a: { row: MessageRow }, b: { row: MessageRow }): number {
  return a.row.seq - b.row.seq;
}

export function byRefSeq(a: PendingTrigger, b: PendingTrigger): number {
  return a.ref.seq - b.ref.seq;
}

/**
 * One message pushed twice keeps the higher reason, the first arrival, the retried flag and any
 * known point.
 */
export function mergeTrigger(known: PendingTrigger, next: PendingTrigger): PendingTrigger {
  const higher =
    REASON_PRECEDENCE[next.ref.reason] > REASON_PRECEDENCE[known.ref.reason] ? next.ref : known.ref;
  return {
    ref: { ...higher, pointId: next.ref.pointId ?? known.ref.pointId },
    arrivedAt: Math.min(known.arrivedAt, next.arrivedAt),
    retried: known.retried || next.retried,
  };
}

/**
 * The batch's waitMax runs from its earliest trigger that is not a chime: a chime that waited
 * for a pause does not shorten the wait for the speaker who upgraded it.
 */
export function firstArrival(triggers: readonly PendingTrigger[]): number {
  const called = triggers.filter((t) => t.ref.reason !== 'chime');
  return Math.min(...(called.length > 0 ? called : triggers).map((t) => t.arrivedAt));
}

/**
 * Judged messages after the chime message count toward chimeWithinMessages and restart the pause
 * from the newest one with its sender's cadence (the previous cadence when there is none).
 */
export function noteChimeMessages(
  chime: ChimeWait,
  batch: readonly QueuedMessage[],
  cadences: ReadonlyMap<string, Cadence> | null,
): void {
  const after = batch.filter((m) => m.row.seq > chime.trigger.ref.seq).sort(bySeq);
  const newest = after.at(-1);
  if (!newest) return;
  chime.newMessages += after.length;
  chime.lastArrivedAt = newest.arrivedAt;
  if (cadences === null) return;
  const userId = newest.row.userId;
  const cadence = userId === null ? undefined : cadences.get(userId);
  if (!cadence) throw new Error(`The on_message outcome has no cadence for ${userId}`);
  chime.lastCadenceMs = cadence.cadenceMs;
}

export function chimeDetailOf(chime: ChimeWait, endedAt: number | null): ChimeDetail {
  return {
    score: chime.score,
    effective: chime.effective,
    excess: chime.excess,
    pauseMs: chime.pauseMs,
    stills: [...chime.stills],
    newMessages: chime.newMessages,
    endedAt,
  };
}

export type GatewayPhase = 'idle' | 'chime' | 'waiting' | 'running';
