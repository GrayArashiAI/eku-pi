import { encodeMentionToken } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { InboundMessageEvent } from '../adapters/platform.js';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import { MessageRepository } from '../db/messages.js';
import { alerts, entities, personas } from '../db/schema.js';
import {
  addEntity,
  advance,
  alertCodes,
  at,
  B,
  chat,
  cursor,
  decisionRequests,
  deferred,
  dmEntity,
  env,
  flush,
  IDLE,
  msgIds,
  newJudgment,
  point,
  replyTarget,
  restart,
  row,
  rule,
  SEC,
  setCursor,
  setup,
} from '../test-harness/gateway-harness.js';
import { computeTrigger, outranks, type TriggerFacts } from './trigger.js';
import { omittedNote, TURN_NOTES } from './turn-input.js';
import type { RunEntityTurnInput } from './types.js';

describe('trigger rule', () => {
  const base: TriggerFacts = {
    chatType: 'group',
    isAtBot: false,
    isReplyToBot: false,
    normalizedContent: '',
    senderIsBot: false,
    senderBotAllowAtReply: false,
  };
  const persona = { name: '小助手', aliases: ['Eku'] };
  const on = { enabled: true };

  it('ranks dm > at > reply > alias > none', () => {
    expect(outranks('dm', 'at')).toBe(true);
    expect(outranks('at', 'reply')).toBe(true);
    expect(outranks('reply', 'alias')).toBe(true);
    expect(outranks('alias', null)).toBe(true);
    expect(outranks(null, null)).toBe(false);
    expect(outranks('reply', 'reply')).toBe(false);
    expect(outranks('alias', 'reply')).toBe(false);
  });

  it('matches a name at the start, after leading mentions and whitespace, ignoring case', () => {
    const facts = (text: string) => ({ ...base, normalizedContent: text });
    expect(computeTrigger(facts('小助手在吗'), on, persona)).toBe('alias');
    expect(computeTrigger(facts('eku 在吗'), on, persona)).toBe('alias');
    expect(computeTrigger(facts(`${encodeMentionToken('usr_1')}　 小助手你看`), on, persona)).toBe(
      'alias',
    );
    expect(computeTrigger(facts('我觉得小助手说得对'), on, persona)).toBeNull();
  });

  it('applies the entity and bot-sender rules first', () => {
    const atFacts = { ...base, isAtBot: true };
    expect(computeTrigger(atFacts, undefined, persona)).toBeNull();
    expect(computeTrigger(atFacts, { enabled: false }, persona)).toBeNull();
    expect(computeTrigger({ ...atFacts, senderIsBot: true }, on, persona)).toBeNull();
    expect(
      computeTrigger({ ...atFacts, senderIsBot: true, senderBotAllowAtReply: true }, on, persona),
    ).toBe('at');
    expect(
      computeTrigger(
        { ...base, senderIsBot: true, senderBotAllowAtReply: true, normalizedContent: '小助手' },
        on,
        persona,
      ),
    ).toBeNull();
    expect(computeTrigger({ ...atFacts, chatType: 'dm' }, on, persona)).toBe('dm');
    expect(computeTrigger({ ...base, isReplyToBot: true }, on, persona)).toBe('reply');
  });
});

