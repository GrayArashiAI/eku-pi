import { describe, expect, it } from 'vitest';
import type { MessageRow } from '../db/messages.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { EntityJudgmentQueue, type QueuedMessage } from './judgment-queue.js';

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function message(seq: number, arrivedAt: number, userId = 'u1'): QueuedMessage {
  return {
    row: { id: `msg_${seq}`, seq, userId } as MessageRow,
    signal: null,
    raisedInFlight: null,
    arrivedAt,
    recovered: false,
  };
}

function setup(o: { mergeWindowMs?: number; maxPerRequest?: number } = {}) {
  const clock = new VirtualClock();
  const sent: Array<{
    seqs: number[];
    batch: readonly QueuedMessage[];
    done: Deferred;
    signal: AbortSignal;
  }> = [];
  let idle = 0;
  const queue = new EntityJudgmentQueue({
    clock,
    mergeWindowMs: () => o.mergeWindowMs ?? 2000,
    maxPerRequest: () => o.maxPerRequest ?? 20,
    run: async (batch, signal) => {
      const done = deferred();
      sent.push({ seqs: batch.map((m) => m.row.seq), batch, done, signal });
      await done.promise;
    },
    onIdle: () => {
      idle += 1;
    },
  });
  const t0 = clock.now();
  return { clock, queue, sent, t0, idleCount: () => idle };
}

async function tick(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe('EntityJudgmentQueue', () => {
  it('sends a fixed window, then the next one only after the request returns', async () => {
    const q = setup();
    q.queue.add(message(1, q.t0));
    await q.clock.advanceBy(1500);
    q.queue.add(message(2, q.t0 + 1500));
    await q.clock.advanceBy(500);
    expect(q.sent.map((s) => s.seqs)).toEqual([[1, 2]]);
    q.queue.add(message(3, q.t0 + 2000));
    await q.clock.advanceBy(5000);
    expect(q.sent).toHaveLength(1);
    expect(q.queue.has('msg_3')).toBe(true);
    q.sent[0]?.done.resolve();
    await tick();
    expect(q.sent.map((s) => s.seqs)).toEqual([[1, 2], [3]]);
    q.sent[1]?.done.resolve();
    await tick();
    expect(q.queue.busy).toBe(false);
    expect(q.idleCount()).toBe(1);
  });

  it('flushNow sends the open window at once', async () => {
    const q = setup();
    q.queue.add(message(1, q.t0));
    q.queue.flushNow();
    expect(q.sent.map((s) => s.seqs)).toEqual([[1]]);
    q.queue.add(message(2, q.t0 + 100));
    expect(q.queue.pendingAtOrBefore(q.t0)).toBe(true);
    q.sent[0]?.done.resolve();
    await tick();
    expect(q.queue.pendingAtOrBefore(q.t0)).toBe(false);
    expect(q.queue.pendingAtOrBefore(q.t0 + 100)).toBe(true);
    expect(q.queue.latestPendingFrom('u1', 1)?.row.seq).toBe(2);
  });

  it('records a raise on a waiting message as its signal and on a sent one apart', async () => {
    const q = setup({ maxPerRequest: 1 });
    q.queue.add(message(1, q.t0));
    q.queue.add(message(2, q.t0));
    await q.clock.advanceBy(2000);
    expect(q.queue.raiseSignal('msg_1', 'at')).toBe(true);
    expect(q.queue.raiseSignal('msg_2', 'at')).toBe(true);
    expect(q.queue.raiseSignal('msg_9', 'at')).toBe(false);
    expect(q.sent[0]?.batch[0]).toMatchObject({ signal: null, raisedInFlight: 'at' });
    q.sent[0]?.done.resolve();
    await tick();
    expect(q.sent.map((s) => s.seqs)).toEqual([[1], [2]]);
    expect(q.sent[1]?.batch[0]).toMatchObject({ signal: 'at', raisedInFlight: null });
  });

  it('cancel aborts the request in flight, drops the rest and refuses new messages', async () => {
    const q = setup({ maxPerRequest: 1 });
    q.queue.add(message(1, q.t0));
    q.queue.add(message(2, q.t0));
    await q.clock.advanceBy(2000);
    const idle = q.queue.whenIdle();
    q.queue.cancel();
    expect(q.sent[0]?.signal.aborted).toBe(true);
    q.sent[0]?.done.resolve();
    await idle;
    expect(q.sent).toHaveLength(1);
    expect(() => q.queue.add(message(3, q.t0))).toThrow(/cancelled/);
  });
});
