import {
  type ChimeDetail,
  formatAbsoluteTimestamp,
  JUDGMENT_REASON_TEXTS,
  type JudgmentReason,
  type PreReplyDecision,
  type ThresholdRecord,
  type TranscriptJudgments,
} from '@eku-pi/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import type { EntityViewKey } from '../db/messages.js';
import { judgmentLogs, judgmentPoints, messages } from '../db/schema.js';
import type { JudgmentPointRow } from './log-repository.js';
import { effectiveThreshold } from './pacing.js';

/** How the chat texts open a message: its id, then its time. */
const SHOWN_RE = /<msg id="m(\d+)" time="([^"]+)"/g;

type JudgedPoint = Pick<
  JudgmentPointRow,
  'signal' | 'route' | 'decision' | 'chimeEnd' | 'turnId' | 'questionIdsJson'
>;

/**
 * Why she answered the message or left it; null while that is open, or when no turn took a message
 * she was to answer. `thresholds` are those of the point's log, by question id.
 */
export function reasonOf(
  point: JudgedPoint,
  thresholds: Readonly<Record<string, ThresholdRecord>>,
): JudgmentReason | null {
  // Written by insertOnMessage.
  const ids = JSON.parse(point.questionIdsJson) as string[];
  const recordOf = (prefix: string) => thresholds[ids.find((id) => id.startsWith(prefix)) ?? ''];
  const wake = recordOf('to.self.');
  switch (point.decision) {
    case 'called':
      if (point.turnId === null) return null;
      if (point.signal === 'at' || point.signal === 'reply') return point.signal;
      if (wake) return 'wake';
      // Without the question: a failed request, or a group that delivers only what mentions her.
      return point.signal === 'alias' ? 'alias' : 'at';
    case 'follow':
      return point.turnId === null ? null : 'follow';
    case 'chime':
      switch (point.chimeEnd) {
        case 'spoke':
        case 'upgraded':
          return 'chime';
        case 'abandoned':
          return 'chime_abandoned';
        case 'superseded':
          return 'chime_superseded';
        case 'interrupted':
          return 'chime_interrupted';
        case 'cancelled':
          return 'chime_cancelled';
        default:
          return null;
      }
    case 'follow_held':
    case 'chime_held':
    case 'covered':
      return point.decision;
  }
  if (point.route === 'fallback') return 'failed';
  const follow = recordOf('follow.');
  const chime = recordOf('chime.');
  if (follow?.blockedBy === 'others') return 'others';
  const missed = [
    { reason: 'not_wake' as const, record: wake },
    { reason: 'not_follow' as const, record: follow },
    { reason: 'not_chime' as const, record: chime },
  ].flatMap(({ reason, record }) => (record ? [{ reason, record }] : []));
  if (missed.some(({ record }) => record.score >= withoutSpeaker(record))) return 'multiplier';
  const nearest = missed.reduce<(typeof missed)[number] | undefined>(
    (best, m) => (!best || shortOf(m.record) < shortOf(best.record) ? m : best),
    undefined,
  );
  return nearest?.reason ?? null;
}

function shortOf({ effective, score }: ThresholdRecord): number {
  return effective - score;
}

function withoutSpeaker({ base, share, cap }: ThresholdRecord): number {
  return effectiveThreshold({ base, share, speaker: 0, cap }).effective;
}

/**
 * Why she answers the messages or leaves them, in words, with the turn that answers each one; also
 * for those she has not answered yet. Messages without a judgment are missing.
 */
export function reasonTextsOf(
  { db }: DatabaseHandle,
  messageIds: readonly string[],
): Map<string, { text: string | null; turnId: string | null }> {
  const rows = db
    .select({ point: judgmentPoints, thresholdsJson: judgmentLogs.thresholdsJson })
    .from(judgmentPoints)
    .leftJoin(judgmentLogs, eq(judgmentLogs.id, judgmentPoints.logId))
    .where(inArray(judgmentPoints.messageId, [...messageIds]))
    .all();
  return new Map(
    rows.map(({ point, thresholdsJson }) => {
      // Written by the judgment engine.
      const thresholds = JSON.parse(thresholdsJson ?? '{}') as Record<string, ThresholdRecord>;
      const reason = reasonOf(point, thresholds);
      const text = reason === null ? openText(point) : JUDGMENT_REASON_TEXTS[reason];
      // The turn that found a message answered already is about others, or never began.
      const turnId = point.decision === 'covered' ? null : point.turnId;
      return [point.messageId, { text, turnId }];
    }),
  );
}

