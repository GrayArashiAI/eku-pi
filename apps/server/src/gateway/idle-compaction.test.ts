import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { EntityRow } from '../db/entities.js';
import { entities } from '../db/schema.js';
import { WakeupRepository } from '../db/wakeups.js';
import {
  advance,
  at,
  B,
  CHIME_FULL,
  chat,
  counter,
  env,
  event,
  flush,
  IDLE,
  newTurnMedia,
  rule,
  SEC,
  scoreRule,
  setup,
  silent,
} from '../test-harness/gateway-harness.js';
import { Gateway } from './gateway.js';

describe('Gateway memory backlog', () => {
  function withMemory(noteInbound: (entity: EntityRow, seq: number) => void): Gateway {
    const e = setup();
    const gateway = new Gateway({
      handle: e.handle,
      runner: e.runner,
      media: e.media,
      turnMedia: newTurnMedia(e),
      cards: e.cards,
      wakeups: new WakeupRepository(e.handle),
      settings: e.settings,
      logger: silent,
      clock: e.clock,
      memory: { noteInbound, turnMemory: () => null },
    });
    e.gateway = gateway;
    return gateway;
  }

  it('checks the backlog after each new inbound row of an enabled entity', async () => {
    const notes: Array<[string, number]> = [];
    const gateway = withMemory((entity, seq) => notes.push([entity.id, seq]));
    const first = gateway.ingest(event('第一句'));
    const second = gateway.ingest(event('第二句'));
    // The plain copy of a stored message is no new row.
    gateway.ingest(event('第二句', { platformMsgId: `pm_${counter}` }));
    expect(notes).toEqual([
      [env.entityId, first.seq],
      [env.entityId, second.seq],
    ]);
    env.handle.db
      .update(entities)
      .set({ enabled: false })
      .where(eq(entities.id, env.entityId))
      .run();
    gateway.ingest(event('关掉以后'));
    expect(notes).toHaveLength(2);
  });

  it('stores and routes a message whose backlog check throws', async () => {
    const gateway = withMemory(() => {
      throw new Error('backlog check failed');
    });
    const res = gateway.ingest(event('照常存下', { isAtBot: true }));
    expect(res).toMatchObject({ inserted: true, route: 'trigger' });
  });
});

