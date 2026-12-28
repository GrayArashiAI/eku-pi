import { DEFAULT_PERSONA_MEMORY_CONFIG, type PersonaMemoryConfig } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { memories } from '../db/schema.js';
import { MessageViewBuilder } from '../messages/message-view.js';
import { JudgmentFixture, shanghai } from '../test-harness/judgment-fixture.js';
import { seedSyntheticChat } from '../test-harness/memory-seed.js';
import { DEFAULT_MAX_OCR_CHARS, DEFAULT_VIEW_OPTIONS } from '../test-harness/view-options.js';
import { applyBatch } from './apply.js';
import { parseExtractAnswer } from './extract-parse.js';
import { buildExtractInput, EXTRACT_EXAMPLE_CONTENTS } from './extract-prompt.js';
import { type CurveSource, curveOf, forgetAt, NEW_ENTRY_FACTOR, review } from './forgetting.js';
import { MemoryRepository } from './repository.js';
import {
  aboutNamesOf,
  type MemoryBookKey,
  type MemoryEntryRow,
  SpanCursorMovedError,
  sourceMessageIdsOf,
} from './types.js';

const cfg: PersonaMemoryConfig = DEFAULT_PERSONA_MEMORY_CONFIG;
const NOW = shanghai('21:30');

const fixtures: JudgmentFixture[] = [];
afterEach(() => {
  for (const fx of fixtures.splice(0)) fx.close();
});

function setup() {
  const fx = JudgmentFixture.create({ capabilities: { memoryEnabled: true } });
  fixtures.push(fx);
  const chat = seedSyntheticChat(fx);
  const repo = new MemoryRepository(fx.handle);
  const key: MemoryBookKey = { groupId: fx.view.groupId, personaId: fx.personaId };
  const span = repo.ensureOpenSpan(fx.view, fx.personaId, NOW);
  repo.raiseRelease(null, span.id, 4605, NOW);
  fx.handle.db.transaction((tx) => repo.advanceCursor(tx, span.id, 0, 4599, NOW), {
    behavior: 'immediate',
  });

  /** Builds the request, runs `meanwhile` as if during it, then applies the answer. */
  const apply = (answer: string, o: { meanwhile?: () => void; cursor?: number } = {}) => {
    const input = buildExtractInput({
      persona: { name: '艾可' },
      ctx: { view: fx.view, selfDisplayName: '艾可' },
      viewBuilder: new MessageViewBuilder(fx.handle, DEFAULT_VIEW_OPTIONS),
      notebook: repo.listActive(key),
      before: chat.before,
      batch: chat.batch,
      after: chat.after,
      maxCharsPerMessage: 1000,
      maxOcrChars: DEFAULT_MAX_OCR_CHARS,
      timeZone: 'Asia/Shanghai',
      handle: fx.handle,
    });
    const parsed = parseExtractAnswer(answer, input, {
      maxChars: 200,
      now: NOW,
      forgetting: cfg,
      examples: EXTRACT_EXAMPLE_CONTENTS,
      personaName: '艾可',
    });
    o.meanwhile?.();
    return applyBatch(repo, fx.handle, {
      key,
      spanId: span.id,
      entityId: fx.entityId,
      cursor: o.cursor ?? 4599,
      fromSeq: 4600,
      toSeq: 4604,
      beforeRows: chat.before.length,
      afterRows: chat.after.length,
      ops: parsed.ops,
      rejected: parsed.rejected,
      answer,
      loaded: input.loaded,
      gate: 0.8,
      attempts: [
        {
          providerId: 'prvA',
          modelId: 'm1',
          durationMs: 10,
          status: 'ok',
          category: null,
          error: null,
          answer,
        },
      ],
      model: {
        providerId: 'prvA',
        modelId: 'm1',
        durationMs: 10,
        inputTokens: 100,
        outputTokens: 20,
      },
      cfg,
      people: input.people,
      now: NOW,
    });
  };
  const entry = (id: string): MemoryEntryRow => {
    const row = repo.get(id);
    if (!row) throw new Error(`No entry ${id}`);
    return row;
  };
  const at = (seq: number): number => {
    const row = chat.rows.get(seq);
    if (!row) throw new Error(`No row m${seq}`);
    return row.createdAt;
  };
  return { fx, chat, repo, key, span, apply, entry, at };
}

