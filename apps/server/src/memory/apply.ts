import type {
  AppliedOp,
  MemoryCategory,
  OneShotAttemptRecord,
  PersonaMemoryConfig,
  RejectedLine,
} from '@eku-pi/shared';
import type { DatabaseHandle } from '../db/database.js';
import type { OneShotAttempt } from '../pi/one-shot.js';
import { curveOf, forgetAt, NEW_ENTRY_FACTOR, type ReviewState, review } from './forgetting.js';
import type { PersonLabel } from './render.js';
import type { MemoryRepository, Tx } from './repository.js';
import {
  type About,
  type EntrySnapshot,
  type ExtractOp,
  type MemoryBookKey,
  type MemoryEntryRow,
  matchesSnapshot,
  sourceMessageIdsOf,
} from './types.js';

export interface ApplyBatchInput {
  key: MemoryBookKey;
  spanId: string;
  entityId: string;
  /** Where the span's cursor stood when the batch was read. */
  cursor: number;
  /** First and last seq of the batch; the cursor moves to toSeq. */
  fromSeq: number;
  toSeq: number;
  beforeRows: number;
  afterRows: number;
  ops: readonly ExtractOp[];
  rejected: readonly RejectedLine[];
  /** null: the gate kept the batch from the extraction model. */
  answer: string | null;
  loaded: ReadonlyMap<string, EntrySnapshot>;
  gate: number | null;
  attempts: readonly OneShotAttempt[];
  /** The answering extraction step, or the gate's decision step for a gated-out batch. */
  model: {
    providerId: string;
    modelId: string;
    durationMs: number;
    inputTokens: number;
    outputTokens: number;
  } | null;
  cfg: PersonaMemoryConfig;
  people: Map<string, PersonLabel>;
  now: number;
}

export function attemptRecords(attempts: readonly OneShotAttempt[]): OneShotAttemptRecord[] {
  return attempts.map((a) => ({
    providerId: a.providerId,
    modelId: a.modelId,
    durationMs: a.durationMs,
    status: a.status,
    category: a.category,
    error: a.error,
    answer: a.answer,
  }));
}

/** The about columns of a written entry, each person named as `people` names them now. */
export function aboutColumns(about: About, people: ReadonlyMap<string, PersonLabel>) {
  if (about.group) {
    return { aboutGroup: true, aboutUserIdsJson: '[]', aboutNamesJson: '{}' };
  }
  const names: Record<string, string> = {};
  for (const id of about.userIds) {
    const person = people.get(id);
    if (!person) throw new Error(`About user ${id} was not loaded for the batch`);
    names[id] = person.name;
  }
  return {
    aboutGroup: false,
    aboutUserIdsJson: JSON.stringify(about.userIds),
    aboutNamesJson: JSON.stringify(names),
  };
}

export function union(...lists: ReadonlyArray<readonly string[]>): string[] {
  return [...new Set(lists.flat())];
}

/**
 * What a mention makes of the entry's curve as one of `category`: when the line moves the entry
 * there from another category, its half-life restarts from the new one's before the review.
 */
function mentionReview(
  entry: MemoryEntryRow,
  category: MemoryCategory,
  at: number,
  cfg: PersonaMemoryConfig,
): ReviewState {
  const halfLifeFactor = entry.category === category ? entry.halfLifeFactor : NEW_ENTRY_FACTOR;
  const start = { category, lastReviewedAt: entry.lastReviewedAt, halfLifeFactor };
  return review(start, at, cfg.reviewFactorMention, cfg);
}

/**
 * The entry as the model was shown it, read inside the transaction; null when the owner edited,
 * pinned or deleted it, or another writer changed it, while the request ran. Curve fields are
 * not compared: a recall review meanwhile does not change what the model read.
 */
export function unchangedEntry(
  repo: MemoryRepository,
  id: string,
  loaded: ReadonlyMap<string, EntrySnapshot>,
): MemoryEntryRow | null {
  const snapshot = loaded.get(id);
  if (!snapshot) throw new Error(`Entry ${id} was not shown to the model`);
  const row = repo.get(id);
  return row && matchesSnapshot(row, snapshot) ? row : null;
}

