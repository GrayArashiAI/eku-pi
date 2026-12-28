import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import type { EntityViewKey, MessageRepository } from '../db/messages.js';
import { turnSnapshots } from '../db/schema.js';

/** The chat rows a turn's batch delivered. */
export interface DeliveredRange {
  deliveredFromSeq: number;
  deliveredToSeq: number;
}

/** A stored turn: its delivered rows, the last session entry it appended and when it ended. */
export interface StoredTurn extends DeliveredRange {
  toEntryId: string;
  /** created_at of its snapshot. */
  endedAt: number;
}

/** A turn on the session branch: its delivered rows, the entry that carried its batch, its end. */
export interface TurnStart extends DeliveredRange {
  batchEntryId: string;
  endedAt: number;
}

/** Turns keyed by their first session entry. */
export type TurnStarts = ReadonlyMap<string, TurnStart>;

/** Where a compaction cut the session branch, and the turns it holds. */
export interface CompactionCut {
  branchIds: readonly string[];
  firstKeptEntryId: string;
  turnStarts: TurnStarts;
}

/** Entry ids per query, below SQLite's bound parameter limit. */
const ENTRY_ID_CHUNK = 500;

function cutIndex(input: CompactionCut): number {
  const cut = input.branchIds.indexOf(input.firstKeptEntryId);
  if (cut < 0) {
    throw new Error(`First kept entry ${input.firstKeptEntryId} is not on the session branch`);
  }
  return cut;
}

/**
 * Where a compaction cut leaves the chat log: walks the branch back from the first kept entry to
 * the nearest turn start. When the cut is at or before the entry that carried that turn's batch,
 * the batch stays in view and every row below it has left; when the cut is after it, the batch
 * has left (rows that steers added later are not reported). null when no turn starts at or
 * before the cut, so nothing is reported. A turn whose snapshot was never written only makes the
 * walk stop at an earlier turn, which reports less, never more.
 */
export function leftToSeqForCut(input: CompactionCut): number | null {
  const cut = cutIndex(input);
  for (let i = cut; i >= 0; i--) {
    const id = input.branchIds[i];
    const start = id === undefined ? undefined : input.turnStarts.get(id);
    if (!start) continue;
    const batch = input.branchIds.indexOf(start.batchEntryId, i);
    if (batch < 0) {
      throw new Error(
        `Batch entry ${start.batchEntryId} is not on the branch after its turn start`,
      );
    }
    return batch >= cut ? start.deliveredFromSeq - 1 : start.deliveredToSeq;
  }
  return null;
}

/**
 * When the oldest turn ended whose batch a compaction cut keeps: she can still read that batch and
 * the ones after it, memories included, and the summary replaced the ones before. A turn the cut
 * splits has lost its batch. null when no stored turn's batch is kept.
 */
export function oldestKeptTurnEnd(input: CompactionCut): number | null {
  const kept = new Set(input.branchIds.slice(cutIndex(input)));
  let oldest: number | null = null;
  for (const { batchEntryId, endedAt } of input.turnStarts.values()) {
    if (kept.has(batchEntryId) && (oldest === null || endedAt < oldest)) oldest = endedAt;
  }
  return oldest;
}

/**
 * The stored turns on the branch with the entry that carried each batch: the first user message
 * of the turn that the turn did not edit out. A turn's first entry is not always that message:
 * pi may compact before it appends the prompt, and a retry after a timeout edits the first prompt
 * out and sends the batch again in a later message. A turn without such a message, or whose last
 * entry is not on the branch after its first, is left out.
 */
export function turnStartsOnBranch(
  branch: readonly SessionEntry[],
  turns: ReadonlyMap<string, StoredTurn>,
): Map<string, TurnStart> {
  const starts = new Map<string, TurnStart>();
  const index = new Map(branch.map((e, i) => [e.id, i]));
  for (const [fromEntryId, turn] of turns) {
    const from = index.get(fromEntryId);
    const to = index.get(turn.toEntryId);
    if (from === undefined || to === undefined || to < from) continue;
    const entries = branch.slice(from, to + 1);
    const editedOut = new Set(
      entries.flatMap((e) =>
        e.type === 'context_edit' && e.replacement === null ? [e.targetId] : [],
      ),
    );
    const batch = entries.find(
      (e) => e.type === 'message' && e.message.role === 'user' && !editedOut.has(e.id),
    );
    if (batch) {
      starts.set(fromEntryId, {
        batchEntryId: batch.id,
        deliveredFromSeq: turn.deliveredFromSeq,
        deliveredToSeq: turn.deliveredToSeq,
        endedAt: turn.endedAt,
      });
    }
  }
  return starts;
}

/**
 * The entity's stored turns that delivered rows and whose first entry is one of `entryIds`, keyed by
 * that entry. Entry ids are unique within a session file only, so when two snapshots name the
 * same entry the newer one, which belongs to the current session, wins.
 */
export function loadTurnStarts(
  handle: DatabaseHandle,
  entityId: string,
  entryIds: readonly string[],
): Map<string, StoredTurn> {
  const turns = new Map<string, StoredTurn>();
  for (let i = 0; i < entryIds.length; i += ENTRY_ID_CHUNK) {
    const rows = handle.db
      .select({
        fromEntryId: turnSnapshots.fromEntryId,
        toEntryId: turnSnapshots.toEntryId,
        deliveredFromSeq: turnSnapshots.deliveredFromSeq,
        deliveredToSeq: turnSnapshots.deliveredToSeq,
        endedAt: turnSnapshots.createdAt,
      })
      .from(turnSnapshots)
      .where(
        and(
          eq(turnSnapshots.entityId, entityId),
          inArray(turnSnapshots.fromEntryId, entryIds.slice(i, i + ENTRY_ID_CHUNK)),
        ),
      )
      .orderBy(asc(turnSnapshots.createdAt), asc(turnSnapshots.id))
      .all();
    for (const row of rows) {
      if (row.fromEntryId === null || row.toEntryId === null) continue;
      if (row.deliveredFromSeq === null || row.deliveredToSeq === null) continue;
      turns.set(row.fromEntryId, {
        toEntryId: row.toEntryId,
        deliveredFromSeq: row.deliveredFromSeq,
        deliveredToSeq: row.deliveredToSeq,
        endedAt: row.endedAt,
      });
    }
  }
  return turns;
}

/** Rows below the newest `n` rows of the view; 0 when the view has n rows or fewer. */
export function seqBelowNewest(
  messages: MessageRepository,
  view: EntityViewKey,
  n: number,
): number {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`n must be a non-negative integer, got ${n}`);
  }
  const max = messages.maxSeqInView(view);
  if (n === 0) return max;
  return messages.seqBefore(view, max, n) ?? 0;
}