describe('Gateway scheduling', () => {
  it('answers three @-messages in one turn', async () => {
    setup();
    env.gateway.ingest(at('一'));
    await advance(SEC);
    env.gateway.ingest(at('二'));
    await advance(SEC);
    env.gateway.ingest(at('三'));
    await advance(2 * SEC - 1);
    expect(env.runner.calls).toHaveLength(0);
    await advance(1);
    expect(env.runner.calls).toHaveLength(1);
    expect(replyTarget(env.runner.calls[0])).toBe('m1,m2,m3');
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(1);
  });

  it('fires at waitMaxSec under a steady stream', async () => {
    setup({ judgment: { waitMinSec: 2, waitMaxSec: 5 } });
    env.gateway.ingest(at('开始'));
    for (let i = 0; i < 4; i++) {
      await advance(SEC);
      env.gateway.ingest(chat(`消息 ${i}`));
    }
    await advance(SEC - 1);
    expect(env.runner.calls).toHaveLength(0);
    await advance(1);
    expect(env.runner.calls).toHaveLength(1);
  });

  it('adds a second trigger while waiting, and keeps one entry for a message pushed twice', async () => {
    setup();
    const first = env.gateway.ingest(at('一'));
    await advance(SEC);
    const aliasEvent = chat('小助手你看');
    const second = env.gateway.ingest(aliasEvent);
    expect(row(second.messageId).triggerKind).toBe('alias');
    const again = env.gateway.ingest({ ...aliasEvent, isAtBot: true });
    expect(again.route).toBe('trigger');
    expect(env.gateway.getState(env.entityId)).toEqual({
      phase: 'waiting',
      pendingTriggerIds: [first.messageId, second.messageId],
      judging: false,

      chimeMessageId: null,
      retrying: false,
    });
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    const call = env.runner.calls[0];
    expect(replyTarget(call)).toBe('m1,m2');
    expect(call?.triggers.map((t) => [t.messageId, t.reason])).toEqual([
      [first.messageId, 'at'],
      [second.messageId, 'at'],
    ]);
    expect(call?.triggerType).toBe('addressed');
  });

  it('runs exactly one follow-up turn for triggers that arrive during a turn', async () => {
    setup();
    env.runner.holdTurns = true;
    env.gateway.ingest(at('一'));
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    env.gateway.ingest(at('二'));
    env.gateway.ingest(at('三'));
    expect(env.gateway.getState(env.entityId)).toMatchObject({ phase: 'running' });
    expect(env.gateway.getState(env.entityId).pendingTriggerIds).toHaveLength(2);

    env.runner.release(env.entityId);
    await flush();
    expect(env.gateway.getState(env.entityId).phase).toBe('waiting');
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(replyTarget(env.runner.calls[1])).toBe('m2,m3');
    env.runner.release(env.entityId);
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
  });

  it('does not resend earlier messages and keeps message ids stable', async () => {
    setup();
    const repo = new MessageRepository(env.handle);
    env.gateway.ingest(chat('早'));
    env.gateway.ingest(chat('早上好'));
    env.gateway.ingest(at('小助手今天吃什么'));
    env.runner.onRun = () => {
      if (env.runner.calls.length !== 1) return;
      // The bot's own reply, as send_message stores it.
      repo.insertMessage(
        {
          id: newId('msg'),
          groupId: env.groupId,
          accountId: env.accountId,
          platformMsgId: 'out_1',
          msgIdx: 'OUT_1',
          direction: 'out',
          normalizedContent: '吃面',
          createdAt: env.clock.now(),
        },
        [],
      );
    };
    await advance(2 * SEC);
    const turn1 = env.runner.calls[0];
    expect(turn1?.delivered).toEqual({ fromSeq: 1, toSeq: 3 });
    expect(turn1?.viewMaxSeq).toBe(3);
    expect(turn1?.userMessage).toMatch(
      /^<context>\n<msg id="m1"[^\n]*\n<msg id="m2"[^\n]*\n<\/context>\n<chat now="[^"]+">\n<msg id="m3"/,
    );

    env.gateway.ingest(at('那晚饭呢'));
    await advance(2 * SEC);
    const turn2 = env.runner.calls[1];
    expect(msgIds(turn2)).toEqual(['m5']);
    expect(turn2?.userMessage).not.toContain('<context>');
    expect(turn2?.delivered).toEqual({ fromSeq: 5, toSeq: 5 });
    expect(turn2?.viewMaxSeq).toBe(5);
    expect(replyTarget(turn2)).toBe('m5');
  });

  it('delivers at most initialContextMessages rows on the first turn, own messages included', async () => {
    setup({ gateway: { initialContextMessages: 5 } });
    for (let i = 1; i <= 6; i++) env.gateway.ingest(chat(`消息 ${i}`));
    new MessageRepository(env.handle).insertMessage(
      {
        id: newId('msg'),
        groupId: env.groupId,
        accountId: env.accountId,
        platformMsgId: 'out_1',
        direction: 'out',
        normalizedContent: '我之前说的',
        createdAt: env.clock.now(),
      },
      [],
    );
    env.gateway.ingest(at('小助手'));
    await advance(2 * SEC);
    const call = env.runner.calls[0];
    expect(msgIds(call)).toEqual(['m4', 'm5', 'm6', 'm7', 'm8']);
    expect(call?.userMessage).toContain('<msg id="m7" time="2026-12-18 16:00" from="我" uid="u0">');
    expect(call?.turnNote).toBe(`<turn_note>${TURN_NOTES.at}</turn_note>`);
    expect(cursor()).toBe(8);
  });

  it('builds the batch like a first turn when the runner restarted the session', async () => {
    setup({ gateway: { initialContextMessages: 5 } });
    for (let i = 1; i <= 6; i++) env.gateway.ingest(chat(`消息 ${i}`));
    new MessageRepository(env.handle).insertMessage(
      {
        id: newId('msg'),
        groupId: env.groupId,
        accountId: env.accountId,
        platformMsgId: 'out_1',
        direction: 'out',
        normalizedContent: '我之前说的',
        createdAt: env.clock.now(),
      },
      [],
    );
    // Everything so far went to the old session.
    setCursor(7);
    env.runner.restarted = true;
    env.gateway.ingest(at('小助手'));
    await advance(2 * SEC);
    expect(env.runner.prepared).toEqual([env.entityId]);
    const call = env.runner.calls[0];
    expect(msgIds(call)).toEqual(['m4', 'm5', 'm6', 'm7', 'm8']);
    expect(call?.userMessage).toContain('<msg id="m7" time="2026-12-18 16:00" from="我" uid="u0">');
    expect(call?.turnNote).toBe(`<turn_note>${TURN_NOTES.at}</turn_note>`);
    expect(replyTarget(call)).toBe('m8');
    expect(cursor()).toBe(8);

    env.runner.restarted = false;
    env.gateway.ingest(at('还在吗'));
    await advance(2 * SEC);
    expect(msgIds(env.runner.calls[1])).toEqual(['m9']);
  });

  it('names her habits from her last messages in the turn note', async () => {
    setup({ gateway: { habitWindow: 4 } });
    env.handle.db
      .update(personas)
      .set({ capabilitiesJson: JSON.stringify({ habitRepeats: 3, habitLongChars: 0 }) })
      .run();
    setCursor(0);
    const repo = new MessageRepository(env.handle);
    for (const text of ['诶这个好ww', '那我也去', '诶真的吗ww', '诶好耶ww']) {
      repo.insertMessage(
        {
          id: newId('msg'),
          groupId: env.groupId,
          accountId: env.accountId,
          platformMsgId: null,
          direction: 'out',
          normalizedContent: text,
          createdAt: env.clock.now(),
        },
        [],
      );
    }
    setCursor(4);
    env.gateway.ingest(at('小助手'));
    await advance(2 * SEC);
    expect(env.runner.calls[0]?.turnNote).toBe(
      `<turn_note>${TURN_NOTES.at}\n【少用】开头「诶」，结尾「ww」</turn_note>`,
    );
  });

  it('notes omitted messages in the turn note when more than maxDeliveredMessages are pending', async () => {
    setup({ gateway: { maxDeliveredMessages: 3 } });
    setCursor(0);
    for (let i = 1; i <= 5; i++) env.gateway.ingest(chat(`消息 ${i}`));
    env.gateway.ingest(at('小助手'));
    await advance(2 * SEC);
    const call = env.runner.calls[0];
    expect(msgIds(call)).toEqual(['m4', 'm5', 'm6']);
    expect(call?.turnNote).toBe(`<turn_note>${TURN_NOTES.at}\n${omittedNote(3)}</turn_note>`);
    expect(call?.userMessage).not.toContain('<turn_note>');
  });

  it('still delivers triggers that fall outside the newest-N window', async () => {
    setup();
    setCursor(0);
    env.gateway.ingest(chat('开头'));
    env.gateway.ingest(at('第一个问题'));
    for (let i = 0; i < 150; i++) env.gateway.ingest(chat(`刷屏 ${i}`));
    env.gateway.ingest(at('第二个问题'));
    await advance(2 * SEC);
    const call = env.runner.calls[0];
    expect(replyTarget(call)).toBe('m2,m153');
    const ids = msgIds(call);
    expect(ids).toHaveLength(101);
    expect(ids[0]).toBe('m2');
    expect(ids[1]).toBe('m54');
    for (const id of replyTarget(call)?.split(',') ?? []) expect(ids).toContain(id);
    expect(call?.turnNote).toContain(omittedNote(52));
  });

  it('writes the cursor before the turn and keeps it on error and timeout', async () => {
    setup();
    const seen: Array<number | null> = [];
    env.runner.onRun = () => seen.push(cursor());
    env.runner.outcomes = ['error', 'timeout'];
    env.gateway.ingest(at('一'));
    await advance(2 * SEC);
    expect(seen).toEqual([1]);
    expect(cursor()).toBe(1);
    env.gateway.ingest(at('二'));
    await advance(2 * SEC);
    expect(seen).toEqual([1, 2]);
    expect(cursor()).toBe(2);
    await advance(120 * SEC);
    expect(env.runner.calls).toHaveLength(2);
  });

  it('treats a runner throw as an error: alert, cursor kept, no retry', async () => {
    setup();
    env.runner.throwNext = true;
    env.gateway.ingest(at('一'));
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(cursor()).toBe(1);
    expect(alertCodes()).toContain('GATEWAY_TURN_FAILED');
    await advance(120 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(env.gateway.getState(env.entityId).phase).toBe('idle');
  });

  it('counts the failed turns of a chat in one alert until it is read', async () => {
    setup();
    env.runner.outcomes = ['error', 'timeout', 'completed', 'error'];
    const failed = () =>
      env.handle.db
        .select()
        .from(alerts)
        .all()
        .map((a) => [a.code, a.source, a.title, a.count]);
    const source = `entity:${env.entityId}`;
    const turn = async (text: string) => {
      env.gateway.ingest(at(text));
      await advance(2 * SEC);
    };
    await turn('一');
    expect(failed()).toEqual([['GATEWAY_TURN_FAILED', source, '「测试群」有一轮回复失败', 1]]);
    await turn('二');
    await turn('三');
    const both = ['GATEWAY_TURN_FAILED', source, '「测试群」有一轮回复超时', 2];
    expect(failed()).toEqual([both]);
    env.handle.db.update(alerts).set({ acknowledgedAt: env.clock.now() }).run();
    await turn('四');
    expect(env.runner.calls).toHaveLength(4);
    expect(failed()).toEqual([
      both,
      ['GATEWAY_TURN_FAILED', source, '「测试群」有一轮回复失败', 1],
    ]);
  });

  it('restores the cursor after not_started and retries until the trigger is too old', async () => {
    setup({ gateway: { notStartedRetrySec: 30, triggerMaxAgeSec: 40 } });
    env.runner.outcomes = ['not_started', 'not_started'];
    const trigger = env.gateway.ingest(at('一'));
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(cursor()).toBeNull();
    expect(env.gateway.getState(env.entityId)).toEqual({
      phase: 'waiting',
      pendingTriggerIds: [trigger.messageId],
      judging: false,

      chimeMessageId: null,
      retrying: true,
    });

    await advance(30 * SEC - 1);
    expect(env.runner.calls).toHaveLength(1);
    await advance(1);
    expect(env.runner.calls).toHaveLength(2);
    expect(replyTarget(env.runner.calls[1])).toBe('m1');
    expect(msgIds(env.runner.calls[1])).toEqual(['m1']);

    // The next retry would come 62 s after the trigger, past triggerMaxAgeSec.
    await advance(30 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
    expect(cursor()).toBeNull();
    expect(alertCodes()).toEqual(['GATEWAY_RETRY_EXPIRED']);
  });

  it('drops the batch with an alert when the cursor changed behind its back', async () => {
    setup();
    env.media.gate = deferred<void>();
    env.gateway.ingest(at('一'));
    await advance(2 * SEC);
    expect(env.media.waits).toHaveLength(1);
    setCursor(5);
    env.media.gate.resolve();
    await flush();
    expect(env.runner.calls).toHaveLength(0);
    expect(alertCodes()).toEqual(['GATEWAY_CURSOR_CONFLICT']);
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
    expect(cursor()).toBe(5);
  });

  it('leaves the entity unscheduled with an alert when the judgment config is invalid', async () => {
    setup();
    env.handle.db
      .update(personas)
      .set({ judgmentConfigJson: JSON.stringify({ waitMinSec: 'soon' }) })
      .where(eq(personas.id, env.personaId))
      .run();
    const res = env.gateway.ingest(at('小助手'));
    expect(res).toMatchObject({ inserted: true, route: 'context' });
    expect(alertCodes()).toEqual(['GATEWAY_JUDGMENT_CONFIG_INVALID']);
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(0);
    expect(env.gateway.getState(env.entityId).phase).toBe('idle');
  });
});

describe('Gateway owner messages', () => {
  const statuses = () => env.gateway.ownerMessages(env.entityId).map((m) => [m.text, m.status]);
  const ownerTexts = (input: RunEntityTurnInput | undefined) =>
    (input?.userMessage ?? '').split('\n\n').slice(1);

  it('answers at once while idle, with the new messages as context', async () => {
    setup();
    env.runner.holdTurns = true;
    env.gateway.ingest(chat('今天好冷'));
    env.gateway.sendOwnerMessage(env.entityId, '刚才为什么没说话？');
    await flush();
    const [call] = env.runner.calls;
    expect(call).toMatchObject({
      triggerType: 'owner',
      triggers: [],
      wakeups: [],
      triggeredByNonOperator: false,
      turnNote: '',
      delivered: { fromSeq: 1, toSeq: 1 },
    });
    expect(call?.userMessage).toMatch(
      /^<context now="[^"]+">\n<msg id="m1".*\n<\/context>\n\n刚才为什么没说话？$/,
    );
    expect(ownerTexts(call)).toEqual(['刚才为什么没说话？']);
    expect(statuses()).toEqual([['刚才为什么没说话？', 'running']]);

    env.runner.release(env.entityId);
    await flush();
    expect(statuses()).toEqual([]);
    expect(cursor()).toBe(1);
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
  });

  it('waits for the running turn and comes before its follow-up', async () => {
    setup();
    env.runner.holdTurns = true;
    env.gateway.ingest(at('一'));
    await advance(2 * SEC);
    env.gateway.sendOwnerMessage(env.entityId, '甲');
    env.gateway.sendOwnerMessage(env.entityId, '乙');
    env.gateway.ingest(at('二'));
    await flush();
    expect(env.runner.calls).toHaveLength(1);
    expect(statuses()).toEqual([
      ['甲', 'queued'],
      ['乙', 'queued'],
    ]);

    env.runner.release(env.entityId);
    await flush();
    expect(ownerTexts(env.runner.calls[1])).toEqual(['甲', '乙']);
    // The @ that waits is neither shown nor passed by the cursor.
    expect(msgIds(env.runner.calls[1])).toEqual([]);
    expect(cursor()).toBe(1);

    env.runner.release(env.entityId);
    await flush();
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(3);
    expect(replyTarget(env.runner.calls[2])).toBe('m2');
  });

  it('leaves an @ that arrives during the turn to the next one', async () => {
    setup();
    env.runner.holdTurns = true;
    env.runner.steerDispositions = ['queued'];
    env.gateway.sendOwnerMessage(env.entityId, '在吗');
    await flush();
    env.gateway.ingest(at('一'));
    await advance(5 * SEC);
    expect(env.runner.steers).toEqual([]);
    expect(env.runner.calls).toHaveLength(1);

    env.runner.release(env.entityId);
    await flush();
    await advance(2 * SEC);
    expect(env.runner.calls[1]).toMatchObject({ triggerType: 'addressed' });
    expect(replyTarget(env.runner.calls[1])).toBe('m1');
  });

  it('keeps a message no turn could take, with the reason, and puts the cursor back', async () => {
    setup();
    env.gateway.ingest(chat('今天好冷'));
    env.runner.outcomes = ['not_started'];
    const sent = env.gateway.sendOwnerMessage(env.entityId, '在吗');
    await flush();
    expect(statuses()).toEqual([['在吗', 'failed']]);
    expect(cursor()).toBeNull();
    await advance(120 * SEC);
    expect(env.runner.calls).toHaveLength(1);

    expect(env.gateway.removeOwnerMessage(env.entityId, sent?.id ?? '')).toBe(true);
    expect(statuses()).toEqual([]);
  });

  it('takes back a queued message, but not one a turn has', async () => {
    setup();
    env.runner.holdTurns = true;
    const first = env.gateway.sendOwnerMessage(env.entityId, '甲');
    const second = env.gateway.sendOwnerMessage(env.entityId, '乙');
    await flush();
    expect(env.gateway.removeOwnerMessage(env.entityId, first?.id ?? '')).toBe(false);
    expect(env.gateway.removeOwnerMessage(env.entityId, second?.id ?? '')).toBe(true);
    env.runner.release(env.entityId);
    await flush();
    expect(env.runner.calls).toHaveLength(1);
  });

  it('fails what waits when the chat is reset, and takes nothing while it is halted', async () => {
    setup();
    env.runner.holdTurns = true;
    env.gateway.sendOwnerMessage(env.entityId, '甲');
    env.gateway.sendOwnerMessage(env.entityId, '乙');
    await flush();
    const reset = env.gateway.resetEntity(env.entityId);
    expect(env.gateway.sendOwnerMessage(env.entityId, '丙')).toBeNull();
    await reset;
    expect(statuses()).toEqual([['乙', 'failed']]);
    expect(env.runner.calls).toHaveLength(1);
  });

  it('shows what a restart cut short as failed, and answers none of it by itself', async () => {
    setup();
    env.runner.holdTurns = true;
    env.gateway.sendOwnerMessage(env.entityId, '甲');
    env.gateway.sendOwnerMessage(env.entityId, '乙');
    await flush();
    restart().recoverOnStart();
    await advance(120 * SEC);
    expect(env.gateway.ownerMessages(env.entityId)).toMatchObject([
      { text: '甲', status: 'failed', error: '处理时程序重启了，可能已经做了一部分' },
      { text: '乙', status: 'failed', error: '程序重启了，请重新发送' },
    ]);
    expect(env.runner.calls).toHaveLength(1);
  });

  it('keeps what waits at a clean stop, and the reason of an earlier failure', async () => {
    setup();
    env.runner.outcomes = ['not_started'];
    env.gateway.sendOwnerMessage(env.entityId, '早先');
    await flush();
    const earlier = env.gateway.ownerMessages(env.entityId)[0]?.error;
    env.runner.holdTurns = true;
    env.gateway.sendOwnerMessage(env.entityId, '甲');
    env.gateway.sendOwnerMessage(env.entityId, '乙');
    await flush();
    await env.gateway.stop();
    restart().recoverOnStart();
    expect(env.gateway.ownerMessages(env.entityId)).toMatchObject([
      { text: '早先', status: 'failed', error: earlier },
      { text: '乙', status: 'failed', error: '程序重启了，请重新发送' },
    ]);
  });

  it('does not stay queued when the wait before it ends without a turn', async () => {
    setup();
    env.gateway.ingest(at('一'));
    env.gateway.sendOwnerMessage(env.entityId, '甲');
    await flush();
    expect(env.runner.calls).toHaveLength(0);
    env.handle.db.update(entities).set({ enabled: false }).run();
    await advance(2 * SEC);
    expect(statuses()).toEqual([['甲', 'failed']]);
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
  });
});