function applyOp(
  repo: MemoryRepository,
  tx: Tx,
  op: ExtractOp,
  input: ApplyBatchInput,
): AppliedOp | null {
  const { cfg, now, key } = input;
  switch (op.op) {
    case 'add': {
      const added = repo.insertEntry(tx, {
        groupId: key.groupId,
        personaId: key.personaId,
        category: op.category,
        content: op.content,
        ...aboutColumns(op.about, input.people),
        sourceMessageIdsJson: JSON.stringify(op.sourceIds),
        sourceLastMsgAt: op.sourceAt,
        lastReviewedAt: op.sourceAt,
        halfLifeFactor: NEW_ENTRY_FACTOR,
        origin: 'extracted',
        createdAt: now,
        updatedAt: now,
      });
      return {
        op: 'add',
        memoryId: added.id,
        content: added.content,
        ownerWordReplaced: op.ownerWordReplaced,
      };
    }
    case 'rewrite': {
      const row = unchangedEntry(repo, op.entryId, input.loaded);
      if (!row) return null;
      const reviewed = mentionReview(row, op.category, op.sourceAt, cfg);
      const updated = repo.rewriteEntry(
        tx,
        row.id,
        {
          category: op.category,
          content: op.content,
          ...aboutColumns(op.about, input.people),
          sourceMessageIdsJson: JSON.stringify(union(sourceMessageIdsOf(row), op.sourceIds)),
          sourceLastMsgAt: Math.max(row.sourceLastMsgAt, op.sourceAt),
          ...reviewed,
          reviewCount: row.reviewCount + 1,
        },
        now,
      );
      return {
        op: 'rewrite',
        memoryId: row.id,
        before: row.content,
        after: updated.content,
        halfLifeBefore: curveOf(row, cfg).halfLifeDays,
        halfLifeAfter: curveOf(updated, cfg).halfLifeDays,
        ownerWordReplaced: op.ownerWordReplaced,
      };
    }
    case 'merge': {
      const parts: MemoryEntryRow[] = [];
      for (const id of op.entryIds) {
        const row = unchangedEntry(repo, id, input.loaded);
        if (!row) return null;
        parts.push(row);
      }
      // Every part came up again; the merged entry keeps the curve that lasts longest, so a part
      // reviewed after the batch's messages (a recall during a backfill) never moves it back.
      let best: { reviewed: ReviewState; at: number } | null = null;
      for (const part of parts) {
        const reviewed = mentionReview(part, op.category, op.sourceAt, cfg);
        const at = forgetAt(
          curveOf({ category: op.category, ...reviewed }, cfg),
          cfg.forgetClarityThreshold,
        );
        if (best === null || at > best.at) best = { reviewed, at };
      }
      if (best === null) throw new Error('A merge has no parts');
      const merged = repo.insertEntry(tx, {
        groupId: key.groupId,
        personaId: key.personaId,
        category: op.category,
        content: op.content,
        ...aboutColumns(op.about, input.people),
        sourceMessageIdsJson: JSON.stringify(
          union(...parts.map((p) => sourceMessageIdsOf(p)), op.sourceIds),
        ),
        sourceLastMsgAt: Math.max(op.sourceAt, ...parts.map((p) => p.sourceLastMsgAt)),
        ...best.reviewed,
        reviewCount: Math.max(...parts.map((p) => p.reviewCount)) + 1,
        origin: 'extracted',
        createdAt: now,
        updatedAt: now,
      });
      repo.markEnded(
        tx,
        parts.map((p) => p.id),
        'merged',
        'merged',
        now,
        merged.id,
      );
      return {
        op: 'merge',
        memoryId: merged.id,
        fromIds: parts.map((p) => p.id),
        content: merged.content,
        halfLifeAfter: curveOf(merged, cfg).halfLifeDays,
        ownerWordReplaced: op.ownerWordReplaced,
      };
    }
    case 'delete': {
      const row = unchangedEntry(repo, op.entryId, input.loaded);
      if (!row) return null;
      repo.markEnded(tx, [row.id], 'deleted', 'model_delete', now);
      return { op: 'delete', memoryId: row.id, content: row.content };
    }
  }
}

/**
 * One IMMEDIATE transaction: the span cursor moves from where the batch was read to its last
 * row (a second writer makes it throw SpanCursorMovedError and nothing is written), then the
 * ops in answer order, the run state and one log row. A gated-out batch has no ops and logs the
 * gate. Ops naming an entry that changed since the request was built are rejected as
 * entry_changed.
 */
export function applyBatch(
  repo: MemoryRepository,
  handle: DatabaseHandle,
  input: ApplyBatchInput,
): { applied: AppliedOp[]; rejected: RejectedLine[] } {
  const { now } = input;
  return handle.db.transaction(
    (tx) => {
      repo.advanceCursor(tx, input.spanId, input.cursor, input.toSeq, now);
      const model = input.model && {
        used: `${input.model.providerId}/${input.model.modelId}`,
        durationMs: input.model.durationMs,
        inputTokens: input.model.inputTokens,
        outputTokens: input.model.outputTokens,
      };
      if (input.answer === null) {
        if (input.gate === null || input.ops.length > 0) {
          throw new Error('Only a batch the gate scored can skip the extraction model');
        }
        // The batch at the cursor changed, and the failures counted were the previous one's.
        repo.setRunState(tx, input.spanId, { batchFailures: 0, nextAttemptAt: null }, now);
        repo.insertLog(tx, {
          key: input.key,
          entityId: input.entityId,
          detail: {
            action: 'gate',
            spanId: input.spanId,
            fromSeq: input.fromSeq,
            toSeq: input.toSeq,
            probability: input.gate,
            threshold: input.cfg.extractDecisionGate,
            passed: false,
          },
          model,
          now,
        });
        return { applied: [], rejected: [] };
      }

      const applied: AppliedOp[] = [];
      const rejected: RejectedLine[] = [...input.rejected];
      for (const op of input.ops) {
        const done = applyOp(repo, tx, op, input);
        if (done) applied.push(done);
        else rejected.push({ line: op.line, reason: 'entry_changed' });
      }
      repo.setRunState(
        tx,
        input.spanId,
        { batchFailures: 0, failureStreak: 0, lastError: null, nextAttemptAt: null },
        now,
      );
      repo.insertLog(tx, {
        key: input.key,
        entityId: input.entityId,
        detail: {
          action: 'extract',
          spanId: input.spanId,
          fromSeq: input.fromSeq,
          toSeq: input.toSeq,
          beforeRows: input.beforeRows,
          afterRows: input.afterRows,
          gate: input.gate,
          answer: input.answer,
          applied,
          rejected,
          attempts: attemptRecords(input.attempts),
        },
        model,
        now,
      });
      return { applied, rejected };
    },
    { behavior: 'immediate' },
  );
}
