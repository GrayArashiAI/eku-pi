import {
  ANSWER_SETTINGS,
  type AnswerRecord,
  type AnswerSetting,
  type JudgedMessage,
  type PersonaJudgmentConfig,
  type ThresholdChangesResponse,
  type ThresholdEstimatesResponse,
  type ThresholdMessageResponse,
  type ThresholdRecord,
  type ThresholdSetting,
} from '@eku-pi/shared';
import { and, eq, gt, inArray } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import type { MessageRow } from '../db/messages.js';
import { messages } from '../db/schema.js';
import type { MessageViewBuilder } from '../messages/message-view.js';
import { messagePreview, ownMessagePreview } from '../messages/preview.js';
import { effectiveThreshold } from './pacing.js';

/** Settings are counted in steps of 0.01. */
const STEPS = 100;
const DAY_MS = 86_400_000;
/** How far back the scores are counted. */
const WINDOW_DAYS = 7;
const MAX_LISTED = 50;

/** The settings that say nothing of whether she answers, by the start of their questions' ids. */
const OTHER_SETTINGS: ReadonlyArray<
  readonly [prefix: string, setting: Exclude<ThresholdSetting, AnswerSetting>]
> = [
  ['covered.', 'coveredThreshold'],
  ['lookup', 'lookupThreshold'],
  ['recall.', 'recallThreshold'],
];

/** The character, with the settings that are saved. */
export interface EstimatedPersona {
  id: string;
  name: string;
  config: PersonaJudgmentConfig;
}

type Checked = Pick<ThresholdRecord, 'score' | 'share' | 'speaker' | 'cap'>;

/** The highest step at which the score passes; every score passes at 0. */
function highestPassing({ score, share, speaker, cap }: Checked): number {
  const passes = (step: number) =>
    score >= effectiveThreshold({ base: step / STEPS, share, speaker, cap }).effective;
  // The effective threshold never falls as the base rises, so the passing steps are a prefix.
  let low = 0;
  let high = STEPS;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (passes(middle)) low = middle;
    else high = middle - 1;
  }
  return low;
}

function stepOf(threshold: number): number {
  return Math.round(threshold * STEPS);
}

/** A judged message that did not address her, with the highest step at which each setting passes. */
interface Scored {
  messageId: string;
  entityId: string;
  judgedAt: number;
  turnId: string | null;
  /** -1 where no step does. */
  highest: Record<AnswerSetting, number>;
}

interface ScoredRow extends Omit<Scored, 'highest'> {
  questionIdsJson: string;
  logId: string;
  answersJson: string;
  thresholdsJson: string;
  share: number | null;
}

interface Log {
  id: string;
  answers: Record<string, AnswerRecord>;
  thresholds: Record<string, ThresholdRecord>;
}

/**
 * The offsets stay as they were when the message was judged, so what follows from these scores
 * leaves out that a character who speaks more is held back more.
 */
function scoredOf(row: ScoredRow, log: Log, config: PersonaJudgmentConfig): Scored | null {
  // Written by insertOnMessage.
  const ids = JSON.parse(row.questionIdsJson) as string[];
  const scoreOf = (prefix: string): number | null => {
    const answer = log.answers[ids.find((id) => id.startsWith(prefix)) ?? ''];
    if (answer?.type === 'noul') return answer.probability;
    return answer?.type === 'score' ? answer.notLowest : null;
  };
  // Only a message that did not address her has a checked wake question.
  const wake = log.thresholds[ids.find((id) => id.startsWith('to.self.')) ?? ''];
  if (!wake) return null;
  const { speaker, cap } = wake;
  const reach = (score: number | null, share: number) =>
    score === null ? -1 : highestPassing({ score, share, speaker, cap });
  const toOthers = ids.some((id) => {
    const answer = id.startsWith('to.u') ? log.answers[id] : undefined;
    return answer?.type === 'noul' && answer.probability >= config.addresseeOthersThreshold;
  });
  const share = row.share ?? 0;
  return {
    messageId: row.messageId,
    entityId: row.entityId,
    judgedAt: row.judgedAt,
    turnId: row.turnId,
    highest: {
      wakeThreshold: reach(wake.score, 0),
      followThreshold:
        toOthers && wake.score < config.addresseeMarkThreshold
          ? -1
          : reach(scoreOf('follow.'), share),
      chimeThreshold: reach(scoreOf('chime.'), share),
    },
  };
}

