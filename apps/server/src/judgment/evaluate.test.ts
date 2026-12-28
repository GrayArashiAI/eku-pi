import {
  DEFAULT_PERSONA_JUDGMENT_CONFIG,
  type PersonaJudgmentConfig,
  type TriggerKind,
} from '@eku-pi/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MessageRow } from '../db/messages.js';
import { SELF_MARK } from '../messages/message-view.js';
import type { DecisionAnswer } from '../providers/decision/types.js';
import { choiceAnswer, noulAnswer, scoreAnswer } from '../test-harness/fake-decision.js';
import { JudgmentFixture } from '../test-harness/judgment-fixture.js';
import { evaluateOnMessage, evaluatePreReply, evaluatePreSend } from './evaluate.js';
import { logit, type ShareResult, sigmoid } from './pacing.js';
import { type AddresseeCandidate, type PlanMessage, planOnMessage } from './plan.js';

const T0 = Date.parse('2026-12-19T12:00:00Z');
const MIN = 60_000;
const CFG: PersonaJudgmentConfig = DEFAULT_PERSONA_JUDGMENT_CONFIG;

function share(offset: number): ShareResult {
  return {
    herAmount: 1,
    typical: 1,
    effectivePeople: 2,
    ratio: 1,
    allowed: 1,
    excess: offset / CFG.paceStepLogit,
    offset,
  };
}

let fx: JudgmentFixture;
let sender: string;
let other: string;
let candidate: AddresseeCandidate;
let minute = 0;

beforeEach(() => {
  fx = JudgmentFixture.create();
  sender = fx.member({ nickname: '甲' });
  other = fx.member({ nickname: '乙' });
  candidate = { userId: other, uid: 'u2', name: '乙' };
  minute = 0;
});

afterEach(() => {
  fx.close();
});

function message(
  o: {
    signal?: TriggerKind | null;
    inConversation?: boolean;
    multiplier?: number;
    candidates?: AddresseeCandidate[];
  } = {},
): PlanMessage {
  minute += 1;
  const row: MessageRow = fx.say(sender, {
    at: T0 + minute * MIN,
    text: '…',
    signal: o.signal ?? null,
  });
  return {
    row,
    signal: o.signal ?? null,
    senderUid: 'u1',
    senderMultiplier: o.multiplier ?? 1,
    inConversation: o.inConversation ?? false,
    candidates: o.candidates ?? [candidate],
  };
}

type AnswerSpec = Record<string, number | number[] | DecisionAnswer>;

/** Answers keyed by id prefix plus the message: { 'to.self': 0.9 } answers to.self.m{seq}. */
function answersFor(entries: Array<[PlanMessage, AnswerSpec]>, extra: AnswerSpec = {}) {
  const out = new Map<string, DecisionAnswer>();
  const put = (id: string, v: number | number[] | DecisionAnswer) => {
    out.set(
      id,
      typeof v === 'number'
        ? (noulAnswer(v) as DecisionAnswer)
        : Array.isArray(v)
          ? (scoreAnswer(v) as DecisionAnswer)
          : v,
    );
  };
  for (const [pm, spec] of entries) {
    for (const [prefix, v] of Object.entries(spec)) put(`${prefix}.m${pm.row.seq}`, v);
  }
  for (const [id, v] of Object.entries(extra)) put(id, v);
  return out;
}

function evaluate(
  messages: PlanMessage[],
  answers: Map<string, DecisionAnswer> | null,
  o: {
    offset?: number;
    atOnly?: boolean;
    allowChime?: boolean;
    chimeSeq?: number;
    cfg?: PersonaJudgmentConfig;
  } = {},
) {
  const plan = planOnMessage({
    messages,
    personaName: '艾可',
    chimeSeq: o.chimeSeq ?? null,
    allowChime: o.allowChime ?? true,
    atOnly: o.atOnly ?? false,
    recovered: false,
  });
  return evaluateOnMessage({
    plan,
    messages,
    answers,
    share: o.atOnly ? null : share(o.offset ?? 0),
    cfg: o.cfg ?? CFG,
  });
}