describe('Gateway invalid persona aliases', () => {
  it('still stores the message but schedules nothing and records an alert', async () => {
    setup();
    env.handle.db
      .update(personas)
      .set({ aliasesJson: JSON.stringify(['']) })
      .where(eq(personas.id, env.personaId))
      .run();
    const res = env.gateway.ingest(at('小助手'));
    expect(res).toMatchObject({ inserted: true, route: 'context' });
    expect(row(res.messageId).triggerKind).toBeNull();
    expect(alertCodes()).toEqual(['GATEWAY_PERSONA_ALIASES_INVALID']);
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(0);
  });
});

describe('Gateway recovery', () => {
  it('reschedules undelivered triggers within triggerMaxAgeSec only', async () => {
    setup();
    await env.gateway.stop();
    env.gateway.ingest(at('很早的问题'));
    await advance(601 * SEC);
    const fresh = env.gateway.ingest(at('刚才的问题'));
    expect(fresh.route).toBe('context');

    const gateway = restart();
    gateway.recoverOnStart();
    expect(gateway.getState(env.entityId)).toEqual({
      phase: 'waiting',
      pendingTriggerIds: [fresh.messageId],
      judging: false,

      chimeMessageId: null,
      retrying: false,
    });
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(replyTarget(env.runner.calls[0])).toBe('m2');
  });

  it('runs one turn for a replayed trigger, whichever comes first', async () => {
    // Recovery first, then the inbox replay of the same event.
    setup();
    await env.gateway.stop();
    for (let i = 0; i < 4; i++) env.gateway.ingest(chat(`消息 ${i}`));
    const replayed = at('小助手');
    env.gateway.ingest(replayed);
    setCursor(4);
    const gateway = restart();
    gateway.recoverOnStart();
    expect(gateway.ingest(replayed)).toMatchObject({ inserted: false, route: 'context' });
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(replyTarget(env.runner.calls[0])).toBe('m5');
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(1);

    // A fresh trigger first, then recovery.
    setup();
    const res = env.gateway.ingest(at('小助手'));
    env.gateway.recoverOnStart();
    expect(env.gateway.getState(env.entityId).pendingTriggerIds).toEqual([res.messageId]);
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(replyTarget(env.runner.calls[0])).toBe('m1');
  });
});

