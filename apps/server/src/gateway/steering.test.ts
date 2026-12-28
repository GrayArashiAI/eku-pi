import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { IdentityRepository } from '../db/identity.js';
import { messageMedia, users } from '../db/schema.js';
import { MediaItemRepository } from '../media/repository.js';
import {
  advance,
  alertCodes,
  at,
  B,
  C,
  chat,
  cursor,
  deferred,
  dmEntity,
  env,
  flush,
  IDLE,
  point,
  replyTarget,
  rule,
  SEC,
  setup,
} from '../test-harness/gateway-harness.js';
import { TURN_NOTES } from './turn-input.js';

function idsIn(text: string | undefined): string[] {
  return [...(text ?? '').matchAll(/<msg id="(m\d+)"/g)].map((m) => m[1] ?? '');
}

describe('Gateway steering', () => {
  const judged = () =>
    setup({
      decision: {
        rules: [rule('to.self.m2', 0.95), rule('to.self.m3', 0.95), rule(/^done\./, 0.9)],
      },
      gateway: { judgmentMergeWindowMs: 500 },
    });

  it('steers a called verdict into the running turn and moves the cursor', async () => {
    judged();
    env.runner.holdTurns = true;
    env.runner.steerDispositions = ['queued'];
    const first = env.gateway.ingest(at('一'));
    await advance(3 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(cursor()).toBe(1);
    const res = env.gateway.ingest(chat('你说呢', B));
    await advance(SEC);
    expect(env.runner.steers).toHaveLength(1);
    const steer = env.runner.steers[0]?.input;
    expect(steer?.toSeq).toBe(2);
    expect(steer?.triggers.map((t) => [t.messageId, t.reason])).toEqual([
      [first.messageId, 'at'],
      [res.messageId, 'wake'],
    ]);
    expect(steer?.triggerType).toBe('addressed');
    expect(steer?.turnNote).toBe(`<turn_note>${TURN_NOTES.at}</turn_note>`);
    expect(steer?.userMessage).toMatch(/^<chat now="[^"]+">/);
    expect(steer?.userMessage.endsWith('\n<reply_target>m2</reply_target>')).toBe(true);
    expect(idsIn(steer?.userMessage)).toEqual(['m2']);
    expect(cursor()).toBe(2);
    expect(point(res.messageId).turnId).toBe(env.runner.calls[0]?.turnId);
    expect(env.gateway.getState(env.entityId)).toEqual({
      phase: 'running',
      pendingTriggerIds: [],
      judging: false,
      chimeMessageId: null,
      retrying: false,
    });

    env.runner.holdTurns = false;
    env.runner.release(env.entityId);
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
    expect(cursor()).toBe(2);
  });

  describe('for a send that new messages turned back', () => {
    /** A held turn that answers m1; `deliver` is what send_message calls. */
    async function heldTurn() {
      env.runner.holdTurns = true;
      env.gateway.ingest(at('一'));
      await advance(3 * SEC);
      const deliver = env.runner.calls[0]?.deliverNew;
      if (!deliver) throw new Error('the turn cannot deliver new messages');
      return async () => {
        const result = deliver();
        await advance(SEC);
        return result;
      };
    }

    async function endTurn() {
      env.runner.holdTurns = false;
      env.runner.release(env.entityId);
      await advance(60 * SEC);
    }

    it('delivers messages that ask for no reply, once', async () => {
      setup({ decision: { rules: [rule(/^done\./, 0.9)] } });
      const deliver = await heldTurn();
      env.runner.steerDispositions = ['queued'];
      env.gateway.ingest(chat('随便说说', C));
      await advance(SEC);
      env.gateway.ingest(chat('路过', C));
      await advance(SEC);
      expect(env.runner.steers).toHaveLength(0);

      expect(await deliver()).toBe(true);
      expect(env.runner.steers).toHaveLength(1);
      const steer = env.runner.steers[0]?.input;
      expect(steer).toMatchObject({ announced: true, toSeq: 3 });
      expect(idsIn(steer?.userMessage)).toEqual(['m2', 'm3']);
      expect(steer?.userMessage).not.toContain('<reply_target>');
      expect(steer?.triggers.map((t) => t.seq)).toEqual([1]);
      expect(cursor()).toBe(3);

      // Nothing came since.
      expect(await deliver()).toBe(true);
      expect(env.runner.steers).toHaveLength(1);

      await endTurn();
      expect(env.runner.calls).toHaveLength(1);
      expect(cursor()).toBe(3);
    });

    it('takes along a trigger that waits for the follow-up turn', async () => {
      judged();
      const deliver = await heldTurn();
      // She has spoken, so the turn takes no ordinary steer.
      env.runner.steerDispositions = ['not_taken', 'queued'];
      const res = env.gateway.ingest(chat('你说呢', B));
      await advance(SEC);
      expect(env.gateway.getState(env.entityId).pendingTriggerIds).toEqual([res.messageId]);

      expect(await deliver()).toBe(true);
      const steer = env.runner.steers[1]?.input;
      expect(steer?.userMessage.endsWith('\n<reply_target>m2</reply_target>')).toBe(true);
      expect(env.gateway.getState(env.entityId).pendingTriggerIds).toEqual([]);

      await endTurn();
      expect(env.runner.calls).toHaveLength(1);
      expect(cursor()).toBe(2);
    });

    it('says so when the turn does not take them', async () => {
      setup({ decision: { rules: [rule(/^done\./, 0.9)] } });
      const deliver = await heldTurn();
      env.gateway.ingest(chat('随便说说', C));
      await advance(SEC);
      expect(await deliver()).toBe(false);
      expect(cursor()).toBe(1);
      expect(alertCodes()).toEqual([]);
      await endTurn();
      expect(await deliver()).toBe(false);
    });
  });

  it("marks a non-operator's steer into an operator's turn as triggered by a non-operator", async () => {
    judged();
    const { userId } = new IdentityRepository(env.handle).resolveOrCreateUser({
      accountId: env.accountId,
      platformUserId: 'USER_1',
      now: env.clock.now(),
    });
    env.handle.db.update(users).set({ isOperator: true }).where(eq(users.id, userId)).run();
    env.runner.holdTurns = true;
    env.runner.steerDispositions = ['queued'];
    env.gateway.ingest(at('一'));
    await advance(3 * SEC);
    expect(env.runner.calls[0]?.triggeredByNonOperator).toBe(false);

    env.gateway.ingest(chat('你说呢', B));
    await advance(SEC);
    expect(env.runner.steers.map((s) => s.input.triggeredByNonOperator)).toEqual([true]);
    env.runner.holdTurns = false;
    env.runner.release(env.entityId);
    await advance(60 * SEC);
  });

  it('puts the cursor back and answers in a follow-up turn when the turn is not streaming', async () => {
    judged();
    env.runner.holdTurns = true;
    env.gateway.ingest(at('一'));
    await advance(3 * SEC);
    const res = env.gateway.ingest(chat('你说呢', B));
    await advance(SEC);
    expect(env.runner.steers).toHaveLength(1);
    expect(cursor()).toBe(1);
    expect(env.gateway.getState(env.entityId).pendingTriggerIds).toEqual([res.messageId]);

    env.runner.holdTurns = false;
    env.runner.release(env.entityId);
    await flush();
    // 小蓝 said she was done, so the follow-up turn waits waitMin after her message.
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    const call = env.runner.calls[1];
    expect(replyTarget(call)).toBe('m2');
    expect(point(res.messageId).turnId).toBe(call?.turnId);
    expect(cursor()).toBe(2);
    expect(alertCodes()).not.toContain('GATEWAY_CURSOR_CONFLICT');
  });

  it('puts the cursor back and answers in a follow-up turn when pi never delivered the steer', async () => {
    judged();
    env.runner.holdTurns = true;
    env.runner.steerDispositions = ['undelivered'];
    env.gateway.ingest(at('一'));
    await advance(3 * SEC);
    const res = env.gateway.ingest(chat('你说呢', B));
    await advance(SEC);
    expect(cursor()).toBe(2);
    expect(point(res.messageId).turnId).toBe(env.runner.calls[0]?.turnId);

    env.runner.holdTurns = false;
    env.runner.release(env.entityId);
    await flush();
    expect(cursor()).toBe(1);
    expect(point(res.messageId).turnId).toBeNull();
    // Her wait already ended before the steer, so the follow-up turn starts at once.
    await advance(0);
    expect(cursor()).toBe(2);
    expect(env.runner.calls).toHaveLength(2);
    const call = env.runner.calls[1];
    expect(replyTarget(call)).toBe('m2');
    expect(call?.delivered).toEqual({ fromSeq: 2, toSeq: 2 });
    expect(point(res.messageId).turnId).toBe(call?.turnId);
  });

  it('answers a DM that arrives while the session is prepared in the same turn', async () => {
    setup();
    const { entityId, dm } = dmEntity();
    env.runner.prepareGate = deferred<void>();
    const first = env.gateway.ingest(dm('一'));
    await advance(0);
    const second = env.gateway.ingest(dm('二'));
    expect(env.gateway.getState(entityId).pendingTriggerIds).toEqual([second.messageId]);
    env.runner.prepareGate.resolve();
    env.runner.prepareGate = null;
    await flush();
    expect(env.runner.calls).toHaveLength(1);
    const call = env.runner.calls[0];
    expect(replyTarget(call)).toBe(`m${first.seq},m${second.seq}`);
    expect(call?.triggers.map((t) => t.reason)).toEqual(['dm', 'dm']);
    expect(env.runner.steers).toHaveLength(0);
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(cursor(entityId)).toBe(second.seq);
  });

  it('tries a message above toSeq only after the cursor write and answers it with the next steer', async () => {
    setup();
    const { entityId, dm } = dmEntity();
    env.runner.holdTurns = true;
    env.runner.deferStart = true;
    env.runner.steerDispositions = ['queued'];
    // The media wait stands in for the time between reading the view and the cursor write.
    env.media.gate = deferred<void>();
    const first = env.gateway.ingest(dm('一'));
    await advance(0);
    const second = env.gateway.ingest(dm('二'));
    await flush();
    expect(env.runner.calls).toHaveLength(0);
    expect(env.runner.steers).toHaveLength(0);
    expect(cursor(entityId)).toBeNull();

    env.media.gate.resolve();
    env.media.gate = null;
    await flush();
    expect(env.runner.calls).toHaveLength(1);
    expect(replyTarget(env.runner.calls[0])).toBe(`m${first.seq}`);
    // The stream has not started, so the turn does not take the steer.
    expect(env.runner.steers.map((s) => s.input.toSeq)).toEqual([second.seq]);
    expect(cursor(entityId)).toBe(first.seq);
    expect(env.gateway.getState(entityId).pendingTriggerIds).toEqual([second.messageId]);

    env.runner.start(entityId);
    const third = env.gateway.ingest(dm('三'));
    await flush();
    expect(env.runner.steers).toHaveLength(2);
    const steer = env.runner.steers[1]?.input;
    expect(steer?.toSeq).toBe(third.seq);
    expect(idsIn(steer?.userMessage)).toEqual([`m${second.seq}`, `m${third.seq}`]);
    expect(
      steer?.userMessage.endsWith(`<reply_target>m${second.seq},m${third.seq}</reply_target>`),
    ).toBe(true);
    expect(steer?.triggers.map((t) => t.messageId)).toEqual(
      [first, second, third].map((r) => r.messageId),
    );
    expect(cursor(entityId)).toBe(third.seq);
    expect(env.gateway.getState(entityId).pendingTriggerIds).toEqual([]);
    expect(alertCodes()).toEqual([]);

    env.runner.holdTurns = false;
    env.runner.release(entityId);
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(cursor(entityId)).toBe(third.seq);
  });

  it('steers an image once its download is in', async () => {
    setup();
    const { entityId, dm } = dmEntity();
    env.runner.holdTurns = true;
    env.runner.steerDispositions = ['queued'];
    const first = env.gateway.ingest(dm('一'));
    await advance(0);
    expect(env.runner.calls).toHaveLength(1);
    env.media.gate = deferred<void>();
    const image = env.gateway.ingest({
      ...dm('看图'),
      attachments: [{ kind: 'image', downloadUrl: 'https://example.test/a.png' }],
    });
    await flush();
    expect(env.runner.steers).toHaveLength(0);
    expect(env.media.waits.at(-1)).toEqual({ ids: [image.messageId], timeoutMs: 5000 });
    expect(cursor(entityId)).toBe(first.seq);

    // What the download commits: the stored item and the row pointing at it.
    new MediaItemRepository(env.handle).upsertMediaItem({
      contentId: 'abcdef0123456789abcdef0123456789',
      hashType: 'md5',
      mediaKind: 'image',
      mimeType: 'image/png',
      relativePath: 'objects/ab/abcdef0123456789abcdef0123456789.png',
      byteSize: 10,
      now: env.clock.now(),
    });
    env.handle.db
      .update(messageMedia)
      .set({ status: 'ok', contentId: 'abcdef0123456789abcdef0123456789' })
      .where(eq(messageMedia.messageId, image.messageId))
      .run();
    env.media.gate.resolve();
    env.media.gate = null;
    await flush();
    expect(env.runner.steers).toHaveLength(1);
    expect(env.runner.steers[0]?.input.userMessage).toContain('看图 [图片 #abcdef01]');
    expect(cursor(entityId)).toBe(image.seq);

    env.runner.holdTurns = false;
    env.runner.release(entityId);
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(1);
  });

  it('answers a message the not-yet-streaming turn handed back in a follow-up turn', async () => {
    setup();
    const { entityId, dm } = dmEntity();
    env.runner.holdTurns = true;
    env.runner.deferStart = true;
    env.media.gate = deferred<void>();
    const first = env.gateway.ingest(dm('一'));
    await advance(0);
    const second = env.gateway.ingest(dm('二'));
    await flush();
    env.media.gate.resolve();
    env.media.gate = null;
    await flush();
    expect(env.runner.calls).toHaveLength(1);
    expect(cursor(entityId)).toBe(first.seq);

    env.runner.holdTurns = false;
    env.runner.release(entityId);
    await flush();
    await advance(0);
    expect(env.runner.calls).toHaveLength(2);
    expect(replyTarget(env.runner.calls[1])).toBe(`m${second.seq}`);
    expect(env.runner.calls[1]?.delivered).toEqual({ fromSeq: second.seq, toSeq: second.seq });
    expect(cursor(entityId)).toBe(second.seq);
  });

  it('restores the cursor of a turn that did not start while a steer is being queued', async () => {
    setup();
    const { entityId, dm } = dmEntity();
    env.runner.holdTurns = true;
    env.runner.steerGate = deferred<void>();
    const first = env.gateway.ingest(dm('一'));
    await advance(0);
    const second = env.gateway.ingest(dm('二'));
    await flush();
    expect(env.runner.steers).toHaveLength(1);
    expect(cursor(entityId)).toBe(second.seq);

    env.runner.release(entityId, 'not_started');
    await flush();
    // The turn has ended, but its end waits for the steer in progress.
    expect(env.gateway.getState(entityId).phase).toBe('running');
    expect(cursor(entityId)).toBe(second.seq);
    env.runner.steerGate.resolve();
    env.runner.steerGate = null;
    await flush();
    expect(cursor(entityId)).toBeNull();
    expect(alertCodes()).not.toContain('GATEWAY_CURSOR_CONFLICT');
    expect(env.gateway.getState(entityId).pendingTriggerIds.sort()).toEqual(
      [first.messageId, second.messageId].sort(),
    );

    env.runner.holdTurns = false;
    await advance(30 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(replyTarget(env.runner.calls[1])).toBe(`m${first.seq},m${second.seq}`);
  });

  it('answers a verdict that arrives after the turn ended in the follow-up turn', async () => {
    judged();
    env.runner.holdTurns = true;
    env.runner.steerGate = deferred<void>();
    env.gateway.ingest(at('一'));
    await advance(3 * SEC);
    env.gateway.ingest(chat('你说呢', B));
    await advance(SEC);
    expect(env.runner.steers).toHaveLength(1);
    env.runner.release(env.entityId);
    await flush();
    // Closed: the turn waits for its steer flush, and new verdicts go to the follow-up turn.
    const late = env.gateway.ingest(chat('我也想知道', C));
    await advance(SEC);
    expect(env.runner.steers).toHaveLength(1);
    expect(env.gateway.getState(env.entityId).pendingTriggerIds).toEqual([late.messageId]);

    env.runner.holdTurns = false;
    env.runner.steerGate.resolve();
    env.runner.steerGate = null;
    await flush();
    await advance(5 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(replyTarget(env.runner.calls[1])).toBe('m2,m3');
    expect(env.runner.steers).toHaveLength(1);
  });
});
