import type { ChimeDetail, ModelGroupOptions, TriggerType } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { InboundMessageEvent } from '../adapters/platform.js';
import { EntityRepository } from '../db/entities.js';
import { newId } from '../db/ids.js';
import { MessageRepository } from '../db/messages.js';
import { judgmentPoints, modelGroups, personas } from '../db/schema.js';
import { choiceAnswer, createFakeDecisionClient } from '../test-harness/fake-decision.js';
import {
  advance,
  alertCodes,
  at,
  B,
  C,
  CHIME_FULL,
  chat,
  cursor,
  decisionRequests,
  deferred,
  dmEntity,
  env,
  flush,
  IDLE,
  joined,
  msgIds,
  newJudgment,
  point,
  replyTarget,
  restart,
  rule,
  SEC,
  STILL_LOW,
  scoreRule,
  setup,
} from '../test-harness/gateway-harness.js';
import { logsOfTurn } from '../test-harness/judgment-logs.js';
import { LOOKUP_NOTES, omittedNote, TURN_NOTES } from './turn-input.js';

/** One done question per judged message: the messages request i judged. */
function judgedIds(i: number): string[] {
  return (decisionRequests()[i]?.ids ?? []).filter((id) => id.startsWith('done.'));
}

/** One of her messages, as send_message stores it. */
function ownMessage(
  text: string,
  o: { replyMode?: TriggerType | null; turnId?: string | null } = {},
): void {
  new MessageRepository(env.handle).insertMessage(
    {
      id: newId('msg'),
      groupId: env.groupId,
      accountId: env.accountId,
      platformMsgId: newId('out'),
      direction: 'out',
      normalizedContent: text,
      replyMode: o.replyMode ?? null,
      turnId: o.turnId ?? null,
      createdAt: env.clock.now(),
    },
    [],
  );
}

describe('Gateway on_message requests', () => {
  it('coalesces the messages of one merge window into one request', async () => {
    setup({ decision: {} });
    const first = env.gateway.ingest(chat('一'));
    expect(first.route).toBe('judgment');
    await advance(SEC);
    env.gateway.ingest(chat('二', B));
    expect(decisionRequests()).toHaveLength(0);
    expect(env.gateway.getState(env.entityId).judging).toBe(true);
    await env.clock.advanceBy(SEC, () => env.gateway.settled());
    expect(decisionRequests()).toHaveLength(1);
    expect(judgedIds(0)).toEqual(['done.m1', 'done.m2']);
    expect(point(first.messageId).decision).toBe('silent');
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
    expect(env.runner.calls).toHaveLength(0);
  });

  it('judges a member notice like a message, but not in an at-only group', async () => {
    setup({ decision: {} });
    const first = env.gateway.ingest(joined('NEW_1'));
    expect(first.route).toBe('judgment');
    await env.clock.advanceBy(2 * SEC, () => env.gateway.settled());
    expect(decisionRequests()).toHaveLength(1);
    expect(point(first.messageId).decision).toBe('silent');

    new EntityRepository(env.handle).setAtOnlyGroup(env.entityId, true, env.clock.now());
    expect(env.gateway.ingest(joined('NEW_2')).route).toBe('context');
    await env.gateway.stop();
    restart().recoverOnStart();
    await env.clock.advanceBy(5 * SEC, () => env.gateway.settled());
    expect(decisionRequests()).toHaveLength(1);
    expect(env.runner.calls).toHaveLength(0);
  });

  it('settles only after a request that takes real time has been applied', async () => {
    setup({ decision: {} });
    const decision = env.decision;
    if (!decision) throw new Error('setup gave no decision client');
    const decide = decision.client.decide.bind(decision.client);
    // Real I/O, like a live decision request in judgment:replay: far longer than a few
    // thousand macrotasks, and the virtual clock does not move meanwhile.
    decision.client.decide = async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return decide(...args);
    };
    const first = env.gateway.ingest(chat('一'));
    await env.clock.advanceBy(2 * SEC, () => env.gateway.settled());
    expect(decisionRequests()).toHaveLength(1);
    expect(point(first.messageId).decision).toBe('silent');
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
  });

  it('keeps one request in flight and sends the next window when it returns', async () => {
    setup({ decision: { latencyMs: 5 * SEC } });
    const t0 = env.clock.now();
    env.gateway.ingest(chat('一'));
    await advance(3 * SEC);
    env.gateway.ingest(chat('二', B));
    await advance(3 * SEC);
    expect(decisionRequests().map((r) => r.at - t0)).toEqual([2 * SEC]);
    await advance(SEC);
    expect(decisionRequests().map((r) => r.at - t0)).toEqual([2 * SEC, 7 * SEC]);
    expect(judgedIds(1)).toEqual(['done.m2']);
  });

  it('sends a window above the cap as consecutive requests of the oldest messages', async () => {
    setup({ decision: {}, gateway: { judgmentMaxMessagesPerRequest: 2 } });
    for (let i = 1; i <= 5; i++) env.gateway.ingest(chat(`消息 ${i}`, i % 2 === 0 ? B : {}));
    await advance(2 * SEC);
    expect([0, 1, 2].map(judgedIds)).toEqual([
      ['done.m1', 'done.m2'],
      ['done.m3', 'done.m4'],
      ['done.m5'],
    ]);
  });

  it('sends a batch above the question limit of one request as consecutive requests', async () => {
    setup({
      decision: {},
      judgment: { inputContextMessages: 30, addresseeCandidates: 20 },
      gateway: { judgmentMaxMessagesPerRequest: 100 },
    });
    // 25 members take turns, so from the 21st message on each has 20 addressee candidates.
    for (let i = 0; i < 60; i++) {
      const n = (i % 25) + 1;
      env.gateway.ingest(
        chat(`消息 ${i + 1}`, { platformUserId: `USER_${n}`, platformUsername: `成员${n}` }),
      );
    }
    await advance(2 * SEC);
    const sizes = decisionRequests().map((r) => r.ids.length);
    expect(sizes.length).toBeGreaterThan(1);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(1000);
    const judged = decisionRequests().flatMap((_, i) => judgedIds(i));
    expect(judged).toEqual(Array.from({ length: 60 }, (_, i) => `done.m${i + 1}`));
    expect(alertCodes()).toEqual([]);
    const points = env.handle.db.select().from(judgmentPoints).all();
    expect(points).toHaveLength(60);
    expect(points.every((p) => p.route === 'judged')).toBe(true);
  });
});

