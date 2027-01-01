import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { and, desc, eq, gte, inArray, lte, or } from 'drizzle-orm';
import { z } from 'zod';
import type { DatabaseHandle } from '../db/database.js';
import { turnSnapshots } from '../db/schema.js';
import { type DraftStep, stepsOf } from '../transcript/session-steps.js';
import { opsTime } from './time.js';

export const messageIdsSchema = z.array(z.string());

/** One run of the model. */
export interface TurnSummary {
  id: string;
  /** null once the chat was removed. */
  entityId: string | null;
  /** When it ended. */
  at: string;
  trigger: string;
  /** The outcome of the record, or `unsent` where she wrote an answer without sending it. */
  outcome: string;
  error: string | null;
  /** How many messages it sent to the chat. */
  sent: number;
  /** What she was told when her last send did not go out; null once the turn has sent anything. */
  refusal: string | null;
}

/** The newest `limit` turns that ended in the range, and all those with the ids, oldest first. */
export function readTurns(
  { db }: DatabaseHandle,
  q: {
    entityId?: string;
    fromTime?: number;
    toTime?: number;
    ids?: readonly string[];
    limit: number;
  },
  timeZone: string,
): TurnSummary[] {
  const { id, createdAt, entityId } = turnSnapshots;
  const newest = db
    .select({ id })
    .from(turnSnapshots)
    .where(
      and(
        q.entityId === undefined ? undefined : eq(entityId, q.entityId),
        q.fromTime === undefined ? undefined : gte(createdAt, q.fromTime),
        q.toTime === undefined ? undefined : lte(createdAt, q.toTime),
      ),
    )
    .orderBy(desc(createdAt))
    .limit(q.limit);
  const rows = db
    .select({
      id,
      entityId,
      at: createdAt,
      trigger: turnSnapshots.triggerType,
      outcome: turnSnapshots.outcome,
      unsent: turnSnapshots.uncalledSendAnomaly,
      error: turnSnapshots.error,
      sentMessageIdsJson: turnSnapshots.sentMessageIdsJson,
    })
    .from(turnSnapshots)
    .where(or(inArray(id, newest), q.ids === undefined ? undefined : inArray(id, [...q.ids])))
    .orderBy(createdAt)
    .all()
    .map(({ sentMessageIdsJson, ...row }) => ({
      ...row,
      sent: messageIdsSchema.parse(JSON.parse(sentMessageIdsJson)).length,
    }));

  // The entries of a turn are large, so only those that can answer are read.
  const silent = rows.filter((row) => row.sent === 0).map((row) => row.id);
  const refusals = new Map(
    db
      .select({ id, entriesJson: turnSnapshots.turnEntriesJson })
      .from(turnSnapshots)
      .where(inArray(id, silent))
      .all()
      // Written by the session manager from the session's own entries.
      .map(({ id, entriesJson }) => [
        id,
        refusalOf(stepsOf(JSON.parse(entriesJson) as SessionEntry[])),
      ]),
  );
  return rows.map(({ at, outcome, unsent, ...row }) => ({
    ...row,
    at: opsTime(at, timeZone),
    outcome: outcome === 'completed' && unsent ? 'unsent' : outcome,
    refusal: refusals.get(row.id) ?? null,
  }));
}

/** What she was told about her last send, in a turn that sent nothing. */
export function refusalOf(steps: readonly DraftStep[]): string | null {
  const last = steps.findLast(
    (step) => step.kind === 'tool' && step.name === 'send_message' && step.result !== null,
  );
  if (last?.kind !== 'tool' || !last.result) return null;
  // The new messages of the chat can follow the first line.
  return last.result.text.split('\n', 1)[0] ?? null;
}