describe('applyBatch', () => {
  it('adds an entry whose curve starts at its newest source', () => {
    const { chat, repo, key, apply, at } = setup();
    const done = apply('新增｜个人｜u1｜m4603｜阿澄的生日是 12 月 23 日');
    const [added] = done.applied;
    if (added?.op !== 'add') throw new Error('expected an add');
    const row = repo.get(added.memoryId);
    expect(row).toMatchObject({
      category: 'personal',
      content: '阿澄的生日是 12 月 23 日',
      origin: 'extracted',
      status: 'active',
      sourceLastMsgAt: at(4603),
      lastReviewedAt: at(4603),
      halfLifeFactor: NEW_ENTRY_FACTOR,
      reviewCount: 0,
      createdAt: NOW,
    });
    expect(row && aboutNamesOf(row)).toEqual({ [chat.users.achen]: '阿澄' });
    expect(row && sourceMessageIdsOf(row)).toEqual([chat.rows.get(4603)?.id]);
    expect(repo.listActive(key)).toHaveLength(4);
  });

  it('rewrites an entry, reviewing it at the source time and refreshing names', () => {
    const { chat, apply, entry, at } = setup();
    const before = chat.entries.meme;
    apply('改写｜2｜群梗｜u7｜m4601｜大家管阿光叫「闪退王」');
    const after = entry(before.id);
    const expected = review(before, at(4601), cfg.reviewFactorMention, cfg);
    expect(after).toMatchObject({
      content: '大家管阿光叫「闪退王」',
      halfLifeFactor: expected.halfLifeFactor,
      lastReviewedAt: at(4601),
      sourceLastMsgAt: at(4601),
      reviewCount: 1,
      updatedAt: NOW,
    });
    expect(after.halfLifeFactor).toBeGreaterThan(before.halfLifeFactor);
    expect(aboutNamesOf(after)).toEqual({ [chat.users.aguang]: '阿光' });
    expect(sourceMessageIdsOf(after)).toEqual([chat.rows.get(4601)?.id]);
  });

  it('restarts the half-life from the new category when a rewrite changes it', () => {
    const { chat, apply, entry, at } = setup();
    const before = chat.entries.nagoya;
    apply('改写｜1｜一时｜u3｜m4600｜小明 2026-12-19 说名古屋的房子退了');
    const expected = review(
      {
        category: 'ephemeral_event',
        lastReviewedAt: before.lastReviewedAt,
        halfLifeFactor: NEW_ENTRY_FACTOR,
      },
      at(4600),
      cfg.reviewFactorMention,
      cfg,
    );
    expect(entry(before.id)).toMatchObject({
      category: 'ephemeral_event',
      halfLifeFactor: expected.halfLifeFactor,
      lastReviewedAt: at(4600),
    });
  });

  it('merges entries into a new one that keeps the longest-lasting reviewed curve', () => {
    const { chat, repo, apply, entry, at } = setup();
    const { nagoya, meme } = chat.entries;
    const done = apply('合并｜1,2｜个人｜u3,u7｜m4600,m4601｜小明搬到了大阪，阿光被叫「闪退王」');
    const [merged] = done.applied;
    if (merged?.op !== 'merge') throw new Error('expected a merge');
    // Both parts are reviewed as entries of the merged one's category.
    const parts = [nagoya, meme].map((p): CurveSource => {
      const start: CurveSource = { ...p, category: 'personal' };
      return { ...start, ...review(start, at(4601), cfg.reviewFactorMention, cfg) };
    });
    const lasts = (p: CurveSource) => forgetAt(curveOf(p, cfg), cfg.forgetClarityThreshold);
    const best = parts.reduce((a, b) => (lasts(b) > lasts(a) ? b : a));
    expect(repo.get(merged.memoryId)).toMatchObject({
      category: 'personal',
      halfLifeFactor: best.halfLifeFactor,
      lastReviewedAt: best.lastReviewedAt,
      reviewCount: 1,
      sourceLastMsgAt: at(4601),
    });
    expect(merged.halfLifeAfter).toBe(curveOf(best, cfg).halfLifeDays);
    expect(merged.fromIds).toEqual([nagoya.id, meme.id]);
    for (const part of [nagoya, meme]) {
      expect(entry(part.id)).toMatchObject({
        status: 'merged',
        endReason: 'merged',
        mergedIntoId: merged.memoryId,
        endedAt: NOW,
      });
    }
  });

  it('never moves a merged curve back behind a recall review after the source time', () => {
    const { fx, chat, repo, apply } = setup();
    const { meme } = chat.entries;
    const recalledAt = shanghai('21:20');
    // A recall during the request: newer than every source of the batch, and long-lived.
    const recalled = { lastReviewedAt: recalledAt, halfLifeFactor: 6 };
    const done = apply('合并｜1,2｜群梗｜u3,u7｜m4600｜小明和阿光的老梗', {
      meanwhile: () => {
        fx.handle.db.update(memories).set(recalled).where(eq(memories.id, meme.id)).run();
      },
    });
    const [merged] = done.applied;
    if (merged?.op !== 'merge') throw new Error('expected a merge');
    expect(repo.get(merged.memoryId)).toMatchObject({
      lastReviewedAt: recalledAt,
      halfLifeFactor: 6,
    });
  });

  it('deletes an entry', () => {
    const { chat, apply, entry } = setup();
    const done = apply('删除｜2｜m4601');
    expect(done.applied).toEqual([
      { op: 'delete', memoryId: chat.entries.meme.id, content: '大家管老光叫「闪退王」' },
    ]);
    expect(entry(chat.entries.meme.id)).toMatchObject({
      status: 'deleted',
      endReason: 'model_delete',
      endedAt: NOW,
    });
  });

  it('rejects an op whose entry the owner changed during the request', () => {
    const { fx, chat, apply, entry } = setup();
    const { nagoya, meme } = chat.entries;
    const answer = [
      '改写｜1｜个人｜u3｜m4600｜小明搬到了大阪',
      '删除｜2｜m4601',
      '新增｜个人｜u1｜m4603｜阿澄的生日是 12 月 23 日',
    ].join('\n');
    for (const change of [
      { content: '小明住在名古屋市' },
      { isKept: true },
      { status: 'deleted', endReason: 'owner_delete', endedAt: NOW },
    ]) {
      const fresh = setup();
      const done = fresh.apply(answer, {
        meanwhile: () => {
          fresh.fx.handle.db
            .update(memories)
            .set(change)
            .where(eq(memories.id, fresh.chat.entries.nagoya.id))
            .run();
        },
      });
      expect(done.applied.map((a) => a.op)).toEqual(['delete', 'add']);
      expect(done.rejected).toEqual([
        { line: '改写｜1｜个人｜u3｜m4600｜小明搬到了大阪', reason: 'entry_changed' },
      ]);
      expect(fresh.entry(fresh.chat.entries.nagoya.id).content).not.toBe('小明搬到了大阪');
    }
    // A recall review only moves the curve, which is not what the model read.
    const done = apply(answer, {
      meanwhile: () => {
        fx.handle.db
          .update(memories)
          .set({ lastReviewedAt: shanghai('21:20'), halfLifeFactor: 1.5, reviewCount: 1 })
          .where(eq(memories.id, nagoya.id))
          .run();
      },
    });
    expect(done.rejected).toEqual([]);
    expect(entry(nagoya.id)).toMatchObject({
      content: '小明搬到了大阪',
      lastReviewedAt: shanghai('21:20'),
      reviewCount: 2,
    });
    expect(entry(meme.id).status).toBe('deleted');
  });

  it('leaves kept entries alone', () => {
    const { chat, apply, entry } = setup();
    const done = apply('改写｜3｜对我｜u1｜m4603｜阿澄让我叫她阿澄姐\n删除｜2｜m4601');
    expect(done.rejected.map((r) => r.reason)).toEqual(['unknown_entry']);
    expect(entry(chat.entries.kept.id)).toEqual(chat.entries.kept);
  });

  it('moves the cursor, resets the run state and logs the batch with its entries', () => {
    const { fx, repo, key, span, apply } = setup();
    fx.handle.db.transaction(
      (tx) =>
        repo.setRunState(
          tx,
          span.id,
          { batchFailures: 2, failureStreak: 1, lastError: 'x', nextAttemptAt: 1 },
          NOW,
        ),
      { behavior: 'immediate' },
    );
    const done = apply('新增｜个人｜u1｜m4603｜阿澄的生日是 12 月 23 日\n补充｜x');
    expect(repo.getSpan(span.id)).toMatchObject({
      extractedToSeq: 4604,
      batchFailures: 0,
      failureStreak: 0,
      lastError: null,
      nextAttemptAt: null,
    });
    const [added] = done.applied;
    const logs = repo.listLogs({ key, limit: 10 }).items;
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      action: 'extract',
      entityId: fx.entityId,
      modelUsed: 'prvA/m1',
      detail: {
        action: 'extract',
        spanId: span.id,
        fromSeq: 4600,
        toSeq: 4604,
        beforeRows: 1,
        afterRows: 1,
        gate: 0.8,
        applied: done.applied,
        rejected: [{ line: '补充｜x', reason: 'unknown_op' }],
      },
    });
    expect(repo.listLogs({ key, memoryId: added?.memoryId, limit: 10 }).items).toHaveLength(1);
  });

  it('writes nothing when the cursor moved', () => {
    const { repo, key, span, apply } = setup();
    expect(() =>
      apply('新增｜个人｜u1｜m4603｜阿澄的生日是 12 月 23 日', { cursor: 4590 }),
    ).toThrow(SpanCursorMovedError);
    expect(repo.listActive(key)).toHaveLength(3);
    expect(repo.listLogs({ key, limit: 10 }).items).toEqual([]);
    expect(repo.getSpan(span.id)?.extractedToSeq).toBe(4599);
  });
});
