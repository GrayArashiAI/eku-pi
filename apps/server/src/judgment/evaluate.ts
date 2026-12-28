import {
  type PersonaJudgmentConfig,
  type PointDecision,
  type PointRoute,
  type ThinkingLevel,
  type ThresholdRecord,
  thinkingLevelSchema,
} from '@eku-pi/shared';
import { SELF_MARK } from '../messages/message-view.js';
import type { DecisionAnswer } from '../providers/decision/types.js';
import { chimeExcess, effectiveThreshold, type ShareResult, speakerOffset } from './pacing.js';
import { isExplicitAddress, type OnMessagePlan, type PlanMessage } from './plan.js';

export interface MessageVerdict {
  messageId: string;
  decision: PointDecision;
  route: PointRoute;
  /** null when the request failed or done has no answer. */
  done: boolean | null;
  chime: { score: number; effective: number; excess: number } | null;
  /** 'self' | user ids, for messages.inferred_to_json. */
  marks: readonly string[];
}

export interface OnMessageEvaluation {
  verdicts: ReadonlyMap<string, MessageVerdict>;
  still: number | null;
  /** By question id. */
  thresholds: Record<string, ThresholdRecord>;
  /** Message id of the one chime that may start. */
  chimeChoice: string | null;
}

type Answers = ReadonlyMap<string, DecisionAnswer>;

/** A threshold no share, speaker or cap moves. */
function plainThreshold(base: number, score: number): ThresholdRecord {
  return {
    base,
    share: 0,
    speaker: 0,
    cap: 1,
    withoutShare: base,
    effective: base,
    score,
    pass: score >= base,
  };
}

// A planned question without an answer reads as not asked (only the replay oracle leaves answers
// out). An answer of the wrong type is a broken client, so it throws.

function noulOf(answers: Answers, id: string | null): number | null {
  if (id === null) return null;
  const a = answers.get(id);
  if (a === undefined) return null;
  if (a.type !== 'noul') throw new Error(`Question ${id} needs a noul answer, got ${a.type}`);
  return a.probability;
}

function notLowestOf(answers: Answers, id: string | null): number | null {
  if (id === null) return null;
  const a = answers.get(id);
  if (a === undefined) return null;
  if (a.type !== 'score') throw new Error(`Question ${id} needs a score answer, got ${a.type}`);
  return a.notLowest;
}

function choiceOf(answers: Answers, id: string | null): string | null {
  if (id === null) return null;
  const a = answers.get(id);
  if (a === undefined) return null;
  if (a.type !== 'choice') throw new Error(`Question ${id} needs a choice answer, got ${a.type}`);
  return a.choice;
}

/**
 * Reads the answers of an on_message request. A failed request falls back to the explicit
 * signals: @, reply, a name prefix, and every message of an at-only group. The share offset moves
 * follow and chime only; the speaker offset moves wake, follow and chime. The others rule (talking
 * to someone else, not to her) blocks follow only: a chime is by nature a remark on other people's
 * conversation. A follow record it applied to fails and carries `blockedBy: 'others'`.
 */