describe('evaluateOnMessage', () => {
  it('wakes on to.self with the speaker multiplier and ignores the share', () => {
    const plain = message();
    const liked = message({ multiplier: 2 });
    const disliked = message({ multiplier: 0.5 });
    const r = evaluate(
      [plain, liked, disliked],
      answersFor([
        [plain, { 'to.self': 0.75 }],
        [liked, { 'to.self': 0.75 }],
        [disliked, { 'to.self': 0.85 }],
      ]),
      { offset: 3 },
    );
    expect(r.verdicts.get(plain.row.id)?.decision).toBe('silent');
    expect(r.verdicts.get(liked.row.id)?.decision).toBe('called');
    expect(r.verdicts.get(disliked.row.id)?.decision).toBe('silent');
    const t = r.thresholds[`to.self.m${liked.row.seq}`];
    expect(t?.share).toBe(0);
    expect(t?.speaker).toBeCloseTo(-Math.log(2));
    expect(t?.effective).toBeCloseTo(2 / 3);
    expect(t?.pass).toBe(true);
    expect(r.thresholds[`to.self.m${plain.row.seq}`]?.effective).toBeCloseTo(0.8);
  });

  it('caps the wake threshold for a very unwelcome speaker', () => {
    const pm = message({ multiplier: 0.01 });
    const r = evaluate([pm], answersFor([[pm, { 'to.self': 0.95 }]]));
    expect(r.thresholds[`to.self.m${pm.row.seq}`]?.effective).toBe(CFG.paceCap);
    expect(r.verdicts.get(pm.row.id)?.decision).toBe('called');
  });

  it('reads follow as follow, follow_held or silent around the share offset', () => {
    const offset = 1;
    const effective = sigmoid(logit(CFG.followThreshold) + offset);
    const hi = message({ inConversation: true });
    const mid = message({ inConversation: true });
    const lo = message({ inConversation: true });
    const r = evaluate(
      [hi, mid, lo],
      answersFor([
        [hi, { follow: effective + 0.01 }],
        [mid, { follow: CFG.followThreshold + 0.01 }],
        [lo, { follow: CFG.followThreshold - 0.01 }],
      ]),
      { offset },
    );
    expect(r.verdicts.get(hi.row.id)?.decision).toBe('follow');
    expect(r.verdicts.get(mid.row.id)?.decision).toBe('follow_held');
    expect(r.verdicts.get(lo.row.id)?.decision).toBe('silent');
    expect(r.thresholds[`follow.m${mid.row.seq}`]).toMatchObject({
      base: CFG.followThreshold,
      share: offset,
      speaker: -0,
      withoutShare: CFG.followThreshold,
      pass: false,
    });
    expect(r.thresholds[`follow.m${hi.row.seq}`]?.effective).toBeCloseTo(effective);
  });

  it('blocks follow for a message to someone else unless it is also to her', () => {
    const toOther = message({ inConversation: true });
    const toBoth = message({ inConversation: true });
    const weakOther = message({ inConversation: true });
    const r = evaluate(
      [toOther, toBoth, weakOther],
      answersFor([
        [toOther, { 'to.self': 0.3, 'to.u2': 0.75, follow: 0.99 }],
        [toBoth, { 'to.self': 0.6, 'to.u2': 0.75, follow: 0.99 }],
        [weakOther, { 'to.self': 0.3, 'to.u2': 0.65, follow: 0.99 }],
      ]),
    );
    expect(r.verdicts.get(toOther.row.id)?.decision).toBe('silent');
    // The record keeps the real comparison and names the rule that stopped it.
    expect(r.thresholds[`follow.m${toOther.row.seq}`]).toMatchObject({
      effective: CFG.followThreshold,
      score: 0.99,
      pass: false,
      blockedBy: 'others',
    });
    expect(r.verdicts.get(toBoth.row.id)?.decision).toBe('follow');
    expect(r.thresholds[`follow.m${toBoth.row.seq}`]).not.toHaveProperty('blockedBy');
    expect(r.verdicts.get(weakOther.row.id)?.decision).toBe('follow');
  });

  it('reads chime by notLowest and picks the largest excess, newest on a tie', () => {
    const a = message();
    const b = message();
    const c = message();
    const held = message();
    const silent = message();
    const offset = 0.5;
    const r = evaluate(
      [a, b, c, held, silent],
      answersFor([
        [a, { chime: [0.1, 0.1, 0.4, 0.4] }],
        [b, { chime: [0.05, 0.15, 0.4, 0.4] }],
        [c, { chime: [0.05, 0.15, 0.4, 0.4] }],
        // notLowest 0.7: above the base 0.65, below the share-raised threshold.
        [held, { chime: [0.3, 0.3, 0.2, 0.2] }],
        [silent, { chime: [0.9, 0.1, 0, 0] }],
      ]),
      { offset },
    );
    const eff = sigmoid(logit(CFG.chimeThreshold) + offset);
    expect(r.verdicts.get(a.row.id)?.decision).toBe('chime');
    expect(r.verdicts.get(b.row.id)?.chime).toEqual({
      score: 0.95,
      effective: expect.closeTo(eff, 10),
      excess: expect.closeTo((0.95 - eff) / (1 - eff), 10),
    });
    expect(r.verdicts.get(held.row.id)?.decision).toBe('chime_held');
    expect(r.verdicts.get(silent.row.id)?.decision).toBe('silent');
    expect(r.chimeChoice).toBe(c.row.id);
  });

  it('does not let the others rule stop a chime', () => {
    const pm = message();
    const r = evaluate([pm], answersFor([[pm, { 'to.u2': 0.95, chime: [0, 0, 0, 1] }]]));
    expect(r.verdicts.get(pm.row.id)?.decision).toBe('chime');
    expect(r.verdicts.get(pm.row.id)?.marks).toEqual([other]);
  });

  it('falls back to the explicit signals when the request failed', () => {
    const at = message({ signal: 'at' });
    const reply = message({ signal: 'reply' });
    const alias = message({ signal: 'alias', inConversation: true });
    const plain = message({ inConversation: true });
    const r = evaluate([at, reply, alias, plain], null, { chimeSeq: at.row.seq });
    expect([...r.verdicts.values()].map((v) => [v.decision, v.route, v.done, v.marks])).toEqual([
      ['called', 'fallback', null, []],
      ['called', 'fallback', null, []],
      ['called', 'fallback', null, []],
      ['silent', 'fallback', null, []],
    ]);
    expect(r.still).toBeNull();
    expect(r.thresholds).toEqual({});
    expect(r.chimeChoice).toBeNull();
  });

  it('calls every message of an at-only group, failed or not', () => {
    const pm = message();
    expect(evaluate([pm], null, { atOnly: true }).verdicts.get(pm.row.id)?.decision).toBe('called');
    const ok = evaluate([pm], answersFor([[pm, { done: 0.9 }]]), { atOnly: true });
    expect(ok.verdicts.get(pm.row.id)).toMatchObject({ decision: 'called', done: true });
  });

  it('calls an explicit @ and still reads its done and addressee marks', () => {
    const pm = message({ signal: 'at' });
    const r = evaluate([pm], answersFor([[pm, { 'to.u2': 0.6, done: 0.2 }]]));
    expect(r.verdicts.get(pm.row.id)).toMatchObject({
      decision: 'called',
      route: 'judged',
      done: false,
      marks: [other],
    });
    expect(r.thresholds[`done.m${pm.row.seq}`]).toMatchObject({
      base: 0.5,
      score: 0.2,
      pass: false,
    });
    expect(r.thresholds[`to.u2.m${pm.row.seq}`]).toMatchObject({
      base: 0.5,
      score: 0.6,
      pass: true,
    });
  });

  it('marks her and the candidates at the mark threshold', () => {
    const pm = message();
    const r = evaluate([pm], answersFor([[pm, { 'to.self': 0.5, 'to.u2': 0.49 }]]));
    expect(r.verdicts.get(pm.row.id)?.marks).toEqual([SELF_MARK]);
    const both = message();
    const r2 = evaluate([both], answersFor([[both, { 'to.self': 0.9, 'to.u2': 0.5 }]]));
    expect(r2.verdicts.get(both.row.id)?.marks).toEqual([SELF_MARK, other]);
    const none = message();
    const r3 = evaluate([none], answersFor([[none, {}]]));
    expect(r3.verdicts.get(none.row.id)?.marks).toEqual([]);
  });

  it('reads missing answers as questions not asked', () => {
    const inConv = message({ inConversation: true });
    const out = message();
    const r = evaluate([inConv, out], new Map(), { chimeSeq: inConv.row.seq });
    for (const pm of [inConv, out]) {
      expect(r.verdicts.get(pm.row.id)).toMatchObject({
        decision: 'silent',
        route: 'judged',
        done: null,
        marks: [],
        chime: null,
      });
    }
    expect(r.still).toBeNull();
    expect(r.thresholds).toEqual({});
  });

  it('reads still as notLowest with its threshold record', () => {
    const pm = message();
    const r = evaluate([pm], answersFor([], { 'still.m3': [0.3, 0.3, 0.4] }), {
      chimeSeq: 3,
      allowChime: false,
    });
    expect(r.still).toBeCloseTo(0.7);
    expect(r.thresholds['still.m3']).toMatchObject({ base: CFG.chimeStillThreshold, pass: true });
  });

  it('refuses answers of the wrong type and a judged group without its share', () => {
    const pm = message();
    expect(() =>
      evaluate([pm], answersFor([[pm, { 'to.self': choiceAnswer('x') as DecisionAnswer }]])),
    ).toThrow('needs a noul answer');
    const plan = planOnMessage({
      messages: [pm],
      personaName: '艾可',
      chimeSeq: null,
      allowChime: true,
      atOnly: false,
      recovered: false,
    });
    expect(() =>
      evaluateOnMessage({ plan, messages: [pm], answers: new Map(), share: null, cfg: CFG }),
    ).toThrow('needs its share');
  });
});