describe('Gateway idle compaction', () => {
  const TTL = 300 * SEC;

  /** One @ turn; returns when it ended (the fake turn takes no time). */
  async function oneTurn(text: string, waitMs = 2 * SEC): Promise<number> {
    let endedAt = 0;
    env.runner.onRun = () => {
      endedAt = env.clock.now();
    };
    const calls = env.runner.calls.length;
    env.gateway.ingest(at(text));
    await advance(waitMs);
    expect(env.runner.calls).toHaveLength(calls + 1);
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
    return endedAt;
  }

  /** Advances to `at` on the clock. */
  async function advanceTo(at: number): Promise<void> {
    await advance(at - env.clock.now());
  }

  const compactions = () => env.runner.log.filter((l) => l.startsWith('compact:'));

  it('compacts once the cache TTL has passed since the turn', async () => {
    setup();
    env.runner.idleCompactAfterMs = TTL;
    const endedAt = await oneTurn('一');
    await advanceTo(endedAt + TTL - 1);
    expect(compactions()).toEqual([]);
    await advance(1);
    expect(env.runner.log.slice(-2)).toEqual([
      `compact:${env.entityId}`,
      `compacted:${env.entityId}:compacted`,
    ]);
    // A compaction arms nothing of its own.
    await advance(10 * TTL);
    expect(compactions()).toHaveLength(1);
  });

  it('arms nothing after a turn below the ratio', async () => {
    setup();
    await oneTurn('一');
    await advance(10 * TTL);
    expect(compactions()).toEqual([]);
  });

  it('lets a turn that starts first cancel the timer', async () => {
    setup();
    env.runner.idleCompactAfterMs = TTL;
    const first = await oneTurn('一');
    await advanceTo(first + TTL / 2);
    // This turn arms nothing, so only its start can keep the first timer from firing.
    env.runner.idleCompactAfterMs = null;
    await oneTurn('二');
    await advanceTo(first + 10 * TTL);
    expect(compactions()).toEqual([]);
  });

  it('lets a turn that starts first arm its own timer', async () => {
    setup();
    env.runner.idleCompactAfterMs = TTL;
    const first = await oneTurn('一');
    await advanceTo(first + TTL / 2);
    const second = await oneTurn('二');
    await advanceTo(first + TTL + SEC);
    expect(compactions()).toEqual([]);
    await advanceTo(second + TTL);
    expect(compactions()).toEqual([`compact:${env.entityId}`]);
  });

  it('skips while a trigger waits for its batch, and for a disabled entity', async () => {
    setup();
    env.runner.idleCompactAfterMs = TTL;
    const first = await oneTurn('一');
    env.runner.idleCompactAfterMs = null;
    await advanceTo(first + TTL - 1);
    env.gateway.ingest(at('二'));
    await advance(1);
    expect(env.gateway.getState(env.entityId).phase).toBe('waiting');
    await advance(5 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(compactions()).toEqual([]);

    env.runner.idleCompactAfterMs = TTL;
    const third = await oneTurn('三');
    env.handle.db
      .update(entities)
      .set({ enabled: false })
      .where(eq(entities.id, env.entityId))
      .run();
    await advanceTo(third + 2 * TTL);
    expect(compactions()).toEqual([]);
  });

  it('compacts while a judgment request is in flight that leads to no turn', async () => {
    setup({ decision: { latencyMs: 5 * SEC, rules: [rule(/^done\./, 0.9)] } });
    env.runner.idleCompactAfterMs = TTL;
    const endedAt = await oneTurn('一', 10 * SEC);
    // The merge window closes at TTL - 1 s and the request answers at TTL + 4 s.
    await advanceTo(endedAt + TTL - 3 * SEC);
    env.gateway.ingest(chat('路过', B));
    await advance(3 * SEC);
    expect(env.gateway.getState(env.entityId)).toEqual({ ...IDLE, judging: true });
    expect(env.runner.log.slice(-2)).toEqual([
      `compact:${env.entityId}`,
      `compacted:${env.entityId}:compacted`,
    ]);
    await advance(10 * SEC);
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
    expect(env.runner.calls).toHaveLength(1);
    expect(compactions()).toHaveLength(1);
  });

  it('compacts during a chime wait, and the chime’s turn aborts it', async () => {
    setup({ decision: { rules: [rule(/^done\./, 0.9), scoreRule(/^chime\./, CHIME_FULL)] } });
    env.runner.idleCompactAfterMs = TTL;
    env.runner.holdCompactions = true;
    const endedAt = await oneTurn('一');
    env.runner.idleCompactAfterMs = null;
    await advanceTo(endedAt + TTL - 5 * SEC);
    const res = env.gateway.ingest(chat('今天好热', B));
    await advance(5 * SEC);
    expect(env.gateway.getState(env.entityId)).toEqual({
      ...IDLE,
      phase: 'chime',
      chimeMessageId: res.messageId,
    });
    expect(env.runner.isRunning(env.entityId)).toBe(true);
    // A full excess pauses for two of the default 10 s cadences.
    await advance(20 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(env.runner.calls[1]?.triggerType).toBe('chime');
    expect(env.runner.log.slice(-5)).toEqual([
      `compact:${env.entityId}`,
      `abort:${env.entityId}`,
      `compacted:${env.entityId}:aborted`,
      `run:${env.entityId}`,
      `end:${env.entityId}:completed`,
    ]);
  });

  it('aborts the compaction for a trigger, whose turn starts without waiting for the summary', async () => {
    setup();
    env.runner.idleCompactAfterMs = TTL;
    env.runner.holdCompactions = true;
    const endedAt = await oneTurn('一');
    await advanceTo(endedAt + TTL);
    expect(env.runner.isRunning(env.entityId)).toBe(true);
    env.runner.idleCompactAfterMs = null;
    env.gateway.ingest(at('二'));
    await advance(2 * SEC);
    expect(env.runner.log.slice(-5)).toEqual([
      `compact:${env.entityId}`,
      `abort:${env.entityId}`,
      `compacted:${env.entityId}:aborted`,
      `run:${env.entityId}`,
      `end:${env.entityId}:completed`,
    ]);
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
    // The aborted compaction is not retried on its own.
    await advance(10 * TTL);
    expect(compactions()).toHaveLength(1);
  });

  it('is not counted by settled(), and whenIdle waits for it', async () => {
    setup();
    env.runner.idleCompactAfterMs = TTL;
    env.runner.holdCompactions = true;
    const endedAt = await oneTurn('一');
    await env.clock.advanceBy(endedAt + TTL - env.clock.now(), () => env.gateway.settled());
    expect(env.runner.log.at(-1)).toBe(`compact:${env.entityId}`);
    await env.gateway.settled();

    let idle = false;
    const waiting = env.gateway.whenIdle(env.entityId).then(() => {
      idle = true;
    });
    await flush();
    expect(idle).toBe(false);
    env.runner.finishCompaction(env.entityId);
    await waiting;
    expect(env.runner.log.at(-1)).toBe(`compacted:${env.entityId}:compacted`);
  });

  it.each([
    ['resetEntity', () => env.gateway.resetEntity(env.entityId)],
    ['forgetEntity', () => env.gateway.forgetEntity(env.entityId)],
    ['stop', () => env.gateway.stop()],
    ['a group merge', () => env.gateway.quiesce([env.entityId], () => undefined)],
  ])('%s aborts and awaits a compaction whose entity has no state left', async (_name, end) => {
    setup();
    env.runner.idleCompactAfterMs = TTL;
    env.runner.holdCompactions = true;
    const endedAt = await oneTurn('一');
    await advanceTo(endedAt + TTL);
    expect(env.runner.isRunning(env.entityId)).toBe(true);
    await end();
    expect(env.runner.isRunning(env.entityId)).toBe(false);
    // After the turn's run and end entries; a reset follows them.
    expect(env.runner.log.slice(2, 5)).toEqual([
      `compact:${env.entityId}`,
      `abort:${env.entityId}`,
      `compacted:${env.entityId}:aborted`,
    ]);
  });

  it('arms nothing after a turn that halt cancelled', async () => {
    setup();
    env.runner.idleCompactAfterMs = TTL;
    env.runner.holdTurns = true;
    env.gateway.ingest(at('一'));
    await advance(2 * SEC);
    await env.gateway.resetEntity(env.entityId);
    expect(env.runner.log).toContain(`end:${env.entityId}:aborted`);
    await advance(10 * TTL);
    expect(compactions()).toEqual([]);
  });
});
