import {
  type WakeupCreator,
  type WakeupStatus,
  type WakeupStatusReason,
  wakeupCreatorSchema,
  wakeupStatusReasonSchema,
  wakeupStatusSchema,
} from '@eku-pi/shared';
import { and, asc, desc, eq, gte, inArray, lt, lte, max, min, or, type SQL } from 'drizzle-orm';
import type { DatabaseHandle } from './database.js';
import { newId } from './ids.js';
import { wakeups } from './schema.js';

export interface WakeupRow {
  id: string;
  entityId: string;
  /** Shown as w{no}. */
  no: number;
  fireAt: number;
  prompt: string;
  status: WakeupStatus;
  statusReason: WakeupStatusReason | null;
  createdBy: WakeupCreator;
  originNonOperator: boolean;
  turnId: string | null;
  createdAt: number;
  updatedAt: number;
}

export type MissedReason = Extract<WakeupStatusReason, `missed_${string}`>;
export type CancelReason = Extract<WakeupStatusReason, `cancelled_${string}`>;

/** Statuses of a row that will never fire again, plus fired rows waiting for their turn. */
const ENDED_STATUSES: readonly WakeupStatus[] = ['fired', 'delivered', 'cancelled', 'missed'];

/** Stored text columns are read strictly: an unknown value is corruption, not a new state. */
function toRow(row: typeof wakeups.$inferSelect): WakeupRow {
  return {
    ...row,
    status: wakeupStatusSchema.parse(row.status),
    statusReason:
      row.statusReason === null ? null : wakeupStatusReasonSchema.parse(row.statusReason),
    createdBy: wakeupCreatorSchema.parse(row.createdBy),
  };
}

export class WakeupRepository {
  constructor(private readonly handle: DatabaseHandle) {}

  /** Allocates no = max(no) + 1 for the entity inside an immediate transaction. */
  create(input: {
    entityId: string;
    fireAt: number;
    prompt: string;
    createdBy: WakeupCreator;
    originNonOperator: boolean;
    now: number;
  }): WakeupRow {
    return this.handle.db.transaction(
      (tx) => {
        const last = tx
          .select({ no: max(wakeups.no) })
          .from(wakeups)
          .where(eq(wakeups.entityId, input.entityId))
          .get();
        const row = tx
          .insert(wakeups)
          .values({
            id: newId('wku'),
            entityId: input.entityId,
            no: (last?.no ?? 0) + 1,
            fireAt: input.fireAt,
            prompt: input.prompt,
            status: 'scheduled' satisfies WakeupStatus,
            statusReason: null,
            createdBy: input.createdBy,
            originNonOperator: input.originNonOperator,
            turnId: null,
            createdAt: input.now,
            updatedAt: input.now,
          })
          .returning()
          .get();
        return toRow(row);
      },
      { behavior: 'immediate' },
    );
  }

  get(id: string): WakeupRow | undefined {
    const row = this.handle.db.select().from(wakeups).where(eq(wakeups.id, id)).get();
    return row ? toRow(row) : undefined;
  }

  getByNo(entityId: string, no: number): WakeupRow | undefined {
    const row = this.handle.db
      .select()
      .from(wakeups)
      .where(and(eq(wakeups.entityId, entityId), eq(wakeups.no, no)))
      .get();
    return row ? toRow(row) : undefined;
  }

  /** Scheduled rows, soonest first. */
  listActive(entityId: string): WakeupRow[] {
    return this.handle.db
      .select()
      .from(wakeups)
      .where(and(eq(wakeups.entityId, entityId), eq(wakeups.status, 'scheduled')))
      .orderBy(asc(wakeups.fireAt), asc(wakeups.no))
      .all()
      .map(toRow);
  }

  /** Fired, delivered, cancelled and missed rows changed at or after `since`, latest first. */
  listEndedSince(entityId: string, since: number): WakeupRow[] {
    return this.handle.db
      .select()
      .from(wakeups)
      .where(
        and(
          eq(wakeups.entityId, entityId),
          inArray(wakeups.status, [...ENDED_STATUSES]),
          gte(wakeups.updatedAt, since),
        ),
      )
      .orderBy(desc(wakeups.fireAt), desc(wakeups.no))
      .all()
      .map(toRow);
  }

