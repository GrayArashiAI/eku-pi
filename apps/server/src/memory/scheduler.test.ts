import { DEFAULT_PERSONA_MEMORY_CONFIG, DEFAULT_PERSONA_MEMORY_SETTINGS } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageRepository } from '../db/messages.js';
import { entities, memories } from '../db/schema.js';
import type { ConversationScope } from '../pi/hooks.js';
import { shanghai } from '../test-harness/judgment-fixture.js';
import {
  MemoryRig,
  type MemoryRigOptions,
  seedMemoryChat,
  seedMemoryEntries,
  userTextOf,
} from '../test-harness/memory-seed.js';
import { MemoryExtractor } from './extractor.js';
import { curveOf, forgetAt, MS_PER_DAY } from './forgetting.js';
import { MemoryService } from './service.js';

const rigs: MemoryRig[] = [];
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  for (const r of rigs.splice(0)) await r.close();
});

function rig(opts: MemoryRigOptions = {}): MemoryRig {
  const r = new MemoryRig(opts);
  rigs.push(r);
  return r;
}

const T0 = shanghai('08:00');

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

function scopeOf(r: MemoryRig): ConversationScope {
  return {
    entityId: r.fx.entityId,
    groupId: r.fx.view.groupId,
    accountId: r.fx.view.accountId,
    personaId: r.fx.personaId,
  };
}

function spy<T extends object, K extends keyof T>(target: T, method: K) {
  // biome-ignore lint/suspicious/noExplicitAny: vi.spyOn's overloads do not narrow a generic key.
  const s = vi.spyOn(target as any, method as any);
  cleanups.push(() => s.mockRestore());
  return s;
}