/** The highest step of `setting` at which she answers, the other settings as they are saved. */
function answeredUpTo(m: Scored, setting: AnswerSetting, saved: PersonaJudgmentConfig): number {
  const otherwise = ANSWER_SETTINGS.some((s) => s !== setting && m.highest[s] >= stepOf(saved[s]));
  return otherwise ? STEPS : m.highest[setting];
}

/** How many values are at or above each step. */
function countsFrom(highest: Iterable<number>): number[] {
  const counts = Array<number>(STEPS + 1).fill(0);
  for (const step of highest) if (step >= 0) counts[step] = (counts[step] ?? 0) + 1;
  for (let step = STEPS - 1; step >= 0; step -= 1) {
    counts[step] = (counts[step] ?? 0) + (counts[step + 1] ?? 0);
  }
  return counts;
}

/** null for less than one day, which says little of how often something happens. */
function daysSince(first: number | null, now: number): number | null {
  const days = first === null ? 0 : (now - first) / DAY_MS;
  return days < 1 ? null : days;
}

/** What other values of a character's thresholds would have done with the scores of late. */
export class ThresholdEstimates {
  constructor(
    private readonly handle: DatabaseHandle,
    private readonly views: MessageViewBuilder,
  ) {}

  estimates(persona: EstimatedPersona, now: number): ThresholdEstimatesResponse {
    const since = now - WINDOW_DAYS * DAY_MS;
    const { first } = this.handle.sqlite
      .prepare(
        `SELECT min(l.created_at) AS first FROM entities e
         JOIN judgment_logs l ON l.entity_id = e.id AND l.created_at >= ?
         WHERE e.persona_id = ?`,
      )
      .get(since, persona.id) as { first: number | null };
    const days = daysSince(first, now);

    const scored = this.scored(persona, since);
    // Private chats may be older than the first group, and none of their messages are judged.
    const answerDays = daysSince(
      scored.reduce<number | null>((min, m) => Math.min(min ?? m.judgedAt, m.judgedAt), null),
      now,
    );
    const answers = (setting: AnswerSetting): number[] => {
      const savedStep = stepOf(persona.config[setting]);
      const answered = countsFrom(scored.map((m) => answeredUpTo(m, setting, persona.config)));
      const because = scored.filter(
        (m) => ANSWER_SETTINGS.find((s) => m.highest[s] >= stepOf(persona.config[s])) === setting,
      ).length;
      return answered.map((n) => because + n - (answered[savedStep] ?? 0));
    };
    const others = this.otherScores(persona.id, since);
    return {
      days: {
        wakeThreshold: answerDays,
        followThreshold: answerDays,
        chimeThreshold: answerDays,
        coveredThreshold: days,
        lookupThreshold: days,
        recallThreshold: days,
      },
      counts: {
        wakeThreshold: answers('wakeThreshold'),
        followThreshold: answers('followThreshold'),
        chimeThreshold: answers('chimeThreshold'),
        coveredThreshold: countsFrom(others.coveredThreshold),
        lookupThreshold: countsFrom(others.lookupThreshold),
        recallThreshold: countsFrom(others.recallThreshold),
      },
    };
  }

  /** The messages that `setting` at `to` would make her answer, or leave. */
  changes(
    persona: EstimatedPersona,
    setting: AnswerSetting,
    to: number,
    now: number,
  ): ThresholdChangesResponse {
    const from = stepOf(persona.config[setting]);
    const target = stepOf(to);
    const changed = this.scored(persona, now - WINDOW_DAYS * DAY_MS)
      .filter((m) => {
        const upTo = answeredUpTo(m, setting, persona.config);
        return upTo >= from !== upTo >= target;
      })
      .sort((a, b) => b.judgedAt - a.judgedAt);
    return {
      total: changed.length,
      messages: this.shown(persona, changed.slice(0, MAX_LISTED), target > from),
    };
  }

  /** undefined for a message without the scores: it addressed her, or was never judged. */
  message(
    persona: EstimatedPersona,
    setting: AnswerSetting,
    messageId: string,
  ): ThresholdMessageResponse | undefined {
    const [scored] = this.scored(persona, 0, messageId);
    if (!scored) return undefined;
    const [message] = this.shown(persona, [scored], true);
    return message && { message, highest: answeredUpTo(scored, setting, persona.config) };
  }