describe('Gateway control', () => {
  it('quiesce aborts and awaits the running turn before fn and suppresses new triggers', async () => {
    setup();
    env.runner.holdTurns = true;
    env.gateway.ingest(at('一'));
    await advance(2 * SEC);
    expect(env.gateway.getState(env.entityId).phase).toBe('running');

    const pending = env.gateway.quiesce([env.entityId], () => {
      expect(env.runner.log).toEqual([
        `run:${env.entityId}`,
        `abort:${env.entityId}`,
        `end:${env.entityId}:aborted`,
      ]);
      const during = env.gateway.ingest(at('合并中'));
      expect(during).toMatchObject({ inserted: true, route: 'context' });
      return 42;
    });
    // Arrives while quiesce is still waiting for the turn.
    expect(env.gateway.ingest(at('等待中')).route).toBe('context');
    await expect(pending).resolves.toBe(42);
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(env.gateway.ingest(at('之后')).route).toBe('trigger');
  });

  it('quiesce whose fn throws schedules the undelivered triggers again', async () => {
    setup();
    const groupB = new IdentityRepository(env.handle).resolveOrCreateGroup({
      accountId: env.accountId,
      platformGroupId: 'GROUP_B',
      now: env.clock.now(),
    }).groupId;
    const other = addEntity(env, groupB);
    env.runner.holdTurns = true;
    env.gateway.ingest(at('B 的问题', { platformGroupId: 'GROUP_B' }));
    await advance(2 * SEC);
    expect(env.gateway.getState(other).phase).toBe('running');
    const waiting = env.gateway.ingest(at('一'));
    expect(env.gateway.getState(env.entityId).phase).toBe('waiting');

    let during = '';
    await expect(
      env.gateway.quiesce([env.entityId, other], () => {
        during = env.gateway.ingest(at('合并中')).messageId;
        throw new Error('refused');
      }),
    ).rejects.toThrow('refused');
    expect(env.runner.log).toEqual([`run:${other}`, `abort:${other}`, `end:${other}:aborted`]);
    expect(env.gateway.getState(env.entityId)).toEqual({
      phase: 'waiting',
      pendingTriggerIds: [waiting.messageId, during],
      judging: false,

      chimeMessageId: null,
      retrying: false,
    });
    // The aborted turn moved its cursor before it started, so it is not delivered again.
    expect(env.gateway.getState(other)).toEqual(IDLE);

    env.runner.holdTurns = false;
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(env.runner.calls[1]?.entityId).toBe(env.entityId);
    expect(replyTarget(env.runner.calls[1])).toBe('m1,m2');
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(2);
  });

  it('quiesce cancels a waiting timer', async () => {
    setup();
    env.gateway.ingest(at('一'));
    await env.gateway.quiesce([env.entityId], () => undefined);
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(0);
  });

  it('resetEntity aborts the turn, resets the session and moves the cursor to the newest message', async () => {
    setup();
    env.runner.holdTurns = true;
    env.gateway.ingest(at('一'));
    await advance(2 * SEC);
    env.gateway.ingest(chat('二'));
    env.gateway.ingest(at('三'));
    await env.gateway.resetEntity(env.entityId);
    expect(env.runner.log).toEqual([
      `run:${env.entityId}`,
      `abort:${env.entityId}`,
      `end:${env.entityId}:aborted`,
      `reset:${env.entityId}`,
    ]);
    expect(cursor()).toBe(3);
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(1);
  });

  it('forgetEntity drops pending triggers and whenIdle resolves', async () => {
    setup();
    env.gateway.ingest(at('一'));
    const idle = env.gateway.whenIdle(env.entityId);
    await env.gateway.forgetEntity(env.entityId);
    await idle;
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(0);
  });

  it('stop aborts running turns and later messages are stored only', async () => {
    setup();
    env.runner.holdTurns = true;
    env.gateway.ingest(at('一'));
    await advance(2 * SEC);
    await env.gateway.stop();
    expect(env.runner.log).toContain(`abort:${env.entityId}`);
    const after = env.gateway.ingest(at('二'));
    expect(after).toMatchObject({ inserted: true, route: 'context' });
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(1);
  });
});