describe('entry points', () => {
  it('runs after a compaction, a reset and a prompt change release the span', async () => {
    for (const reason of ['compaction', 'reset', 'prompt_change'] as const) {
      const r = rig();
      const a = r.fx.member({ nickname: '甲' });
      r.chat([a], 6, T0);
      r.service.extract({ scope: scopeOf(r), reason, leftToSeq: 5 });
      await r.service.whenIdle();
      expect([reason, r.batchSeqs()]).toEqual([reason, [range(1, 5)]]);
      expect(r.logs('position').map((l) => l.detail)).toMatchObject([
        { reason, leftToSeq: 5, releaseToSeq: 5 },
      ]);
      expect(r.span().extractedToSeq).toBe(5);
    }
  });

  it('reads the newest rows too once an account switch dropped her context', async () => {
    const r = rig();
    const a = r.fx.member({ nickname: '甲' });
    r.chat([a], 6, T0);
    // Her context goes on: nothing is read yet.
    r.service.releaseForEntities([r.fx.entityId], 'manual');
    await r.service.whenIdle();
    expect(r.logs('position')).toEqual([]);
    expect(r.requests).toEqual([]);

    r.service.releaseForEntities([r.fx.entityId], 'account_switch');
    await r.service.whenIdle();
    expect(r.logs('position').map((l) => l.detail)).toMatchObject([
      { reason: 'account_switch', leftToSeq: 6, releaseToSeq: 6 },
    ]);
    expect(r.batchSeqs()).toEqual([range(1, 6)]);
  });

  it('reads the rows after a reset with the next end of a context, each row once', async () => {
    const r = rig();
    const a = r.fx.member({ nickname: '甲' });
    r.chat([a], 20, T0);
    r.service.extract({ scope: scopeOf(r), reason: 'reset', leftToSeq: 20 });
    await r.service.whenIdle();
    r.chat([a], 20, T0 + 60_000);
    // Rows of the new context are not read while it goes on.
    r.service.releaseForEntities([r.fx.entityId], 'manual');
    r.service.requestRun(r.book);
    await r.service.whenIdle();
    expect(r.batchSeqs()).toEqual([range(1, 20)]);

    r.service.extract({ scope: scopeOf(r), reason: 'compaction', leftToSeq: 35 });
    await r.service.whenIdle();
    expect(r.batchSeqs()).toEqual([range(1, 20), range(21, 35)]);
  });

  it('releases a backlog once enough rows pile up beyond the kept-back ones', async () => {
    const r = rig({ memoryConfig: { backlogMessages: 10, keepRecentUnextracted: 5 } });
    const a = r.fx.member({ nickname: '甲' });
    const count = spy(MessageRepository.prototype, 'countInView');
    expect(r.repo.getOpenSpan(r.fx.view)).toBeUndefined();
    for (let i = 1; i <= 14; i += 1) {
      const [row] = r.chat([a], 1, T0 + i * 1000);
      r.service.noteInbound(r.fx.entity(), row?.seq ?? 0);
    }
    // A chat that never had a session gets its span from the first check.
    expect(r.span()).toMatchObject({ startAfterSeq: 0, releaseToSeq: 0 });
    // Below the seq bound no row is counted.
    expect(count).not.toHaveBeenCalled();
    const [row] = r.chat([a], 1, T0 + 15_000);
    r.service.noteInbound(r.fx.entity(), row?.seq ?? 0);
    expect(count).toHaveBeenCalledTimes(1);
    expect(r.logs('position').map((l) => l.detail)).toMatchObject([
      { reason: 'backlog', leftToSeq: 15, releaseToSeq: 10 },
    ]);
    await r.service.whenIdle();
    // The newest rows stay for a later release.
    expect(r.batchSeqs()).toEqual([range(1, 10)]);
  });

  it('never releases a backlog while her cursor follows the chat', async () => {
    const r = rig({ memoryConfig: { backlogMessages: 10, keepRecentUnextracted: 5 } });
    const a = r.fx.member({ nickname: '甲' });
    const count = spy(MessageRepository.prototype, 'countInView');
    for (let i = 1; i <= 40; i += 1) {
      const [row] = r.chat([a], 1, T0 + i * 1000);
      r.handle.db
        .update(entities)
        .set({ lastDeliveredSeq: row?.seq })
        .where(eq(entities.id, r.fx.entityId))
        .run();
      r.service.noteInbound(r.fx.entity(), row?.seq ?? 0);
    }
    await r.service.whenIdle();
    expect(r.logs('position')).toEqual([]);
    expect(r.requests).toEqual([]);
    expect(count).not.toHaveBeenCalled();
  });

  it('counts only rows of the view toward a backlog', async () => {
    const r = rig({ memoryConfig: { backlogMessages: 10, keepRecentUnextracted: 5 } });
    const a = r.fx.member({ nickname: '甲' });
    const other = r.secondAccount();
    let released: number | null = null;
    for (let i = 1; i <= 15; i += 1) {
      seedMemoryChat(r.handle, {
        groupId: r.fx.view.groupId,
        accountId: other,
        rows: [{ from: a, text: '别的账号', at: T0 + i * 1000 }],
      });
      const [row] = r.chat([a], 1, T0 + i * 1000 + 500);
      r.service.noteInbound(r.fx.entity(), row?.seq ?? 0);
      if (released === null && r.logs('position').length > 0) released = i;
    }
    expect(released).toBe(15);
    expect(r.logs('position')[0]?.detail).toMatchObject({ leftToSeq: 30, releaseToSeq: 20 });
  });

  it('keeps the rows that can still be in her context back from 立即整理', async () => {
    const r = rig();
    const a = r.fx.member({ nickname: '甲' });
    r.chat([a], 60, T0);
    r.service.releaseForEntities([r.fx.entityId], 'manual');
    expect(r.logs('position').map((l) => l.detail)).toMatchObject([
      { reason: 'manual', leftToSeq: 60, releaseToSeq: 10 },
    ]);
    await r.service.whenIdle();
    expect(r.batchSeqs()).toEqual([range(1, 10)]);
    expect(() => r.service.releaseForEntities(['ent_missing'], 'manual')).toThrow(/Unknown entity/);
  });

  it('releases nothing and runs nothing for a persona with memory off', async () => {
    const r = rig({ memoryConfig: { backlogMessages: 1, keepRecentUnextracted: 0 } });
    r.setPersonaMemory(false);
    const a = r.fx.member({ nickname: '甲' });
    const rows = r.chat([a], 5, T0);
    r.service.extract({ scope: scopeOf(r), reason: 'reset', leftToSeq: 5 });
    r.service.releaseForEntities([r.fx.entityId], 'manual');
    for (const row of rows) r.service.noteInbound(r.fx.entity(), row.seq);
    await r.service.whenIdle();
    expect(r.logs()).toEqual([]);
    expect(r.requests).toEqual([]);
    expect(r.span().releaseToSeq).toBe(0);
  });
});