/** What reasonOf leaves open. */
function openText({ decision, chimeEnd }: JudgedPoint): string | null {
  if (decision === 'called' || decision === 'follow') return '该回，但没有开始回复。';
  if (decision === 'chime' && chimeEnd === null) return '角色想插话，正在等时机。';
  return null;
}

/** The requests that found messages answered already, by the ids of those messages. */
function coveringLogs(
  { db }: DatabaseHandle,
  points: readonly JudgmentPointRow[],
): Map<string, string> {
  const turnIds = points.flatMap((p) => (p.decision === 'covered' && p.turnId ? [p.turnId] : []));
  if (turnIds.length === 0) return new Map();
  return new Map(
    db
      .select({ id: judgmentLogs.id, decisionJson: judgmentLogs.decisionJson })
      .from(judgmentLogs)
      .where(and(eq(judgmentLogs.stage, 'pre_reply'), inArray(judgmentLogs.turnId, turnIds)))
      .all()
      .flatMap(({ id, decisionJson }) => {
        if (decisionJson === null) throw new Error(`pre_reply log ${id} has no decision`);
        // Written by the judgment engine with every pre_reply log.
        const decision = JSON.parse(decisionJson) as PreReplyDecision;
        return decision.coveredIds.map((messageId) => [messageId, id] as const);
      }),
  );
}

/** The last request that asked whether she still wants to say it. */
function lastStillLog({ chimeDetailJson }: JudgmentPointRow): string | undefined {
  // Written by the gateway.
  const detail = JSON.parse(chimeDetailJson ?? 'null') as ChimeDetail | null;
  return detail?.stills.at(-1)?.logId;
}

/**
 * The reasons of the messages that the chat texts show. Merging chats numbers their messages anew
 * while old texts keep the old ids, so a message has to have the shown time as well.
 */
export function judgmentsIn(
  handle: DatabaseHandle,
  view: EntityViewKey,
  texts: readonly string[],
  timeZone: string,
): TranscriptJudgments {
  const shown = new Map<number, string>();
  for (const text of texts) {
    for (const [, seq, time] of text.matchAll(SHOWN_RE)) {
      if (seq && time) shown.set(Number(seq), time);
    }
  }
  if (shown.size === 0) return {};
  const rows = handle.db
    .select({
      id: messages.id,
      seq: messages.seq,
      createdAt: messages.createdAt,
      point: judgmentPoints,
      thresholdsJson: judgmentLogs.thresholdsJson,
    })
    .from(messages)
    .innerJoin(judgmentPoints, eq(judgmentPoints.messageId, messages.id))
    .leftJoin(judgmentLogs, eq(judgmentLogs.id, judgmentPoints.logId))
    .where(
      and(
        eq(messages.groupId, view.groupId),
        eq(messages.accountId, view.accountId),
        inArray(messages.seq, [...shown.keys()]),
      ),
    )
    .orderBy(messages.seq)
    .all();
  const covering = coveringLogs(
    handle,
    rows.map((r) => r.point),
  );
  const out: TranscriptJudgments = {};
  for (const { id, seq, createdAt, point, thresholdsJson } of rows) {
    if (formatAbsoluteTimestamp(new Date(createdAt), timeZone) !== shown.get(seq)) continue;
    // Written by the judgment engine.
    const thresholds = JSON.parse(thresholdsJson ?? '{}') as Record<string, ThresholdRecord>;
    const reason = reasonOf(point, thresholds);
    if (!reason) continue;
    const decidedBy =
      reason === 'covered'
        ? covering.get(id)
        : reason === 'chime_abandoned'
          ? lastStillLog(point)
          : undefined;
    out[`m${seq}`] = { messageId: id, reason, logId: decidedBy ?? point.logId };
  }
  return out;
}