describe('evaluatePreReply', () => {
  const NO_RECALL = { questionIds: new Map<string, string>(), maxItems: 3 };
  const NONE_COVERED = new Map<string, string>();

  it('sets the lookup hint at the threshold and reads the thinking level', () => {
    const r = evaluatePreReply({
      answers: new Map<string, DecisionAnswer>([
        ['lookup', noulAnswer(0.7) as DecisionAnswer],
        ['think', choiceAnswer('high') as DecisionAnswer],
      ]),
      lookupId: 'lookup',
      thinkId: 'think',
      recall: NO_RECALL,
      covered: NONE_COVERED,
      cfg: CFG,
    });
    expect(r.lookupHint).toBe(true);
    expect(r.thinkingLevel).toBe('high');
    expect(r.thresholds.lookup).toMatchObject({ base: 0.7, score: 0.7, pass: true });
  });

  it('gives no hint and no level for questions not asked', () => {
    expect(
      evaluatePreReply({
        answers: new Map(),
        lookupId: null,
        thinkId: null,
        recall: NO_RECALL,
        covered: NONE_COVERED,
        cfg: CFG,
      }),
    ).toEqual({
      lookupHint: false,
      thinkingLevel: null,
      recallIds: [],
      coveredIds: [],
      thresholds: {},
    });
  });

  it('recalls at most maxItems memories at or above the threshold, most probable first', () => {
    // Candidate order a … e; recallThreshold 0.8.
    const p: Record<string, number> = { a: 0.85, b: 0.79, c: 0.95, d: 0.85, e: 0.8 };
    const questionIds = new Map(Object.keys(p).map((m) => [`recall.mem_${m}`, `mem_${m}`]));
    const answers = new Map<string, DecisionAnswer>(
      Object.entries(p).map(([m, v]) => [`recall.mem_${m}`, noulAnswer(v) as DecisionAnswer]),
    );
    const r = evaluatePreReply({
      answers,
      lookupId: null,
      thinkId: null,
      recall: { questionIds, maxItems: 3 },
      covered: NONE_COVERED,
      cfg: CFG,
    });
    // Ties keep the candidate order; e passes at the threshold but is fourth.
    expect(r.recallIds).toEqual(['mem_c', 'mem_a', 'mem_d']);
    expect(Object.keys(r.thresholds).sort()).toEqual([...questionIds.keys()].sort());
    expect(r.thresholds['recall.mem_b']).toEqual({
      base: 0.8,
      share: 0,
      speaker: 0,
      cap: 1,
      withoutShare: 0.8,
      effective: 0.8,
      score: 0.79,
      pass: false,
    });
    expect(r.thresholds['recall.mem_e']).toMatchObject({ effective: 0.8, pass: true });
    expect(
      evaluatePreReply({
        answers,
        lookupId: null,
        thinkId: null,
        recall: { questionIds, maxItems: 0 },
        covered: NONE_COVERED,
        cfg: CFG,
      }).recallIds,
    ).toEqual([]);
  });

  it('refuses a recall answer of the wrong type', () => {
    expect(() =>
      evaluatePreReply({
        answers: new Map([['recall.mem_a', choiceAnswer('x') as DecisionAnswer]]),
        lookupId: null,
        thinkId: null,
        recall: { questionIds: new Map([['recall.mem_a', 'mem_a']]), maxItems: 3 },
        covered: NONE_COVERED,
        cfg: CFG,
      }),
    ).toThrow('needs a noul answer');
  });

  it('needs no reply to a message whose covered answer reaches the threshold', () => {
    const r = evaluatePreReply({
      answers: new Map<string, DecisionAnswer>([
        ['covered.m1', noulAnswer(0.79) as DecisionAnswer],
        ['covered.m2', noulAnswer(0.8) as DecisionAnswer],
      ]),
      lookupId: null,
      thinkId: null,
      recall: NO_RECALL,
      covered: new Map([
        ['covered.m1', 'msg_1'],
        ['covered.m2', 'msg_2'],
        ['covered.m3', 'msg_3'],
      ]),
      cfg: CFG,
    });
    // m3 has no answer, so it is replied to.
    expect(r.coveredIds).toEqual(['msg_2']);
    expect(r.thresholds['covered.m1']).toMatchObject({ base: 0.8, pass: false });
  });
});