describe('scheduling', () => {
  it('puts a book that used up its batches behind the next requested book', async () => {
    const r = rig({ memoryConfig: { extractBatchSize: 2 } });
    const a = r.fx.member({ nickname: '甲' });
    r.chat([a], 10, T0);
    const other = r.otherChat('g2', '丙');
    seedMemoryChat(r.handle, {
      ...other.view,
      rows: [
        { from: other.userId, text: '丙的第一句', at: T0 },
        { from: other.userId, text: '丙的第二句', at: T0 + 1000 },
      ],
    });
    r.release(10);
    r.release(2, other.view);
    r.service.requestRun(r.book);
    r.service.requestRun(other.book);
    // A second request for a queued book changes nothing.
    r.service.requestRun(other.book);
    await r.service.whenIdle();
    const order = r.requests.map((req) => (userTextOf(req).includes('丙') ? 'other' : 'fixture'));
    expect(order).toEqual(['fixture', 'fixture', 'fixture', 'other', 'fixture', 'fixture']);
    expect(r.span().extractedToSeq).toBe(10);
  });

  it('runs a book once at a time and again after a request during its run', async () => {
    const r = rig();
    const a = r.fx.member({ nickname: '甲' });
    r.chat([a], 5, T0);
    r.release(5);
    const runs = spy(MemoryExtractor.prototype, 'run');
    let answer: () => void = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    r.respond = () => ({ text: '无', waitFor: answered });
    r.service.requestRun(r.book);
    await r.waitForRequests(1);
    expect(r.service.isRunning(r.book)).toBe(true);
    r.service.requestRun(r.book);
    expect(runs).toHaveBeenCalledTimes(1);
    answer();
    await r.service.whenIdle();
    expect(runs).toHaveBeenCalledTimes(2);
    expect(r.service.isRunning(r.book)).toBe(false);
    expect(r.requests).toHaveLength(1);
  });

  it('holds a group: its running book is aborted, and its books start again only after the hold', async () => {
    const r = rig();
    const a = r.fx.member({ nickname: '甲' });
    r.chat([a], 5, T0);
    r.release(5);
    const other = r.otherChat('g2', '丙');
    seedMemoryChat(r.handle, {
      ...other.view,
      rows: [{ from: other.userId, text: '丙的一句', at: T0 }],
    });
    r.release(1, other.view);
    r.respond = () => (r.requests.length === 1 ? { hang: true } : { text: '无' });
    r.service.requestRun(r.book);
    await r.waitForRequests(1);

    await r.service.quiesceGroup(r.fx.view.groupId, async () => {
      expect(r.service.isRunning(r.book)).toBe(false);
      r.service.requestRun(r.book);
      r.service.requestRun(other.book);
      await r.service.whenIdle();
      expect(r.requests.map((req) => userTextOf(req).includes('丙'))).toEqual([false, true]);
    });
    await r.service.whenIdle();
    // The aborted batch wrote nothing and is read again after the hold.
    expect(r.batchSeqs()).toEqual([range(1, 5), [1], range(1, 5)]);
    expect(r.span().extractedToSeq).toBe(5);
    expect(r.logs('extract_failed')).toEqual([]);
  });

  it('retries a waiting span when its nextAttemptAt comes', async () => {
    const r = rig();
    const a = r.fx.member({ nickname: '甲' });
    r.chat([a], 5, T0);
    r.release(5);
    r.respond = () => ({ status: 503 });
    r.service.requestRun(r.book);
    await r.service.whenIdle();
    expect(r.span()).toMatchObject({ extractedToSeq: 0, failureStreak: 1 });
    r.respond = () => ({ text: '无' });
    await r.clock.advanceBy(599_000);
    await r.service.whenIdle();
    expect(r.requests).toHaveLength(1);
    await r.clock.advanceBy(1000);
    await r.service.whenIdle();
    expect(r.requests).toHaveLength(2);
    expect(r.span()).toMatchObject({ extractedToSeq: 5, failureStreak: 0 });
  });
});