export function evaluateOnMessage(input: {
  plan: OnMessagePlan;
  messages: readonly PlanMessage[];
  /** null: the request failed. */
  answers: Answers | null;
  /** null in at-only groups. */
  share: ShareResult | null;
  cfg: PersonaJudgmentConfig;
}): OnMessageEvaluation {
  const { plan, answers, share, cfg } = input;
  if (!plan.atOnly && share === null) throw new Error('A judged group needs its share');
  const shareOffset = plan.atOnly ? 0 : (share?.offset ?? 0);
  const verdicts = new Map<string, MessageVerdict>();
  const thresholds: Record<string, ThresholdRecord> = {};

  for (const pm of input.messages) {
    const q = plan.perMessage.get(pm.row.id);
    if (!q) throw new Error(`Message ${pm.row.id} is not in the plan`);
    const explicit = isExplicitAddress(pm.signal);
    if (answers === null) {
      const called = explicit || pm.signal === 'alias' || plan.atOnly;
      verdicts.set(pm.row.id, {
        messageId: pm.row.id,
        decision: called ? 'called' : 'silent',
        route: 'fallback',
        done: null,
        chime: null,
        marks: [],
      });
      continue;
    }

    const speaker = speakerOffset(pm.senderMultiplier);
    const marks: string[] = [];
    const pSelf = noulOf(answers, q.wake);
    if (pSelf !== null && pSelf >= cfg.addresseeMarkThreshold) marks.push(SELF_MARK);
    let maxOthers: number | null = null;
    for (const a of q.addressees) {
      const p = noulOf(answers, a.id);
      if (p === null) continue;
      const t = plainThreshold(cfg.addresseeMarkThreshold, p);
      thresholds[a.id] = t;
      if (t.pass) marks.push(a.userId);
      maxOthers = Math.max(maxOthers ?? 0, p);
    }
    const pDone = noulOf(answers, q.done);
    if (pDone !== null) thresholds[q.done] = plainThreshold(cfg.doneThreshold, pDone);

    let decision: PointDecision = 'silent';
    let chime: MessageVerdict['chime'] = null;
    if (plan.atOnly || explicit) {
      decision = 'called';
    } else {
      if (pSelf !== null && q.wake !== null) {
        const t = effectiveThreshold({
          base: cfg.wakeThreshold,
          share: 0,
          speaker,
          cap: cfg.paceCap,
        });
        const pass = pSelf >= t.effective;
        thresholds[q.wake] = { ...t, score: pSelf, pass };
        if (pass) decision = 'called';
      }
      const followScore = noulOf(answers, q.follow);
      const chimeScore = notLowestOf(answers, q.chime);
      if (decision !== 'called' && followScore !== null && q.follow !== null) {
        const blocked =
          maxOthers !== null &&
          maxOthers >= cfg.addresseeOthersThreshold &&
          (pSelf ?? 0) < cfg.addresseeMarkThreshold;
        const t = effectiveThreshold({
          base: cfg.followThreshold,
          share: shareOffset,
          speaker,
          cap: cfg.paceCap,
        });
        const pass = !blocked && followScore >= t.effective;
        decision = pass
          ? 'follow'
          : !blocked && followScore >= t.withoutShare
            ? 'follow_held'
            : 'silent';
        thresholds[q.follow] = {
          ...t,
          score: followScore,
          pass,
          ...(blocked ? { blockedBy: 'others' as const } : {}),
        };
      } else if (decision !== 'called' && chimeScore !== null && q.chime !== null) {
        const t = effectiveThreshold({
          base: cfg.chimeThreshold,
          share: shareOffset,
          speaker,
          cap: cfg.paceCap,
        });
        const pass = chimeScore >= t.effective;
        decision = pass ? 'chime' : chimeScore >= t.withoutShare ? 'chime_held' : 'silent';
        thresholds[q.chime] = { ...t, score: chimeScore, pass };
        chime = {
          score: chimeScore,
          effective: t.effective,
          excess: chimeExcess(chimeScore, t.effective),
        };
      }
    }
    verdicts.set(pm.row.id, {
      messageId: pm.row.id,
      decision,
      route: 'judged',
      done: pDone === null ? null : pDone >= cfg.doneThreshold,
      chime,
      marks,
    });
  }

  let still: number | null = null;
  if (answers !== null) {
    still = notLowestOf(answers, plan.still);
    if (still !== null && plan.still !== null) {
      thresholds[plan.still] = plainThreshold(cfg.chimeStillThreshold, still);
    }
  }

  // Messages are ascending, so >= lets the newest win a tie.
  let chimeChoice: string | null = null;
  let best = -Infinity;
  for (const pm of input.messages) {
    const v = verdicts.get(pm.row.id);
    if (v?.decision !== 'chime' || v.chime === null) continue;
    if (v.chime.excess >= best) {
      best = v.chime.excess;
      chimeChoice = v.messageId;
    }
  }
  return { verdicts, still, thresholds, chimeChoice };
}

/**
 * Reads a pre_reply answer. Recall answers at or above recallThreshold are ranked by probability
 * (ties keep the candidate order) and the first maxItems become recallIds. A message whose
 * covered answer reaches coveredThreshold needs no reply.
 */