  /** Ordered by (fire_at DESC, id DESC); `before` is the last row of the previous page. */
  page(q: {
    entityId?: string;
    status?: WakeupStatus;
    before?: { fireAt: number; id: string };
    limit: number;
  }): WakeupRow[] {
    const conditions: SQL[] = [];
    if (q.entityId !== undefined) conditions.push(eq(wakeups.entityId, q.entityId));
    if (q.status !== undefined) conditions.push(eq(wakeups.status, q.status));
    if (q.before !== undefined) {
      const after = or(
        lt(wakeups.fireAt, q.before.fireAt),
        and(eq(wakeups.fireAt, q.before.fireAt), lt(wakeups.id, q.before.id)),
      );
      if (after) conditions.push(after);
    }
    return this.handle.db
      .select()
      .from(wakeups)
      .where(and(...conditions))
      .orderBy(desc(wakeups.fireAt), desc(wakeups.id))
      .limit(q.limit)
      .all()
      .map(toRow);
  }

  /** Only while scheduled; null otherwise. An agent update sets originNonOperator. */
  update(
    id: string,
    patch: { fireAt?: number; prompt?: string; originNonOperator?: boolean },
    now: number,
  ): WakeupRow | null {
    const row = this.handle.db
      .update(wakeups)
      .set({ ...patch, updatedAt: now })
      .where(and(eq(wakeups.id, id), eq(wakeups.status, 'scheduled')))
      .returning()
      .get();
    return row ? toRow(row) : null;
  }

  /** Only while scheduled; null otherwise. */
  cancel(id: string, reason: CancelReason, now: number): WakeupRow | null {
    const row = this.handle.db
      .update(wakeups)
      .set({ status: 'cancelled' satisfies WakeupStatus, statusReason: reason, updatedAt: now })
      .where(and(eq(wakeups.id, id), eq(wakeups.status, 'scheduled')))
      .returning()
      .get();
    return row ? toRow(row) : null;
  }

  /** The soonest scheduled time of any entity; null when nothing is scheduled. */
  nextFireAt(): number | null {
    const row = this.handle.db
      .select({ at: min(wakeups.fireAt) })
      .from(wakeups)
      .where(eq(wakeups.status, 'scheduled'))
      .get();
    return row?.at ?? null;
  }

  /** Scheduled rows with fire_at ≤ now become fired; returns their entity ids. */
  fireDue(now: number): string[] {
    const fired = this.handle.db
      .update(wakeups)
      .set({ status: 'fired' satisfies WakeupStatus, updatedAt: now })
      .where(and(eq(wakeups.status, 'scheduled'), lte(wakeups.fireAt, now)))
      .returning({ entityId: wakeups.entityId })
      .all();
    return [...new Set(fired.map((r) => r.entityId))];
  }

  /** Fired rows waiting for a turn, by fire_at. */
  listFired(entityId: string): WakeupRow[] {
    return this.handle.db
      .select()
      .from(wakeups)
      .where(and(eq(wakeups.entityId, entityId), eq(wakeups.status, 'fired')))
      .orderBy(asc(wakeups.fireAt), asc(wakeups.no))
      .all()
      .map(toRow);
  }

  entitiesWithFired(): string[] {
    return this.handle.db
      .selectDistinct({ entityId: wakeups.entityId })
      .from(wakeups)
      .where(eq(wakeups.status, 'fired'))
      .all()
      .map((r) => r.entityId);
  }

  /**
   * Fired rows become delivered by `turnId`. Runs inside the caller's transaction around the
   * cursor write, so the cursor and the rows move together. A row another path has already
   * ended keeps its status; returns how many rows were delivered.
   */
  markDelivered(ids: readonly string[], turnId: string, now: number): number {
    if (ids.length === 0) return 0;
    return this.handle.db
      .update(wakeups)
      .set({ status: 'delivered' satisfies WakeupStatus, turnId, updatedAt: now })
      .where(and(inArray(wakeups.id, [...ids]), eq(wakeups.status, 'fired')))
      .run().changes;
  }

  /** The rows a turn that never started had taken go back to fired. */
  revertDelivered(turnId: string, now: number): number {
    return this.handle.db
      .update(wakeups)
      .set({ status: 'fired' satisfies WakeupStatus, turnId: null, updatedAt: now })
      .where(and(eq(wakeups.turnId, turnId), eq(wakeups.status, 'delivered')))
      .run().changes;
  }

  /** Fired rows become missed; returns how many. */
  markMissed(ids: readonly string[], reason: MissedReason, now: number): number {
    if (ids.length === 0) return 0;
    return this.handle.db
      .update(wakeups)
      .set({ status: 'missed' satisfies WakeupStatus, statusReason: reason, updatedAt: now })
      .where(and(inArray(wakeups.id, [...ids]), eq(wakeups.status, 'fired')))
      .run().changes;
  }
}