describe('restart recovery', () => {
  function startAnother(r: MemoryRig): MemoryService {
    const service = new MemoryService({ ...r.options, repo: r.repo });
    cleanups.push(() => service.stop());
    service.start();
    return service;
  }

  it('repeats a batch whose request a stop aborted', async () => {
    const r = rig();
    const a = r.fx.member({ nickname: '甲' });
    r.chat([a], 5, T0);
    r.release(5);
    r.respond = () => ({ hang: true });
    r.service.requestRun(r.book);
    await r.waitForRequests(1);
    await r.service.stop();
    expect(r.span().extractedToSeq).toBe(0);
    expect(r.logs()).toEqual([]);

    r.respond = () => ({ text: '无' });
    const next = startAnother(r);
    await next.whenIdle();
    expect(r.batchSeqs()).toEqual([range(1, 5), range(1, 5)]);
    expect(r.span().extractedToSeq).toBe(5);
  });

  it('honours a nextAttemptAt in the future and leaves finished books alone', async () => {
    const r = rig();
    const a = r.fx.member({ nickname: '甲' });
    r.chat([a], 5, T0);
    const span = r.release(5);
    const now = r.clock.now();
    r.repo.setRunState(null, span.id, { nextAttemptAt: now + 3_600_000 }, now);
    const other = r.otherChat('g2', '丙');
    r.release(0, other.view);
    const runs = spy(MemoryExtractor.prototype, 'run');
    const next = startAnother(r);
    await next.whenIdle();
    expect(runs).not.toHaveBeenCalled();
    await r.clock.advanceBy(3_600_000);
    await next.whenIdle();
    expect(runs).toHaveBeenCalledTimes(1);
    expect(r.batchSeqs()).toEqual([range(1, 5)]);
  });

  it('compacts a book over its cap on start, and leaves one whose persona has memory off', async () => {
    const r = rig({ memoryConfig: { maxEntriesPerNotebook: 10 } });
    const a = r.fx.member({ nickname: '甲' });
    seedMemoryEntries(
      r.handle,
      r.book,
      Array.from({ length: 11 }, (_, i) => ({
        category: 'group_meme' as const,
        content: `第${i + 1}个梗`,
        about: 'group' as const,
        sourceAt: T0 + i * 60_000,
      })),
    );
    // Released rows whose retry is still ahead: the book is run for its cap at once all the same,
    // and the rows wait for their retry.
    r.chat([a], 5, T0);
    const span = r.release(5);
    r.repo.setRunState(null, span.id, { nextAttemptAt: r.clock.now() + 3_600_000 }, r.clock.now());
    r.respond = () => ({ text: '无' });

    r.setPersonaMemory(false);
    const runs = spy(MemoryExtractor.prototype, 'run');
    const off = startAnother(r);
    await off.whenIdle();
    expect(runs).not.toHaveBeenCalled();
    await off.stop();

    r.setPersonaMemory(true);
    const next = startAnother(r);
    await next.whenIdle();
    expect(runs).toHaveBeenCalledTimes(1);
    expect(r.prompts()).toEqual(['compact']);
    // floor(10 × 5/6) = 8.
    expect(r.repo.listActive(r.book)).toHaveLength(8);
    expect(r.repo.getSpan(span.id)?.extractedToSeq).toBe(0);

    await r.clock.advanceBy(3_600_000);
    await next.whenIdle();
    expect(runs).toHaveBeenCalledTimes(2);
    expect(r.prompts()).toEqual(['compact', 'extract']);
    expect(r.batchSeqs()).toEqual([range(1, 5)]);
    expect(r.repo.getSpan(span.id)?.extractedToSeq).toBe(5);
  });

  it('starts once', () => {
    const r = rig();
    r.service.start();
    expect(() => r.service.start()).toThrow(/starts once/);
  });
});