describe('evaluatePreSend', () => {
  const ids = {
    retracted: 'presend.retracted',
    answered: 'presend.answered',
    revise: 'presend.revise',
    injection: 'presend.injection',
    injectionWakeup: 'presend.injection_wakeup',
  };
  const answers = (p: Partial<Record<keyof typeof ids, number>>) =>
    new Map<string, DecisionAnswer>(
      Object.entries(p).map(([k, v]) => [
        ids[k as keyof typeof ids],
        noulAnswer(v) as DecisionAnswer,
      ]),
    );

  it('decides in the order injection, retracted, answered, revise', () => {
    const run = (p: Partial<Record<keyof typeof ids, number>>) =>
      evaluatePreSend({ answers: answers(p), ids, reviseAvailable: true, cfg: CFG });
    expect(run({ injection: 0.9, retracted: 0.9, answered: 0.9, revise: 0.9 })).toMatchObject({
      action: 'block',
      reason: 'injection',
    });
    expect(run({ injection: 0.1, retracted: 0.9, answered: 0.9, revise: 0.9 })).toMatchObject({
      action: 'block',
      reason: 'retracted',
    });
    expect(run({ injection: 0.1, retracted: 0.1, answered: 0.9, revise: 0.9 })).toMatchObject({
      action: 'block',
      reason: 'answered',
    });
    expect(run({ injection: 0.1, retracted: 0.1, answered: 0.1, revise: 0.9 })).toMatchObject({
      action: 'revise',
      reason: null,
    });
    const none = run({
      injection: 0.1,
      injectionWakeup: 0.1,
      retracted: 0.1,
      answered: 0.1,
      revise: 0.1,
    });
    expect(none).toMatchObject({ action: 'send', reason: null });
    expect(Object.keys(none.thresholds).sort()).toEqual(Object.values(ids).sort());
  });

  it('blocks for injection when the question about the wakeups passes', () => {
    const run = (p: Partial<Record<keyof typeof ids, number>>) =>
      evaluatePreSend({ answers: answers(p), ids, reviseAvailable: true, cfg: CFG });
    expect(
      run({ injection: 0.1, injectionWakeup: 0.9, retracted: 0.9, answered: 0.9, revise: 0.9 }),
    ).toMatchObject({ action: 'block', reason: 'injection' });
    const wakeupsOnly = evaluatePreSend({
      answers: answers({ injectionWakeup: 0.9 }),
      ids: { ...ids, retracted: null, answered: null, revise: null, injection: null },
      reviseAvailable: true,
      cfg: CFG,
    });
    expect(wakeupsOnly).toMatchObject({ action: 'block', reason: 'injection' });
    expect(Object.keys(wakeupsOnly.thresholds)).toEqual(['presend.injection_wakeup']);
  });

  it('refuses a revise question when no revision is left', () => {
    expect(() =>
      evaluatePreSend({ answers: answers({}), ids, reviseAvailable: false, cfg: CFG }),
    ).toThrow('no revision is left');
  });
});
