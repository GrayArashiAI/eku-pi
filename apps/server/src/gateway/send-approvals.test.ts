import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { entities } from '../db/schema.js';
import {
  advance,
  at,
  CHIME_FULL,
  chat,
  env,
  flush,
  point,
  replyTarget,
  SEC,
  scoreRule,
  setup,
} from '../test-harness/gateway-harness.js';
import type { SendDecision, SendDraft } from './send-approvals.js';
import type { RunEntityTurnInput } from './types.js';

const draft = (text: string): SendDraft => ({ text, quotes: null, attachment: null });

/** A send that a running turn asks about, and what became of it. */
function ask(call: RunEntityTurnInput | undefined, text = '大家好') {
  if (!call?.approveSend) throw new Error('The turn does not ask for approval');
  const turn = new AbortController();
  const asked: { decision: SendDecision | null; abort: () => void } = {
    decision: null,
    abort: () => turn.abort(),
  };
  void call.approveSend(draft(text), turn.signal).then((decision) => {
    asked.decision = decision;
  });
  return asked;
}

/** The turn that answers the owner, asking whether it may send a message. */
async function askInOwnerTurn() {
  env.runner.holdTurns = true;
  env.gateway.sendOwnerMessage(env.entityId, '去打个招呼');
  await flush();
  const call = env.runner.calls.at(-1);
  return { call, asked: ask(call) };
}

const pendingText = () => env.gateway.pendingSend(env.entityId)?.draft.text ?? null;
const decide = (approved: boolean) =>
  env.gateway.decideSend(
    env.entityId,
    env.gateway.pendingSend(env.entityId)?.id ?? 'none',
    approved,
  );

describe('sends of a turn that answers the owner', () => {
  it('wait for the owner, each on its own', async () => {
    setup();
    const { call, asked } = await askInOwnerTurn();
    expect(pendingText()).toBe('大家好');
    expect(env.gateway.decideSend(env.entityId, 'apv_other', true)).toBe(false);
    expect(decide(true)).toBe(true);
    await flush();
    expect(asked.decision).toBe('approved');
    expect(pendingText()).toBeNull();
    expect(decide(true)).toBe(false);

    const second = ask(call, '第二句');
    expect(decide(false)).toBe(true);
    await flush();
    expect(second.decision).toBe('refused');
    // A no is about that one message.
    const third = ask(call, '第三句');
    expect(pendingText()).toBe('第三句');
    third.abort();
    await flush();
    expect(third.decision).toBe('aborted');
    expect(pendingText()).toBeNull();
  });

  it('are not asked about in other turns', async () => {
    setup();
    env.gateway.ingest(at('在吗'));
    await advance(2 * SEC);
    expect(env.runner.calls[0]?.approveSend).toBeUndefined();
  });

  it('may wait on while the chat needs nothing, and end once it needs a reply', async () => {
    setup();
    const { call, asked } = await askInOwnerTurn();
    await advance(600 * SEC);
    env.gateway.ingest(chat('今天好冷'));
    await flush();
    expect(asked.decision).toBeNull();

    const called = env.gateway.ingest(at('在吗'));
    await flush();
    expect(asked.decision).toBe('expired');
    // The turn sends nothing more: the chat would wait again.
    const again = ask(call);
    await flush();
    expect(again.decision).toBe('expired');
    expect(pendingText()).toBeNull();

    env.runner.release(env.entityId);
    await flush();
    await advance(2 * SEC);
    expect(replyTarget(env.runner.calls[1])).toBe(`m${called.seq}`);
  });

  it('give a reply that waits already the time the settings say', async () => {
    setup();
    const settings = env.settings.get();
    env.settings.override({
      ...settings,
      gateway: { ...settings.gateway, sendApprovalWaitSec: 30 },
    });
    const { asked } = await askInOwnerTurn();
    env.gateway.ingest(at('在吗'));
    await advance(30 * SEC - 1);
    expect(asked.decision).toBeNull();
    await advance(1);
    expect(asked.decision).toBe('expired');
  });

  it('are off when the owner writes something else', async () => {
    setup();
    const { asked } = await askInOwnerTurn();
    env.gateway.sendOwnerMessage(env.entityId, '换个说法');
    await flush();
    expect(asked.decision).toBe('superseded');
    env.runner.release(env.entityId);
    await flush();
    expect(env.runner.calls[1]?.userMessage).toContain('换个说法');
  });

  it('make way for what she would like to say herself once nobody has answered', async () => {
    setup({ decision: { rules: [scoreRule('chime.m1', CHIME_FULL)] } });
    env.gateway.ingest(chat('早'));
    // Not asked while the owner still has time to answer.
    const { asked } = await askInOwnerTurn();
    await advance(5 * SEC);
    expect(asked.decision).toBeNull();
    expect(env.gateway.getState(env.entityId).phase).toBe('running');

    await advance(60 * SEC);
    env.decision?.rules.push(scoreRule('chime.m2', CHIME_FULL));
    const wanted = env.gateway.ingest(chat('今天好热'));
    await advance(2 * SEC);
    expect(asked.decision).toBe('expired');
    env.runner.release(env.entityId);
    await flush();
    expect(env.gateway.getState(env.entityId)).toMatchObject({
      phase: 'chime',
      chimeMessageId: wanted.messageId,
    });
    await advance(60 * SEC);
    expect(env.runner.calls.at(-1)?.triggerType).toBe('chime');
    expect(point(wanted.messageId).chimeEnd).toBe('spoke');
  });

  it('start no chime wait in a chat that was turned off meanwhile', async () => {
    setup({ decision: { rules: [scoreRule('chime.m1', CHIME_FULL)] } });
    const { asked } = await askInOwnerTurn();
    await advance(60 * SEC);
    env.gateway.ingest(chat('今天好热'));
    await advance(2 * SEC);
    expect(asked.decision).toBe('expired');
    env.handle.db
      .update(entities)
      .set({ enabled: false })
      .where(eq(entities.id, env.entityId))
      .run();
    await env.gateway.forgetEntity(env.entityId);
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(env.gateway.getState(env.entityId).phase).toBe('idle');
  });
});