describe('forget sweep', () => {
  it('ends faded entries every forgetSweepIntervalMin, dated when they crossed the line', async () => {
    const r = rig({ settings: { forgetSweepIntervalMin: 60 } });
    const now = r.clock.now();
    const cfg = DEFAULT_PERSONA_MEMORY_CONFIG;
    const fadeDays = DEFAULT_PERSONA_MEMORY_SETTINGS.forgetAfterDays.news;
    // Crosses the line 100 minutes from now.
    const sourceAt = Math.round(now - fadeDays * MS_PER_DAY + 100 * 60_000);
    const [fading, kept] = seedMemoryEntries(r.handle, r.book, [
      { category: 'news', content: '快要淡忘的新闻', about: 'group', sourceAt },
      { category: 'news', content: '置顶的新闻', about: 'group', sourceAt, isKept: true },
    ]);
    if (!fading || !kept) throw new Error('entries missing');
    r.service.start();
    await r.clock.advanceBy(60 * 60_000);
    expect(r.repo.get(fading.id)?.status).toBe('active');
    await r.clock.advanceBy(60 * 60_000);
    const ended = forgetAt(curveOf(fading, cfg), cfg.forgetClarityThreshold);
    expect(r.repo.get(fading.id)).toMatchObject({
      status: 'forgotten',
      endReason: 'faded',
      endedAt: ended,
    });
    expect(r.repo.get(kept.id)?.status).toBe('active');
    expect(r.logs('forget').map((l) => l.detail)).toEqual([
      {
        action: 'forget',
        memoryId: fading.id,
        category: 'news',
        halfLifeDays: cfg.halfLifeDays.news,
        lastReviewedAt: sourceAt,
        forgetAt: ended,
      },
    ]);
  });

  it('runs a closed span left idle without an extraction model once the model is configured', async () => {
    const r = rig({ settings: { forgetSweepIntervalMin: 1 } });
    const a = r.fx.member({ nickname: '甲' });
    r.service.sessionStarting(scopeOf(r));
    r.chat([a], 5, T0);
    const configured = r.fx.entity().modelGroupId;
    r.unconfigure();
    r.service.start();
    // The fixture persona's span closes at m5 when another persona's session starts.
    r.service.sessionStarting({ ...scopeOf(r), personaId: r.addPersona('乙') });
    await r.service.whenIdle();
    expect(r.alertCodes()).toContain('MEMORY_EXTRACT_UNCONFIGURED');
    expect(r.requests).toEqual([]);

    r.handle.db
      .update(entities)
      .set({ modelGroupId: configured })
      .where(eq(entities.id, r.fx.entityId))
      .run();
    await r.clock.advanceBy(60_000);
    await r.service.whenIdle();
    expect(r.batchSeqs()).toEqual([range(1, 5)]);
    expect(r.repo.listSpans(r.book)[0]).toMatchObject({ endSeq: 5, extractedToSeq: 5 });
    // A book with nothing released left is not run again.
    const runs = spy(MemoryExtractor.prototype, 'run');
    await r.clock.advanceBy(60_000);
    await r.service.whenIdle();
    expect(runs).not.toHaveBeenCalled();
  });

  it('runs a span closed while memory was off once memory is turned on', async () => {
    const r = rig({ settings: { forgetSweepIntervalMin: 1 } });
    const a = r.fx.member({ nickname: '甲' });
    r.service.sessionStarting(scopeOf(r));
    r.chat([a], 5, T0);
    r.setPersonaMemory(false);
    r.service.memorySwitched(r.fx.personaId, false);
    r.service.start();
    r.service.sessionStarting({ ...scopeOf(r), personaId: r.addPersona('乙') });
    await r.clock.advanceBy(60_000);
    await r.service.whenIdle();
    expect(r.requests).toEqual([]);

    r.setPersonaMemory(true);
    await r.clock.advanceBy(60_000);
    await r.service.whenIdle();
    expect(r.batchSeqs()).toEqual([range(1, 5)]);
  });

  it('leaves a span that waits for its retry time to its timer', async () => {
    const r = rig({
      settings: { forgetSweepIntervalMin: 1 },
    });
    const a = r.fx.member({ nickname: '甲' });
    r.chat([a], 5, T0);
    const span = r.release(5);
    const now = r.clock.now();
    r.repo.setRunState(null, span.id, { nextAttemptAt: now + 10 * 60_000 }, now);
    const runs = spy(MemoryExtractor.prototype, 'run');
    r.service.start();
    await r.clock.advanceBy(9 * 60_000);
    await r.service.whenIdle();
    expect(runs).not.toHaveBeenCalled();
    await r.clock.advanceBy(60_000);
    await r.service.whenIdle();
    expect(runs).toHaveBeenCalledTimes(1);
    expect(r.batchSeqs()).toEqual([range(1, 5)]);
  });

  it('skips books whose persona has memory off', async () => {
    const r = rig({ settings: { forgetSweepIntervalMin: 1 } });
    const [old] = seedMemoryEntries(r.handle, r.book, [
      {
        category: 'news',
        content: '早就淡忘的新闻',
        about: 'group',
        sourceAt: T0 - 30 * MS_PER_DAY,
      },
    ]);
    r.setPersonaMemory(false);
    r.service.start();
    await r.clock.advanceBy(60_000);
    expect(r.repo.get(old?.id ?? '')?.status).toBe('active');
    r.setPersonaMemory(true);
    await r.clock.advanceBy(60_000);
    expect(r.repo.get(old?.id ?? '')?.status).toBe('forgotten');
    expect(r.handle.db.select().from(memories).all()).toHaveLength(1);
  });
});