describe('Gateway speaker waits', () => {
  it('answers an @ waitMin after it when the sender is done', async () => {
    setup({ decision: { rules: [rule('done.m1', 0.9)] }, gateway: { judgmentMergeWindowMs: 500 } });
    const res = env.gateway.ingest(at('帮我看看'));
    expect(res.route).toBe('trigger');
    await advance(2 * SEC - 1);
    expect(env.runner.calls).toHaveLength(0);
    // An explicit @ is not asked whether it is meant for her.
    expect(decisionRequests()[0]?.ids).toEqual(['done.m1']);
    await advance(1);
    expect(env.runner.calls).toHaveLength(1);
    const call = env.runner.calls[0];
    const p = point(res.messageId);
    expect(call?.triggers).toEqual([
      expect.objectContaining({ messageId: res.messageId, reason: 'at', pointId: p.id }),
    ]);
    expect(p).toMatchObject({ decision: 'called', turnId: call?.turnId });
  });

  it('judges within waitMin, so a short one is the wait it says', async () => {
    setup({
      decision: { rules: [rule('done.m1', 0.9)] },
      judgment: { waitMinSec: 1 },
      gateway: { judgmentMergeWindowMs: 2 * SEC },
    });
    const t0 = env.clock.now();
    env.gateway.ingest(at('帮我看看'));
    await advance(SEC);
    expect(decisionRequests().map((r) => r.at - t0)).toEqual([SEC]);
    expect(env.runner.calls).toHaveLength(1);
  });

  it('waits notDoneWaitCadences cadences when the sender is not done', async () => {
    setup({ decision: { rules: [rule('done.m1', 0.1)] }, gateway: { judgmentMergeWindowMs: 500 } });
    env.gateway.ingest(at('我想问'));
    // Without history the cadence is the default 10 s.
    await advance(15 * SEC - 1);
    expect(env.runner.calls).toHaveLength(0);
    await advance(1);
    expect(env.runner.calls).toHaveLength(1);
  });

  it('waits after a failed request as when the sender is not done', async () => {
    setup({ decision: {}, gateway: { judgmentMergeWindowMs: 500 } });
    env.decision?.failNext();
    env.gateway.ingest(at('在吗'));
    // The failed request still brings the cadence, 10 s without history.
    await advance(15 * SEC - 1);
    expect(env.runner.calls).toHaveLength(0);
    await advance(1);
    expect(env.runner.calls).toHaveLength(1);
    expect(alertCodes()).toContain('JUDGMENT_UNAVAILABLE');
  });

  it('waits the same with an alert when the request throws, and applies nothing of it', async () => {
    setup({ decision: { rules: [rule(/^done\./, 0.9)] }, gateway: { judgmentMergeWindowMs: 500 } });
    env.decision?.failNext(new Error('boom'));
    const res = env.gateway.ingest(at('在吗'));
    await advance(SEC);
    expect(alertCodes()).toEqual(['GATEWAY_JUDGMENT_FAILED']);
    expect(env.gateway.getState(env.entityId)).toMatchObject({ phase: 'waiting', judging: false });
    await advance(14 * SEC - 1);
    expect(env.runner.calls).toHaveLength(0);
    await advance(1);
    expect(env.runner.calls).toHaveLength(1);
    expect(env.runner.calls[0]?.triggers).toEqual([
      expect.objectContaining({ messageId: res.messageId, reason: 'at', pointId: null }),
    ]);
    expect(env.logs.getPointByMessage(res.messageId)).toBeUndefined();

    // The next request is judged as usual.
    const next = env.gateway.ingest(at('再问一次'));
    await advance(SEC);
    expect(point(next.messageId).decision).toBe('called');
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(2);
  });

  it('does not wait for the messages of people without a trigger', async () => {
    setup({ decision: { rules: [rule('done.m1', 0.9)] }, gateway: { judgmentMergeWindowMs: 500 } });
    env.gateway.ingest(at('问一下'));
    for (let i = 0; i < 3; i++) {
      await advance(500);
      env.gateway.ingest(chat(`路过 ${i}`, B));
    }
    await advance(499);
    expect(env.runner.calls).toHaveLength(0);
    await advance(1);
    expect(env.runner.calls).toHaveLength(1);
    expect(replyTarget(env.runner.calls[0])).toBe('m1');
  });

  it('fires at waitMax after the first trigger while the decision step hangs and the group talks', async () => {
    setup({ decision: {} });
    env.decision?.hangNext();
    env.gateway.ingest(at('有人吗'));
    for (let t = 500; t < 20 * SEC; t += 500) {
      await advance(500);
      env.gateway.ingest(chat(`刷屏 ${t}`, B));
    }
    await advance(499);
    expect(env.runner.calls).toHaveLength(0);
    await advance(1);
    expect(env.runner.calls).toHaveLength(1);
    expect(decisionRequests()).toHaveLength(1);
    expect(env.runner.calls[0]?.triggers.map((t) => [t.reason, t.pointId])).toEqual([['at', null]]);
  });

  it('holds a due batch until waitMax when the request it waits for hangs', async () => {
    setup({ decision: { rules: [rule('done.m1', 0.9)] }, gateway: { judgmentMergeWindowMs: 500 } });
    const t0 = env.clock.now();
    const res = env.gateway.ingest(at('问个事'));
    await advance(SEC);
    expect(point(res.messageId).decision).toBe('called');
    env.decision?.hangNext();
    env.gateway.ingest(chat('路过', B));
    // The @ sender was done, so the batch is due at 2 s while the request of 路过 hangs.
    await advance(20 * SEC - SEC - 1);
    expect(decisionRequests().map((r) => r.at - t0)).toEqual([500, 1500]);
    expect(env.runner.calls).toHaveLength(0);
    await advance(1);
    expect(env.runner.calls).toHaveLength(1);
    expect(replyTarget(env.runner.calls[0])).toBe('m1');
    expect(msgIds(env.runner.calls[0])).toEqual(['m1', 'm2']);
  });

  it('waits only for the messages that arrived by the time the batch became due', async () => {
    setup({ decision: { latencyMs: SEC, rules: [rule('done.m1', 0.9)] } });
    const t0 = env.clock.now();
    env.gateway.ingest(at('问个事'));
    await advance(500);
    env.gateway.ingest(chat('嗯', B));
    await advance(2 * SEC);
    // Arrives while the first request is in flight; its window would close at 4.5 s.
    env.gateway.ingest(chat('对', B));
    await advance(500);
    // The @ sender was done at 2 s, so the batch is due at 3 s and the open window goes at once.
    expect(decisionRequests().map((r) => r.at - t0)).toEqual([2 * SEC, 3 * SEC]);
    await advance(500);
    env.gateway.ingest(chat('后来的', B));
    await advance(499);
    expect(env.runner.calls).toHaveLength(0);
    await advance(1);
    expect(env.runner.calls).toHaveLength(1);
    expect(replyTarget(env.runner.calls[0])).toBe('m1');
    expect(env.gateway.getState(env.entityId).judging).toBe(true);
  });

  it('links a late verdict to the turn that already answered its @', async () => {
    setup({ decision: { latencyMs: 25 * SEC, rules: [rule(/^done\./, 0.9)] } });
    const res = env.gateway.ingest(at('在吗'));
    await advance(20 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    await advance(10 * SEC);
    expect(point(res.messageId)).toMatchObject({
      decision: 'called',
      turnId: env.runner.calls[0]?.turnId,
    });
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(1);
  });

  it('answers a late called verdict for a message a turn showed only as context', async () => {
    setup({
      decision: { latencyMs: 25 * SEC, rules: [rule('to.self.m2', 0.95), rule(/^done\./, 0.9)] },
      gateway: { maxDeliveredMessages: 2 },
    });
    const C: Partial<InboundMessageEvent> = { platformUserId: 'USER_3', platformUsername: '小绿' };
    const first = env.gateway.ingest(at('在吗'));
    await advance(SEC);
    const second = env.gateway.ingest(chat('你觉得呢', B));
    await advance(19 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    const answered = env.runner.calls[0];
    expect(replyTarget(answered)).toBe('m1');
    expect(msgIds(answered)).toEqual(['m1', 'm2']);
    for (const text of ['三', '四', '五']) {
      await advance(SEC);
      env.gateway.ingest(chat(text, C));
    }

    // The verdicts land at 27 s.
    await advance(4 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    const call = env.runner.calls[1];
    const p = point(second.messageId);
    expect(call?.triggers).toEqual([expect.objectContaining({ reason: 'wake', pointId: p.id })]);
    expect(replyTarget(call)).toBe('m2');
    // m2 is added back from below the cursor and does not count among the omitted rows.
    expect(msgIds(call)).toEqual(['m2', 'm4', 'm5']);
    expect(call?.turnNote).toBe(`<turn_note>${TURN_NOTES.wake}\n${omittedNote(1)}</turn_note>`);
    expect(p).toMatchObject({ decision: 'called', turnId: call?.turnId });
    expect(point(first.messageId).turnId).toBe(answered?.turnId);
    expect(cursor()).toBe(5);
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
  });
});

describe('Gateway follow', () => {
  it('answers a follow verdict with a follow turn and the follow note', async () => {
    setup({ decision: { rules: [rule(/^follow\./, 0.9), rule(/^done\./, 0.9)] } });
    ownMessage('我觉得火锅不错', { replyMode: 'addressed' });
    await advance(SEC);
    const res = env.gateway.ingest(chat('那去哪家', B));
    expect(res.route).toBe('judgment');
    await advance(2 * SEC);
    expect(decisionRequests()[0]?.ids).toContain('follow.m2');
    expect(env.runner.calls).toHaveLength(1);
    const call = env.runner.calls[0];
    expect(call?.triggerType).toBe('follow');
    expect(call?.turnNote).toBe(`<turn_note>${TURN_NOTES.follow}</turn_note>`);
    const p = point(res.messageId);
    expect(p).toMatchObject({ decision: 'follow', turnId: call?.turnId });
    expect(call?.triggers).toEqual([expect.objectContaining({ reason: 'follow', pointId: p.id })]);
  });

  it('holds a follow once her follow replies use up her share, and starts nothing', async () => {
    setup({ decision: { rules: [rule(/^follow\./, 0.6), rule(/^done\./, 0.9)] } });
    // A split reply: every segment carries the turn's mode and id.
    env.runner.onRun = (input) => {
      ownMessage('去老地方', { replyMode: input.triggerType, turnId: input.turnId });
      ownMessage('就那家', { replyMode: input.triggerType, turnId: input.turnId });
    };
    ownMessage('火锅不错', { replyMode: 'addressed' });
    await advance(SEC);
    const first = env.gateway.ingest(chat('那去哪家', B));
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(point(first.messageId).decision).toBe('follow');

    await advance(SEC);
    const second = env.gateway.ingest(chat('好啊', B));
    await advance(10 * SEC);
    const held = point(second.messageId);
    expect(held.decision).toBe('follow_held');
    expect(env.runner.calls).toHaveLength(1);
    const paceOf = (logId: string | null) => env.logs.getLogDetail(logId ?? '')?.pace;
    expect(paceOf(point(first.messageId).logId)).toMatchObject({ herAmount: 0, shareOffset: 0 });
    const pace = paceOf(held.logId);
    expect(pace?.herAmount).toBeGreaterThan(0);
    expect(pace?.shareOffset).toBeGreaterThan(0);
  });
});

describe('Gateway dual push with judgment', () => {
  const atCopy = (e: InboundMessageEvent): InboundMessageEvent => ({
    ...e,
    isAtBot: true,
    eventType: 'GROUP_AT_MESSAGE_CREATE',
  });

  it('sends a message as an @ when its @ copy arrives while it waits in the window', async () => {
    setup({ decision: { rules: [rule(/^done\./, 0.9)] } });
    const plain = chat('你好呀');
    expect(env.gateway.ingest(plain).route).toBe('judgment');
    await advance(500);
    const raised = env.gateway.ingest(atCopy(plain));
    expect(raised).toMatchObject({ inserted: false, route: 'trigger' });
    await advance(2 * SEC);
    expect(decisionRequests()[0]?.ids).toEqual(['done.m1']);
    expect(point(raised.messageId)).toMatchObject({ signal: 'at', decision: 'called' });
    expect(env.runner.calls).toHaveLength(1);
    expect(env.runner.calls[0]?.triggers.map((t) => t.reason)).toEqual(['at']);
  });

  it('answers a message as an @ when its @ copy arrives while its request is in flight', async () => {
    setup({
      decision: { latencyMs: SEC, rules: [rule('to.self.m1', 0.1), rule(/^done\./, 0.9)] },
    });
    const plain = chat('你好呀');
    env.gateway.ingest(plain);
    await advance(2500);
    const raised = env.gateway.ingest(atCopy(plain));
    expect(raised.route).toBe('trigger');
    await advance(500);
    expect(decisionRequests()[0]?.ids).toContain('to.self.m1');
    const p = point(raised.messageId);
    expect(p).toMatchObject({ signal: 'at', decision: 'called' });
    // The sender finished with the copy that arrived at 2.5 s.
    await advance(SEC + 499);
    expect(env.runner.calls).toHaveLength(0);
    await advance(1);
    expect(env.runner.calls).toHaveLength(1);
    expect(env.runner.calls[0]?.triggers).toEqual([
      expect.objectContaining({ reason: 'at', pointId: p.id }),
    ]);
    expect(decisionRequests()).toHaveLength(1);
  });

  it('answers a judged message once its @ copy arrives, without judging it again', async () => {
    setup({ decision: {} });
    const plain = chat('你好呀');
    const first = env.gateway.ingest(plain);
    await advance(3 * SEC);
    const judged = point(first.messageId);
    expect(judged.decision).toBe('silent');
    expect(env.gateway.ingest(atCopy(plain)).route).toBe('trigger');
    expect(point(first.messageId)).toMatchObject({
      id: judged.id,
      signal: 'at',
      decision: 'called',
    });
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    const call = env.runner.calls[0];
    expect(call?.triggers).toEqual([expect.objectContaining({ reason: 'at', pointId: judged.id })]);
    expect(point(first.messageId).turnId).toBe(call?.turnId);
    expect(decisionRequests()).toHaveLength(1);
  });
});

describe('Gateway recovery with judgment', () => {
  it('delivers a called point once after a restart', async () => {
    setup({ decision: { rules: [rule('to.self.m1', 0.95), rule('done.m1', 0.1)] } });
    const res = env.gateway.ingest(chat('你觉得呢'));
    // Called at 2 s; the sender is not done, so the turn would wait until 15 s.
    await advance(3 * SEC);
    expect(point(res.messageId)).toMatchObject({ decision: 'called', turnId: null });
    await env.gateway.stop();

    const gateway = restart();
    gateway.recoverOnStart();
    expect(gateway.getState(env.entityId)).toEqual({
      phase: 'waiting',
      pendingTriggerIds: [res.messageId],
      judging: false,

      chimeMessageId: null,
      retrying: false,
    });
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    const call = env.runner.calls[0];
    const p = point(res.messageId);
    expect(call?.triggers).toEqual([expect.objectContaining({ reason: 'wake', pointId: p.id })]);
    expect(p.turnId).toBe(call?.turnId);

    await env.gateway.stop();
    restart().recoverOnStart();
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(decisionRequests()).toHaveLength(1);
  });

  it('delivers a called point after a restart without a usable decision step', async () => {
    setup({ decision: { rules: [rule('to.self.m1', 0.95), rule('done.m1', 0.1)] } });
    const res = env.gateway.ingest(chat('你觉得呢'));
    await advance(3 * SEC);
    expect(point(res.messageId)).toMatchObject({ decision: 'called', turnId: null });
    await env.gateway.stop();

    const unusable = createFakeDecisionClient({ configured: false });
    env.judgment = newJudgment(env, unusable);
    const gateway = restart();
    gateway.recoverOnStart();
    expect(gateway.getState(env.entityId)).toEqual({
      phase: 'waiting',
      pendingTriggerIds: [res.messageId],
      judging: false,

      chimeMessageId: null,
      retrying: false,
    });
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    const p = point(res.messageId);
    expect(env.runner.calls[0]?.triggers).toEqual([
      expect.objectContaining({ reason: 'wake', pointId: p.id }),
    ]);
    expect(p.turnId).toBe(env.runner.calls[0]?.turnId);
    expect(unusable.requests).toHaveLength(0);
  });

  it('judges a stored message that was never judged, without a chime question', async () => {
    setup({ decision: {} });
    await env.gateway.stop();
    const res = env.gateway.ingest(chat('还没判断'));
    expect(res.route).toBe('context');
    const gateway = restart();
    gateway.recoverOnStart();
    expect(gateway.getState(env.entityId).judging).toBe(true);
    await advance(2 * SEC);
    expect(decisionRequests()).toHaveLength(1);
    expect(decisionRequests()[0]?.ids.filter((id) => id.startsWith('chime.'))).toEqual([]);
    expect(point(res.messageId).decision).toBe('silent');
  });

  it('marks chime waits a restart cut short as interrupted', async () => {
    setup({ decision: {} });
    const res = env.gateway.ingest(chat('随便'));
    await advance(3 * SEC);
    env.logs.updatePoint(point(res.messageId).id, { decision: 'chime' }, env.clock.now());
    await env.gateway.stop();
    restart().recoverOnStart();
    expect(point(res.messageId).chimeEnd).toBe('interrupted');
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(0);
  });

  it('routes a stored message as if it had just arrived', async () => {
    setup({ decision: { rules: [rule(/^done\./, 0.9)] } });
    await env.gateway.stop();
    const res = env.gateway.ingest(at('小助手'));
    expect(res.route).toBe('context');
    const gateway = restart();
    expect(gateway.routeStored(res.messageId)).toBe('trigger');
    await advance(3 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(decisionRequests()).toHaveLength(1);
  });
});
const STILL_HIGH = [0, 0, 1];

function chimeDetail(messageId: string): ChimeDetail {
  const json = point(messageId).chimeDetailJson;
  if (json === null) throw new Error(`no chime detail for ${messageId}`);
  return JSON.parse(json) as ChimeDetail;
}

describe('Gateway chime wait', () => {
  it('speaks after a pause of 2 × (1 + 0.9 × (1 − excess)) cadences with the 插话 note', async () => {
    setup({ decision: { rules: [scoreRule('chime.m1', [0.1, 0.9, 0, 0])] } });
    const t0 = env.clock.now();
    const res = env.gateway.ingest(chat('今天好热'));
    await advance(2 * SEC);
    expect(decisionRequests()[0]?.ids).toContain('chime.m1');
    expect(env.gateway.getState(env.entityId)).toEqual({
      phase: 'chime',
      pendingTriggerIds: [],
      judging: false,
      chimeMessageId: res.messageId,
      retrying: false,
    });
    expect(point(res.messageId)).toMatchObject({ decision: 'chime', chimeEnd: null });
    const detail = chimeDetail(res.messageId);
    expect(detail.excess).toBeCloseTo(5 / 7, 6);
    // Nobody in the group has a cadence yet, so the default 10 s applies.
    const pause = 2 * (1 + 0.9 * (1 - detail.excess)) * 10 * SEC;
    expect(detail).toEqual({
      score: 0.9,
      effective: expect.closeTo(0.65, 6),
      excess: detail.excess,
      pauseMs: expect.closeTo(pause, 3),
      stills: [],
      newMessages: 0,
      endedAt: null,
    });

    await env.clock.advanceTo(t0 + Math.floor(pause));
    await flush();
    expect(env.runner.calls).toHaveLength(0);
    await advance(1);
    expect(env.runner.calls).toHaveLength(1);
    const call = env.runner.calls[0];
    const p = point(res.messageId);
    expect(call?.triggers).toEqual([
      expect.objectContaining({ messageId: res.messageId, reason: 'chime', pointId: p.id }),
    ]);
    expect(call?.triggerType).toBe('chime');
    expect(call?.turnNote).toBe(`<turn_note>${TURN_NOTES.chime}</turn_note>`);
    expect(p).toMatchObject({ chimeEnd: 'spoke', chimeStillScore: null, turnId: call?.turnId });
    // Timers fire on whole milliseconds, as real ones do.
    expect(chimeDetail(res.messageId).endedAt).toBe(t0 + Math.ceil(pause));
  });

  it('restarts the pause from each new message with its sender’s cadence and keeps the newest still', async () => {
    setup({ decision: { rules: [scoreRule('chime.m9', CHIME_FULL)] } });
    // 小蓝 writes every 8 s and 小绿 every 4 s: their personal cadences.
    for (let i = 0; i < 4; i++) {
      env.gateway.ingest(chat(`蓝 ${i}`, B));
      await advance(8 * SEC);
    }
    for (let i = 0; i < 4; i++) {
      env.gateway.ingest(chat(`绿 ${i}`, C));
      await advance(4 * SEC);
    }
    await advance(30 * SEC);
    env.decision?.rules.push(scoreRule('still.m9', STILL_LOW));
    const t = env.clock.now();
    const res = env.gateway.ingest(chat('这个我知道', B));
    await advance(2 * SEC);
    expect(chimeDetail(res.messageId).pauseMs).toBe(16 * SEC);

    await advance(8 * SEC);
    env.gateway.ingest(chat('是吗', C));
    await advance(2 * SEC);
    expect(decisionRequests().at(-1)?.ids).toContain('still.m9');
    // 小蓝's pause would end at t + 16 s; 小绿's message moved it to t + 10 s + 2 × 4 s.
    await env.clock.advanceTo(t + 16 * SEC);
    await flush();
    expect(env.gateway.getState(env.entityId).phase).toBe('chime');
    // The first matching rule answers.
    env.decision?.rules.unshift(scoreRule('still.m9', STILL_HIGH));
    env.gateway.ingest(chat('对', C));
    await env.clock.advanceTo(t + 24 * SEC - 1);
    await flush();
    expect(env.runner.calls).toHaveLength(0);
    await advance(1);
    expect(env.runner.calls).toHaveLength(1);
    // A low still in the middle does not end the wait; the newest one decides.
    const p = point(res.messageId);
    expect(p).toMatchObject({ chimeEnd: 'spoke', chimeStillScore: 1 });
    const detail = chimeDetail(res.messageId);
    expect(detail.stills.map((s) => [s.score, s.at - t])).toEqual([
      [0, 12 * SEC],
      [1, 18 * SEC],
    ]);
    expect(detail.newMessages).toBe(2);
  });

  it('abandons on a low last still and records it', async () => {
    setup({
      decision: { rules: [scoreRule('chime.m1', CHIME_FULL), scoreRule('still.m1', STILL_LOW)] },
    });
    const t0 = env.clock.now();
    const res = env.gateway.ingest(chat('今天好热'));
    await advance(5 * SEC);
    const reply = env.gateway.ingest(chat('嗯', B));
    await env.clock.advanceTo(t0 + 25 * SEC - 1);
    await flush();
    expect(env.gateway.getState(env.entityId).phase).toBe('chime');
    await advance(1);
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
    expect(point(res.messageId)).toMatchObject({ chimeEnd: 'abandoned', chimeStillScore: 0 });
    expect(chimeDetail(res.messageId)).toMatchObject({
      stills: [{ logId: point(reply.messageId).logId, score: 0, at: t0 + 7 * SEC }],
      newMessages: 1,
      endedAt: t0 + 25 * SEC,
    });
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(0);
  });

  it('abandons when the chime message left the rows a judgment shows', async () => {
    setup({ decision: { rules: [scoreRule('chime.m1', CHIME_FULL)] } });
    const t0 = env.clock.now();
    const res = env.gateway.ingest(chat('今天好热'));
    await advance(5 * SEC);
    // Bot rows are never judged, so they neither restart the pause nor bring a still.
    const bot: Partial<InboundMessageEvent> = { platformUserId: 'BOT_X', isBotPlatform: true };
    for (let i = 0; i < 10; i++)
      expect(env.gateway.ingest(chat(`广告 ${i}`, bot)).route).toBe('context');
    await env.clock.advanceTo(t0 + 20 * SEC);
    await flush();
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
    expect(point(res.messageId)).toMatchObject({ chimeEnd: 'abandoned', chimeStillScore: null });
    expect(chimeDetail(res.messageId).newMessages).toBe(0);
    expect(env.runner.calls).toHaveLength(0);
  });

  it('ends the wait once chimeWithinMessages messages came', async () => {
    setup({
      decision: { rules: [scoreRule('chime.m1', CHIME_FULL), scoreRule('still.m1', STILL_HIGH)] },
    });
    const t0 = env.clock.now();
    env.gateway.ingest(chat('今天好热'));
    await advance(3 * SEC);
    for (let i = 0; i < 6; i++) {
      env.gateway.ingest(chat(`接龙 ${i}`, B));
      await advance(100);
    }
    await env.clock.advanceTo(t0 + 5 * SEC - 1);
    await flush();
    expect(env.runner.calls).toHaveLength(0);
    await advance(1);
    expect(env.runner.calls).toHaveLength(1);
    expect(env.runner.calls[0]?.triggerType).toBe('chime');
  });

  it('speaks at the max wait while the group keeps talking', async () => {
    setup({
      judgment: { chimeWithinMessages: 100 },
      decision: { rules: [scoreRule('chime.m1', CHIME_FULL), scoreRule('still.m1', STILL_HIGH)] },
    });
    const t0 = env.clock.now();
    const res = env.gateway.ingest(chat('今天好热'));
    // Each message restarts the pause before it ends; seven of them keep the chime in view.
    for (let i = 1; i <= 7; i++) {
      await env.clock.advanceTo(t0 + i * 15 * SEC);
      env.gateway.ingest(chat(`聊 ${i}`, B));
    }
    await env.clock.advanceTo(t0 + 120 * SEC - 1);
    await flush();
    expect(env.runner.calls).toHaveLength(0);
    await advance(1);
    expect(env.runner.calls).toHaveLength(1);
    expect(env.runner.calls[0]?.triggerType).toBe('chime');
    expect(chimeDetail(res.messageId)).toMatchObject({ newMessages: 7, endedAt: t0 + 120 * SEC });
  });

  it('speaks at the max wait while the decision step hangs', async () => {
    setup({ decision: { rules: [scoreRule('chime.m1', CHIME_FULL)] } });
    const t0 = env.clock.now();
    const res = env.gateway.ingest(chat('今天好热'));
    await advance(5 * SEC);
    env.decision?.hangNext();
    env.gateway.ingest(chat('嗯', B));
    // The pause ends at 20 s, but the message before it is still being judged.
    await env.clock.advanceTo(t0 + 120 * SEC - 1);
    await flush();
    expect(env.gateway.getState(env.entityId)).toMatchObject({ phase: 'chime', judging: true });
    expect(env.runner.calls).toHaveLength(0);
    await advance(1);
    expect(env.runner.calls).toHaveLength(1);
    expect(point(res.messageId)).toMatchObject({ chimeEnd: 'spoke', chimeStillScore: null });
  });

  it('joins the batch of an @ that arrives during the wait, without the 插话 note', async () => {
    setup({
      decision: { rules: [scoreRule('chime.m1', CHIME_FULL), rule('done.m2', 0.9)] },
    });
    const t0 = env.clock.now();
    const res = env.gateway.ingest(chat('今天好热'));
    await advance(5 * SEC);
    const asked = env.gateway.ingest(at('小助手你觉得呢', B));
    expect(env.gateway.getState(env.entityId)).toEqual({
      phase: 'waiting',
      pendingTriggerIds: [res.messageId, asked.messageId],
      judging: true,
      chimeMessageId: null,
      retrying: false,
    });
    expect(point(res.messageId).chimeEnd).toBe('upgraded');
    // waitMax and waitMin run from the @, not from the older chime.
    await env.clock.advanceTo(t0 + 7 * SEC - 1);
    await flush();
    expect(env.runner.calls).toHaveLength(0);
    await advance(1);
    expect(env.runner.calls).toHaveLength(1);
    const call = env.runner.calls[0];
    expect(call?.triggers.map((t) => t.reason)).toEqual(['chime', 'at']);
    expect(call?.triggerType).toBe('addressed');
    expect(call?.turnNote).toBe(`<turn_note>${TURN_NOTES.at}</turn_note>`);
    expect(replyTarget(call)).toBe('m1,m2');
    expect(point(res.messageId)).toMatchObject({ chimeEnd: 'upgraded', turnId: call?.turnId });
  });

  it('cancels the wait on reset', async () => {
    setup({ decision: { rules: [scoreRule('chime.m1', CHIME_FULL)] } });
    const res = env.gateway.ingest(chat('今天好热'));
    await advance(3 * SEC);
    expect(env.gateway.getState(env.entityId).phase).toBe('chime');
    await env.gateway.resetEntity(env.entityId);
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
    expect(point(res.messageId).chimeEnd).toBe('cancelled');
    await advance(180 * SEC);
    expect(env.runner.calls).toHaveLength(0);
  });

  it('counts the messages of a request that threw and restarts the pause from them, keeping the still', async () => {
    setup({
      decision: { rules: [scoreRule('chime.m1', CHIME_FULL), scoreRule('still.m1', STILL_HIGH)] },
    });
    const t0 = env.clock.now();
    const res = env.gateway.ingest(chat('今天好热'));
    await advance(3 * SEC);
    // Judged at 5 s with a still; 小蓝 has no cadence, so the pause runs to 3 s + 20 s.
    env.gateway.ingest(chat('嗯', B));
    await advance(3 * SEC);
    env.decision?.failNext(new Error('boom'));
    env.gateway.ingest(chat('是吗', C));
    await advance(3 * SEC);
    expect(alertCodes()).toEqual(['GATEWAY_JUDGMENT_FAILED']);
    // The request at 8 s threw: the pause restarts from 6 s with the cadence it had.
    await env.clock.advanceTo(t0 + 26 * SEC - 1);
    await flush();
    expect(env.gateway.getState(env.entityId).phase).toBe('chime');
    expect(env.runner.calls).toHaveLength(0);
    await advance(1);
    expect(env.runner.calls).toHaveLength(1);
    expect(point(res.messageId)).toMatchObject({ chimeEnd: 'spoke', chimeStillScore: 1 });
    expect(chimeDetail(res.messageId)).toMatchObject({
      stills: [{ score: 1, at: t0 + 5 * SEC }],
      newMessages: 2,
      endedAt: t0 + 26 * SEC,
    });
  });

  it('supersedes a chosen chime when an @ arrived while its request was in flight', async () => {
    setup({
      decision: {
        latencyMs: 3 * SEC,
        rules: [scoreRule('chime.m1', CHIME_FULL), rule('done.m2', 0.9)],
      },
    });
    const t0 = env.clock.now();
    const chimed = env.gateway.ingest(chat('今天好热'));
    await advance(3 * SEC);
    const asked = env.gateway.ingest(at('小助手在吗', B));
    await advance(2 * SEC);
    expect(decisionRequests()[0]?.ids).toContain('chime.m1');
    expect(point(chimed.messageId)).toMatchObject({ decision: 'chime', chimeEnd: 'superseded' });
    expect(env.gateway.getState(env.entityId)).toMatchObject({
      phase: 'waiting',
      pendingTriggerIds: [asked.messageId],
      chimeMessageId: null,
    });

    // The @ is judged at 5 s and answered once its verdict lands at 8 s.
    await env.clock.advanceTo(t0 + 8 * SEC - 1);
    await flush();
    expect(env.runner.calls).toHaveLength(0);
    await advance(1);
    expect(env.runner.calls).toHaveLength(1);
    const call = env.runner.calls[0];
    expect(call?.triggers.map((t) => [t.messageId, t.reason])).toEqual([[asked.messageId, 'at']]);
    expect(call?.turnNote).toBe(`<turn_note>${TURN_NOTES.at}</turn_note>`);
    expect(point(chimed.messageId)).toMatchObject({ chimeEnd: 'superseded', turnId: null });
  });

  it('ends a spoken chime cancelled when a reset stops its turn before the cursor write', async () => {
    setup({ decision: { rules: [scoreRule('chime.m1', CHIME_FULL)] } });
    const t0 = env.clock.now();
    const res = env.gateway.ingest(chat('今天好热'));
    env.runner.prepareGate = deferred<void>();
    await env.clock.advanceTo(t0 + 20 * SEC);
    await flush();
    expect(env.runner.prepared).toHaveLength(1);
    expect(point(res.messageId).chimeEnd).toBeNull();

    const reset = env.gateway.resetEntity(env.entityId);
    env.runner.prepareGate.resolve();
    env.runner.prepareGate = null;
    await reset;
    expect(env.runner.calls).toHaveLength(0);
    expect(point(res.messageId).chimeEnd).toBe('cancelled');
  });

  it('ends a spoken chime cancelled when a reset aborts its turn before the stream starts', async () => {
    setup({ decision: { rules: [scoreRule('chime.m1', CHIME_FULL)] } });
    env.runner.holdTurns = true;
    env.runner.deferStart = true;
    const t0 = env.clock.now();
    const res = env.gateway.ingest(chat('今天好热'));
    await env.clock.advanceTo(t0 + 20 * SEC);
    await flush();
    expect(env.runner.calls).toHaveLength(1);
    expect(point(res.messageId).chimeEnd).toBe('spoke');

    await env.gateway.resetEntity(env.entityId);
    expect(env.runner.log).toEqual([
      `run:${env.entityId}`,
      `abort:${env.entityId}`,
      `end:${env.entityId}:not_started`,
      `reset:${env.entityId}`,
    ]);
    expect(point(res.messageId).chimeEnd).toBe('cancelled');
  });

  it('ends a spoken chime abandoned when its turn never starts before it is too old', async () => {
    setup({
      decision: { rules: [scoreRule('chime.m1', CHIME_FULL)] },
      gateway: { notStartedRetrySec: 30, triggerMaxAgeSec: 40 },
    });
    env.runner.outcomes = ['not_started'];
    const t0 = env.clock.now();
    const res = env.gateway.ingest(chat('今天好热'));
    await env.clock.advanceTo(t0 + 20 * SEC);
    await flush();
    expect(env.runner.calls).toHaveLength(1);
    // The retry writes it again once it starts.
    expect(point(res.messageId).chimeEnd).toBeNull();

    await advance(30 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(alertCodes()).toEqual(['GATEWAY_RETRY_EXPIRED']);
    expect(point(res.messageId).chimeEnd).toBe('abandoned');
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
  });

  it('ends a spoken chime cancelled when a reset drops its retry', async () => {
    setup({ decision: { rules: [scoreRule('chime.m1', CHIME_FULL)] } });
    env.runner.outcomes = ['not_started'];
    const t0 = env.clock.now();
    const res = env.gateway.ingest(chat('今天好热'));
    await env.clock.advanceTo(t0 + 20 * SEC);
    await flush();
    expect(env.gateway.getState(env.entityId).pendingTriggerIds).toEqual([res.messageId]);
    expect(point(res.messageId).chimeEnd).toBeNull();

    await env.gateway.resetEntity(env.entityId);
    expect(point(res.messageId).chimeEnd).toBe('cancelled');
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(1);
  });

  it('ends a spoken chime abandoned when its retry finds the judgment config invalid', async () => {
    setup({ decision: { rules: [scoreRule('chime.m1', CHIME_FULL)] } });
    env.runner.outcomes = ['not_started'];
    const t0 = env.clock.now();
    const res = env.gateway.ingest(chat('今天好热'));
    await env.clock.advanceTo(t0 + 20 * SEC);
    await flush();
    expect(point(res.messageId).chimeEnd).toBeNull();

    env.handle.db
      .update(personas)
      .set({ judgmentConfigJson: JSON.stringify({ waitMinSec: 'soon' }) })
      .where(eq(personas.id, env.personaId))
      .run();
    await advance(30 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(alertCodes()).toEqual(['GATEWAY_JUDGMENT_CONFIG_INVALID']);
    expect(point(res.messageId).chimeEnd).toBe('abandoned');
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
  });
});

describe('Gateway pre_reply', () => {
  function modelOptions(value: Partial<ModelGroupOptions>): void {
    env.handle.db
      .update(modelGroups)
      .set({ optionsJson: JSON.stringify(value) })
      .where(eq(modelGroups.id, env.modelGroupId))
      .run();
  }

  const preReplyRequests = () =>
    decisionRequests().filter((r) => r.ids.includes('lookup') || r.ids.includes('think'));

  it('sends no request when no question applies', async () => {
    setup({ decision: {} });
    // One level is no choice, and without a web_search tool there is nothing to look up.
    modelOptions({ thinkingChoiceLevels: ['high'] });
    env.runner.thinkingSupported = true;
    const { dm } = dmEntity();
    env.gateway.ingest(dm('你好'));
    await advance(0);
    const call = env.runner.calls[0];
    expect(env.runner.calls).toHaveLength(1);
    expect(call?.thinkingLevel).toBeNull();
    expect(call?.thinkingFloor).toBeNull();
    expect(call?.turnNote).not.toContain(LOOKUP_NOTES.tool);
    expect(decisionRequests()).toHaveLength(0);
    expect(logsOfTurn(env.handle, call?.turnId ?? '')).toEqual([]);
  });

  it('gives the turn the chosen thinking level and the lookup line, asked again every turn', async () => {
    setup({
      decision: {
        rules: [
          rule('lookup', 0.9),
          { match: 'think', answer: choiceAnswer('high') },
          rule(/^done\./, 0.9),
        ],
      },
    });
    modelOptions({ thinkingChoiceLevels: ['low', 'high'] });
    env.runner.toolNames = new Set(['web_search']);
    env.runner.thinkingSupported = true;
    env.gateway.ingest(at('显卡驱动最新版本是多少'));
    await advance(10 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    const first = env.runner.calls[0];
    expect(first?.thinkingLevel).toBe('high');
    expect(first?.turnNote).toContain(LOOKUP_NOTES.tool);
    // The model group's lookupThinkingFloor, 'high' by default.
    expect(first?.thinkingFloor).toBe('high');
    const [asked] = preReplyRequests();
    expect(asked?.ids).toEqual(['lookup', 'think']);
    expect(asked?.inputText).toContain('我要回复的消息：m1。');
    expect(logsOfTurn(env.handle, first?.turnId ?? '')).toMatchObject([
      {
        stage: 'pre_reply',
        status: 'ok',
        decision: { lookupHint: true, thinkingLevel: 'high', recallIds: [], coveredIds: [] },
      },
    ]);

    env.decision?.rules.splice(0, 2, rule('lookup', 0.1), {
      match: 'think',
      answer: choiceAnswer('low'),
    });
    env.gateway.ingest(at('谢谢'));
    await advance(10 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(preReplyRequests()).toHaveLength(2);
    expect(env.runner.calls[1]?.thinkingLevel).toBe('low');
    expect(env.runner.calls[1]?.turnNote).not.toContain(LOOKUP_NOTES.tool);
    expect(env.runner.calls[1]?.thinkingFloor).toBeNull();
  });

  it('takes the lookup floor from the model group, and none when it sets none', async () => {
    setup({ decision: { rules: [rule('lookup', 0.9)] } });
    env.runner.toolNames = new Set(['web_search']);
    const { dm } = dmEntity();
    modelOptions({ lookupThinkingFloor: 'medium' });
    env.gateway.ingest(dm('帮我查一下'));
    await advance(0);
    expect(env.runner.calls[0]?.thinkingFloor).toBe('medium');

    modelOptions({ lookupThinkingFloor: null });
    env.gateway.ingest(dm('再查一下'));
    await advance(0);
    expect(env.runner.calls).toHaveLength(2);
    expect(env.runner.calls[1]?.turnNote).toContain(LOOKUP_NOTES.tool);
    expect(env.runner.calls[1]?.thinkingFloor).toBeNull();
  });

  it('runs the turn without a hint when the request fails, and asks again next turn', async () => {
    setup({ decision: { rules: [rule('lookup', 0.9)] } });
    env.runner.toolNames = new Set(['web_search']);
    const { dm } = dmEntity();
    env.decision?.failNext();
    env.gateway.ingest(dm('帮我查一下'));
    await advance(0);
    const first = env.runner.calls[0];
    expect(env.runner.calls).toHaveLength(1);
    expect(first?.thinkingLevel).toBeNull();
    expect(first?.turnNote).not.toContain(LOOKUP_NOTES.tool);
    expect(logsOfTurn(env.handle, first?.turnId ?? '')).toMatchObject([
      { stage: 'pre_reply', status: 'failed' },
    ]);
    expect(alertCodes()).toEqual(['JUDGMENT_UNAVAILABLE']);

    env.gateway.ingest(dm('再查一下'));
    await advance(0);
    expect(env.runner.calls).toHaveLength(2);
    expect(env.runner.calls[1]?.turnNote).toContain(LOOKUP_NOTES.tool);
  });

  it('runs the turn without a hint and alerts when pre_reply throws', async () => {
    setup({ decision: { rules: [rule('lookup', 0.9)] } });
    env.runner.toolNames = new Set(['web_search']);
    const { dm } = dmEntity();
    env.decision?.failNext(new Error('malformed answer'));
    env.gateway.ingest(dm('帮我查一下'));
    await advance(0);
    expect(env.runner.calls).toHaveLength(1);
    expect(env.runner.calls[0]?.turnNote).not.toContain(LOOKUP_NOTES.tool);
    expect(alertCodes()).toEqual(['GATEWAY_PRE_REPLY_FAILED']);
  });

  it('aborts the request when the entity is reset and starts no turn', async () => {
    setup({ decision: { rules: [rule('lookup', 0.9)] } });
    env.runner.toolNames = new Set(['web_search']);
    const { entityId, dm } = dmEntity();
    env.decision?.hangNext();
    const res = env.gateway.ingest(dm('帮我查一下'));
    await advance(0);
    expect(preReplyRequests()).toHaveLength(1);
    await env.gateway.resetEntity(entityId);
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(0);
    expect(alertCodes()).toEqual([]);
    expect(cursor(entityId)).toBe(res.seq);
  });

  it('steers a message that arrives during pre_reply with the next steer, keeping the lookup line', async () => {
    setup({ decision: { latencyMs: 5 * SEC, rules: [rule('lookup', 0.9)] } });
    env.runner.toolNames = new Set(['web_search']);
    const { entityId, dm } = dmEntity();
    env.runner.holdTurns = true;
    env.runner.deferStart = true;
    env.runner.steerDispositions = ['queued'];
    const first = env.gateway.ingest(dm('一'));
    await advance(SEC);
    const second = env.gateway.ingest(dm('二'));
    await advance(SEC);
    expect(env.runner.calls).toHaveLength(0);
    expect(env.runner.steers).toHaveLength(0);
    expect(cursor(entityId)).toBeNull();

    await advance(3 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(replyTarget(env.runner.calls[0])).toBe(`m${first.seq}`);
    expect(env.runner.steers).toHaveLength(1);
    expect(cursor(entityId)).toBe(first.seq);

    env.runner.start(entityId);
    const third = env.gateway.ingest(dm('三'));
    await advance(0);
    expect(env.runner.steers).toHaveLength(2);
    const steer = env.runner.steers[1]?.input;
    expect(steer?.toSeq).toBe(third.seq);
    expect(
      steer?.userMessage.endsWith(`<reply_target>m${second.seq},m${third.seq}</reply_target>`),
    ).toBe(true);
    expect(steer?.turnNote).toContain(LOOKUP_NOTES.tool);
    expect(cursor(entityId)).toBe(third.seq);
    expect(alertCodes()).not.toContain('GATEWAY_CURSOR_CONFLICT');
    // pre_reply is asked once per turn; a steered message is not asked about.
    expect(preReplyRequests()).toHaveLength(1);

    env.runner.holdTurns = false;
    env.runner.release(entityId);
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(1);
  });
});

describe('Gateway covered triggers', () => {
  const COVERED = rule(/^covered\./, 0.9);
  const CALLED = [rule(/^to\.self\./, 0.95), rule(/^done\./, 0.9)];

  const coveredRequests = () =>
    decisionRequests().filter((r) => r.ids.some((id) => id.startsWith('covered.')));

  it('starts no turn when her last message already answered the only trigger', async () => {
    setup({ decision: { rules: [COVERED, ...CALLED] } });
    ownMessage('这边要十二块');
    await advance(SEC);
    const res = env.gateway.ingest(chat('我家是七块钱一份'));
    await advance(10 * SEC);
    expect(coveredRequests().map((r) => r.ids)).toEqual([['covered.m2']]);
    expect(env.runner.calls).toHaveLength(0);
    const p = point(res.messageId);
    expect(p.decision).toBe('covered');
    expect(logsOfTurn(env.handle, p.turnId ?? '')).toMatchObject([
      { stage: 'pre_reply', decision: { coveredIds: [res.messageId] } },
    ]);
    expect(cursor(env.entityId)).toBeNull();
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);

    // Neither a restart nor the next turn raises it again; the next turn shows it as context.
    await env.gateway.stop();
    const gateway = restart();
    gateway.recoverOnStart();
    await advance(10 * SEC);
    expect(env.runner.calls).toHaveLength(0);
    gateway.ingest(at('在吗'));
    await advance(10 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(replyTarget(env.runner.calls[0])).toBe('m3');
    expect(env.runner.calls[0]?.userMessage).toContain('我家是七块钱一份');
    expect(alertCodes()).toEqual([]);
  });

  it('answers only the triggers that are not covered', async () => {
    setup({ decision: { rules: [rule('covered.m2', 0.9), rule('covered.m3', 0.1), ...CALLED] } });
    ownMessage('这边要十二块');
    await advance(SEC);
    const a = env.gateway.ingest(chat('我家是七块钱一份'));
    const b = env.gateway.ingest(chat('那大阪呢', B));
    await advance(10 * SEC);
    expect(coveredRequests()).toHaveLength(1);
    expect(env.runner.calls).toHaveLength(1);
    const call = env.runner.calls[0];
    expect(replyTarget(call)).toBe('m3');
    expect(call?.userMessage).toContain('我家是七块钱一份');
    expect(point(a.messageId)).toMatchObject({ decision: 'covered', turnId: call?.turnId });
    expect(point(b.messageId)).toMatchObject({ decision: 'called', turnId: call?.turnId });
  });

  it('answers a message whose @ copy arrives while the question is asked', async () => {
    setup({ decision: { latencyMs: SEC, rules: [COVERED, ...CALLED] } });
    ownMessage('这边要十二块');
    await advance(SEC);
    const plain = chat('我家是七块钱一份');
    const res = env.gateway.ingest(plain);
    for (let i = 0; i < 20 && coveredRequests().length === 0; i += 1) await advance(500);
    expect(coveredRequests()).toHaveLength(1);
    env.gateway.ingest({ ...plain, isAtBot: true, eventType: 'GROUP_AT_MESSAGE_CREATE' });
    await advance(10 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(env.runner.calls[0]?.triggers.map((t) => t.reason)).toEqual(['at']);
    expect(point(res.messageId).decision).toBe('called');
  });

  it('puts the idle compaction back when no turn starts', async () => {
    setup({ decision: { rules: [COVERED, ...CALLED] } });
    const ttl = 300 * SEC;
    env.runner.idleCompactAfterMs = ttl;
    let endedAt = 0;
    env.runner.onRun = () => {
      ownMessage('这边要十二块');
      endedAt = env.clock.now();
    };
    env.gateway.ingest(at('多少钱'));
    await advance(5 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    env.gateway.ingest(chat('我家是七块钱一份'));
    await advance(10 * SEC);
    expect(coveredRequests()).toHaveLength(1);
    expect(env.runner.calls).toHaveLength(1);
    const compactions = () => env.runner.log.filter((l) => l.startsWith('compact:'));
    await advance(endedAt + ttl - 1 - env.clock.now());
    expect(compactions()).toEqual([]);
    await advance(1);
    expect(compactions()).toEqual([`compact:${env.entityId}`]);
  });
});