  /**
   * Without what addressed her after all once a second push of the message showed it, and without
   * what she was to answer and then did not: that says nothing of a threshold.
   */
  private scored(persona: EstimatedPersona, since: number, messageId?: string): Scored[] {
    const rows = this.handle.sqlite
      .prepare(
        `SELECT p.message_id AS messageId, p.entity_id AS entityId, p.created_at AS judgedAt,
           p.turn_id AS turnId, p.question_ids_json AS questionIdsJson, l.id AS logId,
           l.answers_json AS answersJson, l.thresholds_json AS thresholdsJson,
           json_extract(l.pace_snapshot_json, '$.shareOffset') AS share
         FROM entities e
         -- In this order, or SQLite reads every judged message there is.
         CROSS JOIN judgment_points p ON p.entity_id = e.id AND p.created_at >= ?
         JOIN judgment_logs l ON l.id = p.log_id
         WHERE e.persona_id = ? AND p.route = 'judged'
           AND (p.signal IS NULL OR p.signal NOT IN ('at', 'reply'))
           ${
             messageId === undefined
               ? `AND p.decision <> 'covered'
                  AND (p.chime_end IS NULL OR p.chime_end IN ('spoke', 'upgraded'))`
               : 'AND p.message_id = ?'
           }
         ORDER BY l.id`,
      )
      .iterate(
        since,
        persona.id,
        ...(messageId === undefined ? [] : [messageId]),
      ) as IterableIterator<ScoredRow>;
    const out: Scored[] = [];
    // The rows of one request follow each other.
    let log: Log = { id: '', answers: {}, thresholds: {} };
    for (const row of rows) {
      if (log.id !== row.logId) {
        // Written by the judgment engine.
        log = {
          id: row.logId,
          answers: JSON.parse(row.answersJson) as Log['answers'],
          thresholds: JSON.parse(row.thresholdsJson) as Log['thresholds'],
        };
      }
      const scored = scoredOf(row, log, persona.config);
      if (scored) out.push(scored);
    }
    return out;
  }

  private otherScores(
    personaId: string,
    since: number,
  ): Record<Exclude<ThresholdSetting, AnswerSetting>, number[]> {
    const out = {
      coveredThreshold: [] as number[],
      lookupThreshold: [] as number[],
      recallThreshold: [] as number[],
    };
    const rows = this.handle.sqlite
      .prepare(
        `SELECT t.key AS questionId, json_extract(t.value, '$.share') AS share,
           json_extract(t.value, '$.speaker') AS speaker, json_extract(t.value, '$.cap') AS cap,
           json_extract(t.value, '$.score') AS score
         FROM entities e
         -- In this order, or SQLite reads every log there is.
         CROSS JOIN judgment_logs l
           ON l.entity_id = e.id AND l.created_at >= ? AND l.stage = 'pre_reply',
           json_each(l.thresholds_json) t
         WHERE e.persona_id = ?`,
      )
      .iterate(since, personaId) as IterableIterator<Checked & { questionId: string }>;
    for (const row of rows) {
      const setting = OTHER_SETTINGS.find(([prefix]) => row.questionId.startsWith(prefix))?.[1];
      if (setting) out[setting].push(highestPassing(row));
    }
    return out;
  }

  private shown(
    persona: EstimatedPersona,
    scored: readonly Scored[],
    withReplies: boolean,
  ): JudgedMessage[] {
    if (scored.length === 0) return [];
    const { db } = this.handle;
    const rows = new Map(
      db
        .select()
        .from(messages)
        .where(
          inArray(
            messages.id,
            scored.map((m) => m.messageId),
          ),
        )
        .all()
        .map((row) => [row.id, row]),
    );
    return scored.flatMap((m): JudgedMessage[] => {
      const row = rows.get(m.messageId);
      if (!row || row.accountId === null) return [];
      const [view] = this.views.build(
        {
          view: { groupId: row.groupId, accountId: row.accountId },
          selfDisplayName: persona.name,
        },
        [row],
      );
      if (!view) return [];
      return [
        {
          id: row.id,
          entityId: m.entityId,
          at: row.createdAt,
          author: view.displayName,
          text: messagePreview(view, persona.name),
          reply: withReplies ? this.replyTo(row, m.turnId) : null,
        },
      ];
    });
  }

  /** The first message the turn that took the message sent after it. */
  private replyTo({ groupId, accountId, seq }: MessageRow, turnId: string | null): string | null {
    if (turnId === null || accountId === null) return null;
    const row = this.handle.db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.groupId, groupId),
          eq(messages.accountId, accountId),
          gt(messages.seq, seq),
          eq(messages.turnId, turnId),
          eq(messages.direction, 'out'),
        ),
      )
      .orderBy(messages.seq)
      .limit(1)
      .get();
    return row ? ownMessagePreview(this.views, row) : null;
  }
}