export function evaluatePreReply(input: {
  answers: Answers;
  lookupId: string | null;
  thinkId: string | null;
  /** Question id → memory id, in candidate order. */
  recall: { questionIds: ReadonlyMap<string, string>; maxItems: number };
  /** Question id → message id. */
  covered: ReadonlyMap<string, string>;
  cfg: PersonaJudgmentConfig;
}): {
  lookupHint: boolean;
  thinkingLevel: ThinkingLevel | null;
  recallIds: string[];
  coveredIds: string[];
  thresholds: Record<string, ThresholdRecord>;
} {
  const thresholds: Record<string, ThresholdRecord> = {};
  let lookupHint = false;
  const p = noulOf(input.answers, input.lookupId);
  if (p !== null && input.lookupId !== null) {
    const t = plainThreshold(input.cfg.lookupThreshold, p);
    thresholds[input.lookupId] = t;
    lookupHint = t.pass;
  }
  const passed: Array<{ memoryId: string; score: number; order: number }> = [];
  for (const [questionId, memoryId] of input.recall.questionIds) {
    const score = noulOf(input.answers, questionId);
    if (score === null) continue;
    const t = plainThreshold(input.cfg.recallThreshold, score);
    thresholds[questionId] = t;
    if (t.pass) passed.push({ memoryId, score, order: passed.length });
  }
  passed.sort((a, b) => b.score - a.score || a.order - b.order);
  const coveredIds: string[] = [];
  for (const [questionId, messageId] of input.covered) {
    const score = noulOf(input.answers, questionId);
    if (score === null) continue;
    const t = plainThreshold(input.cfg.coveredThreshold, score);
    thresholds[questionId] = t;
    if (t.pass) coveredIds.push(messageId);
  }
  const choice = choiceOf(input.answers, input.thinkId);
  return {
    lookupHint,
    thinkingLevel: choice === null ? null : thinkingLevelSchema.parse(choice),
    recallIds: passed.slice(0, input.recall.maxItems).map((r) => r.memoryId),
    coveredIds,
    thresholds,
  };
}

export interface PreSendIds {
  retracted: string | null;
  answered: string | null;
  revise: string | null;
  injection: string | null;
  /** The injection question about the prompts of wakeups a non-operator had a hand in. */
  injectionWakeup: string | null;
}

export type PreSendAction = 'send' | 'block' | 'revise';
export type PreSendReason = 'retracted' | 'answered' | 'injection' | null;

/**
 * The first passing question decides, in the order injection (either question), retracted,
 * answered, revise; every answered question gets its threshold record either way.
 */
export function evaluatePreSend(input: {
  answers: Answers;
  ids: PreSendIds;
  reviseAvailable: boolean;
  cfg: PersonaJudgmentConfig;
}): { action: PreSendAction; reason: PreSendReason; thresholds: Record<string, ThresholdRecord> } {
  const { answers, ids, cfg } = input;
  if (ids.revise !== null && !input.reviseAvailable) {
    throw new Error('presend.revise was asked although no revision is left');
  }
  const thresholds: Record<string, ThresholdRecord> = {};
  const passed = (id: string | null, base: number): boolean => {
    const p = noulOf(answers, id);
    if (p === null || id === null) return false;
    const t = plainThreshold(base, p);
    thresholds[id] = t;
    return t.pass;
  };
  const checks: Array<{ pass: boolean; action: PreSendAction; reason: PreSendReason }> = [
    {
      pass: passed(ids.injection, cfg.preSendInjectionThreshold),
      action: 'block',
      reason: 'injection',
    },
    {
      pass: passed(ids.injectionWakeup, cfg.preSendInjectionThreshold),
      action: 'block',
      reason: 'injection',
    },
    {
      pass: passed(ids.retracted, cfg.preSendRetractedThreshold),
      action: 'block',
      reason: 'retracted',
    },
    {
      pass: passed(ids.answered, cfg.preSendAnsweredThreshold),
      action: 'block',
      reason: 'answered',
    },
    { pass: passed(ids.revise, cfg.preSendReviseThreshold), action: 'revise', reason: null },
  ];
  const first = checks.find((c) => c.pass);
  return first
    ? { action: first.action, reason: first.reason, thresholds }
    : { action: 'send', reason: null, thresholds };
}
