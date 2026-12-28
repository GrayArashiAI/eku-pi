import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { DatabaseHandle } from './database.js';
import { accounts, entities } from './schema.js';

export type EntityRow = typeof entities.$inferSelect;

export class EntityRepository {
  constructor(private readonly handle: DatabaseHandle) {}

  get(entityId: string): EntityRow | undefined {
    return this.handle.db.select().from(entities).where(eq(entities.id, entityId)).get();
  }

  findByView(accountId: string, groupId: string): EntityRow | undefined {
    return this.handle.db
      .select()
      .from(entities)
      .where(and(eq(entities.accountId, accountId), eq(entities.groupId, groupId)))
      .get();
  }

  listEnabled(): EntityRow[] {
    return this.handle.db.select().from(entities).where(eq(entities.enabled, true)).all();
  }

  /** Enabled or not; used to stop every entity of a group before a merge. */
  listByGroup(groupId: string): EntityRow[] {
    return this.handle.db.select().from(entities).where(eq(entities.groupId, groupId)).all();
  }

  /** Writes the cursor only when it still equals `expected` (null-safe); false otherwise. */
  compareAndSetDeliveredSeq(
    entityId: string,
    expected: number | null,
    next: number | null,
    now: number,
  ): boolean {
    const res = this.handle.db
      .update(entities)
      .set({ lastDeliveredSeq: next, updatedAt: now })
      .where(and(eq(entities.id, entityId), sql`${entities.lastDeliveredSeq} IS ${expected}`))
      .run();
    return res.changes === 1;
  }

  setActiveSessionPath(entityId: string, sessionPath: string | null, now: number): void {
    this.handle.db
      .update(entities)
      .set({ activePiSessionPath: sessionPath, updatedAt: now })
      .where(eq(entities.id, entityId))
      .run();
  }

  setAtOnlyGroup(entityId: string, value: boolean, now: number): void {
    this.handle.db
      .update(entities)
      .set({ isAtOnlyGroup: value, updatedAt: now })
      .where(eq(entities.id, entityId))
      .run();
  }

  /** contextStartedAt: since when she can still read her turns, see entities.context_started_at. */
  setContextStarted(entityId: string, contextStartedAt: number, now: number): void {
    const res = this.handle.db
      .update(entities)
      .set({ contextStartedAt, updatedAt: now })
      .where(eq(entities.id, entityId))
      .run();
    if (res.changes === 0) throw new Error(`Unknown entity ${entityId}`);
  }
}

export class AccountRepository {
  constructor(private readonly handle: DatabaseHandle) {}

  getSelfMentionIds(accountId: string): string[] {
    const row = this.handle.db
      .select({ json: accounts.selfMentionIdsJson })
      .from(accounts)
      .where(eq(accounts.id, accountId))
      .get();
    if (!row) throw new Error(`Unknown account ${accountId}`);
    return idListSchema.parse(JSON.parse(row.json));
  }

  /** Set union; writes nothing when every id is already known. */
  addSelfMentionIds(accountId: string, ids: readonly string[], now: number): void {
    this.handle.db.transaction(
      () => {
        const known = this.getSelfMentionIds(accountId);
        const fresh = ids.filter((id, i) => !known.includes(id) && ids.indexOf(id) === i);
        if (fresh.length === 0) return;
        this.handle.db
          .update(accounts)
          .set({ selfMentionIdsJson: JSON.stringify([...known, ...fresh]), updatedAt: now })
          .where(eq(accounts.id, accountId))
          .run();
      },
      { behavior: 'immediate' },
    );
  }
}

export const idListSchema = z.array(z.string());