describe('Gateway state lifetime', () => {
  it('starts a turn for a called verdict that arrives after the turn ended', async () => {
    setup({
      decision: { latencyMs: 3 * SEC, rules: [rule('to.self.m2', 0.95), rule(/^done\./, 0.9)] },
      gateway: { judgmentMergeWindowMs: 500 },
    });
    env.runner.holdTurns = true;
    env.gateway.ingest(at('一'));
    await advance(4 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    env.gateway.ingest(chat('你说呢', B));
    await advance(SEC);
    env.runner.holdTurns = false;
    env.runner.release(env.entityId);
    await flush();
    expect(env.gateway.getState(env.entityId)).toEqual({
      phase: 'idle',
      pendingTriggerIds: [],
      judging: true,

      chimeMessageId: null,
      retrying: false,
    });
    await advance(2500);
    expect(env.runner.calls).toHaveLength(2);
    const call = env.runner.calls[1];
    expect(call?.triggers.map((t) => t.reason)).toEqual(['wake']);
    expect(call?.turnNote).toBe(`<turn_note>${TURN_NOTES.wake}</turn_note>`);
  });

  it('answers an @ shown only as context once its verdict arrives during a later turn', async () => {
    setup({
      decision: { latencyMs: 25 * SEC, rules: [rule(/^done\./, 0.9)] },
      gateway: { judgmentMergeWindowMs: 500 },
    });
    const C: Partial<InboundMessageEvent> = { platformUserId: 'USER_3', platformUsername: '小绿' };
    env.runner.prepareGate = deferred<void>();
    env.gateway.ingest(at('一'));
    await advance(20 * SEC);
    expect(env.runner.prepared).toHaveLength(1);
    // Arrives while the first turn prepares its session, so that turn shows it as context.
    const shown = env.gateway.ingest(at('二', B));
    await advance(500);
    env.runner.prepareGate.resolve();
    env.runner.prepareGate = null;
    await flush();
    expect(env.runner.calls).toHaveLength(1);
    expect(replyTarget(env.runner.calls[0])).toBe('m1');
    expect(msgIds(env.runner.calls[0])).toEqual(['m1', 'm2']);

    await advance(9 * SEC);
    env.gateway.ingest(at('三', C));
    env.runner.holdTurns = true;
    // The second turn fires at waitMax after 二 and answers 三 only; 二's verdict lands at 50.5 s.
    await advance(11 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(replyTarget(env.runner.calls[1])).toBe('m3');
    await advance(11 * SEC);
    expect(point(shown.messageId)).toMatchObject({ decision: 'called', turnId: null });

    env.runner.holdTurns = false;
    env.runner.release(env.entityId);
    await flush();
    await advance(0);
    expect(env.runner.calls).toHaveLength(3);
    const call = env.runner.calls[2];
    expect(replyTarget(call)).toBe('m2');
    expect(point(shown.messageId).turnId).toBe(call?.turnId);
  });

  it('never has two requests in flight across turns and idle transitions', async () => {
    setup({
      decision: { latencyMs: SEC, rules: [rule(/^to\.self\./, 0.95), rule(/^done\./, 0.9)] },
      gateway: { judgmentMergeWindowMs: 300 },
    });
    const count = 12;
    for (let i = 0; i < count; i++) {
      await advance(i % 3 === 0 ? 4500 : 300);
      env.gateway.ingest(i % 4 === 0 ? at(`问 ${i}`) : chat(`说 ${i}`, i % 2 ? B : {}));
    }
    await advance(60 * SEC);
    expect(env.runner.calls.length).toBeGreaterThanOrEqual(3);
    const starts = decisionRequests().map((r) => r.at);
    for (let i = 1; i < starts.length; i++) {
      expect((starts[i] ?? 0) - (starts[i - 1] ?? 0)).toBeGreaterThanOrEqual(SEC);
    }
    const judged = decisionRequests().flatMap((r) => r.ids.filter((id) => id.startsWith('done.')));
    expect(judged).toEqual(Array.from({ length: count }, (_, i) => `done.m${i + 1}`));
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
  });
});

describe('Gateway.settled', () => {
  // Every wait here ends only at its timeout: a settle hook that counted the waiting work would
  // wait for the work while the work waits for the clock.
  const settle = () => env.gateway.settled();

  it('lets the clock run out the media wait of a starting turn', async () => {
    setup();
    const { dm } = dmEntity();
    env.media.hangOn = env.clock;
    env.gateway.ingest(dm('看图'));
    await env.clock.advanceBy(0, settle);
    expect(env.media.waits.map((w) => w.timeoutMs)).toEqual([5 * SEC]);
    expect(env.runner.calls).toHaveLength(0);
    await env.clock.advanceBy(5 * SEC - 1, settle);
    expect(env.runner.calls).toHaveLength(0);
    await env.clock.advanceBy(1, settle);
    expect(env.runner.calls).toHaveLength(1);
  });

  it('lets the clock run out the media wait of a steer', async () => {
    setup();
    const { entityId, dm } = dmEntity();
    env.runner.holdTurns = true;
    env.runner.steerDispositions = ['queued'];
    env.gateway.ingest(dm('一'));
    await env.clock.advanceBy(0, settle);
    expect(env.runner.calls).toHaveLength(1);

    env.media.hangOn = env.clock;
    const image = env.gateway.ingest(dm('看图'));
    await settle();
    expect(env.media.waits.at(-1)).toEqual({ ids: [image.messageId], timeoutMs: 5 * SEC });
    expect(env.runner.steers).toHaveLength(0);
    await env.clock.advanceBy(5 * SEC, settle);
    expect(env.runner.steers.map((s) => s.input.toSeq)).toEqual([image.seq]);
    expect(cursor(entityId)).toBe(image.seq);

    env.runner.holdTurns = false;
    env.runner.release(entityId);
    await env.clock.advanceBy(60 * SEC, settle);
    expect(env.runner.calls).toHaveLength(1);
  });

  it('lets the clock run out the media wait of a judgment request', async () => {
    setup({ decision: {} });
    const decision = env.decision;
    if (!decision) throw new Error('setup gave no decision client');
    env.judgment = newJudgment(env, decision, { hangs: true });
    restart();
    const t0 = env.clock.now();
    const res = env.gateway.ingest(chat('看图'));
    await env.clock.advanceBy(2 * SEC, settle);
    expect(decisionRequests()).toHaveLength(0);
    await env.clock.advanceBy(10 * SEC, settle);
    expect(decisionRequests().map((r) => r.at - t0)).toEqual([12 * SEC]);
    expect(point(res.messageId).decision).toBe('silent');
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
  });
});
