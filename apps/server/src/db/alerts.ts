import type { AlertCode, AlertSeverity } from '@eku-pi/shared';
import { and, desc, eq, gt, gte, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';
import type { DatabaseHandle } from './database.js';
import { newId } from './ids.js';
import { alerts } from './schema.js';

export interface AlertInput {
  code: AlertCode;
  severity: AlertSeverity;
  source: string;
  title: string;
  detail?: Record<string, unknown>;
  now?: number;
  /**
   * Counts into the alert of the same code and source that was raised within the last day,
   * instead of adding one. `any` takes a read one too, for failures that come and go without the
   * owner; `unread` adds a new one once the owner has read the last.
   */
  countInto?: 'any' | 'unread';
}

const COUNT_INTO_MS = 86_400_000;
const RAISED_AT = sql<number>`coalesce(${alerts.lastAt}, ${alerts.createdAt})`;

/** Where provider and model-step alerts go: the alerts table, or a CLI's stderr. */
export interface AlertSink {
  record(input: AlertInput): void;
}

export class AlertRepository implements AlertSink {
  constructor(private readonly handle: DatabaseHandle) {}

  record(input: AlertInput): string {
    const now = input.now ?? Date.now();
    if (input.countInto) {
      const open = this.handle.db
        .select({ id: alerts.id, count: alerts.count })
        .from(alerts)
        .where(
          and(
            eq(alerts.code, input.code),
            eq(alerts.source, input.source),
            gt(alerts.createdAt, now - COUNT_INTO_MS),
            input.countInto === 'unread' ? isNull(alerts.acknowledgedAt) : undefined,
          ),
        )
        .orderBy(desc(alerts.createdAt))
        .limit(1)
        .get();
      if (open) {
        this.handle.db
          .update(alerts)
          .set({
            title: input.title,
            detailJson: JSON.stringify(input.detail ?? {}),
            count: open.count + 1,
            lastAt: now,
          })
          .where(eq(alerts.id, open.id))
          .run();
        return open.id;
      }
    }
    const id = newId('alrt');
    this.handle.db
      .insert(alerts)
      .values({
        id,
        code: input.code,
        severity: input.severity,
        source: input.source,
        title: input.title,
        detailJson: JSON.stringify(input.detail ?? {}),
        createdAt: now,
      })
      .run();
    return id;
  }

  /** Newest first, by the last time each was raised. */
  list({ acknowledged, limit = 100 }: { acknowledged?: boolean; limit?: number } = {}) {
    const { acknowledgedAt } = alerts;
    return this.handle.db
      .select()
      .from(alerts)
      .where(
        acknowledged === undefined
          ? undefined
          : acknowledged
            ? isNotNull(acknowledgedAt)
            : isNull(acknowledgedAt),
      )
      .orderBy(desc(RAISED_AT))
      .limit(limit)
      .all();
  }

  /** Newest first. One the owner has read can have been raised again after `since`. */
  listUnreadOrSince(since: number, limit: number) {
    return this.handle.db
      .select()
      .from(alerts)
      .where(or(isNull(alerts.acknowledgedAt), gte(RAISED_AT, since)))
      .orderBy(desc(RAISED_AT))
      .limit(limit)
      .all();
  }

  /** Whether this was ever raised, read or not. */
  has(code: AlertCode, source: string): boolean {
    const row = this.handle.db
      .select({ id: alerts.id })
      .from(alerts)
      .where(and(eq(alerts.code, code), eq(alerts.source, source)))
      .limit(1)
      .get();
    return row !== undefined;
  }

  countUnacknowledged(): number {
    const row = this.handle.db
      .select({ n: sql<number>`count(*)` })
      .from(alerts)
      .where(isNull(alerts.acknowledgedAt))
      .get();
    return row?.n ?? 0;
  }

  acknowledge(id: string, now = Date.now()): void {
    this.handle.db.update(alerts).set({ acknowledgedAt: now }).where(eq(alerts.id, id)).run();
  }

  /** Everything unread with the code, apart from one source. */
  acknowledgeCode(code: AlertCode, opts: { exceptSource?: string | undefined; now: number }): void {
    const { exceptSource, now } = opts;
    this.handle.db
      .update(alerts)
      .set({ acknowledgedAt: now })
      .where(
        and(
          eq(alerts.code, code),
          isNull(alerts.acknowledgedAt),
          exceptSource === undefined ? undefined : ne(alerts.source, exceptSource),
        ),
      )
      .run();
  }

  /** Everything unread that last happened at `upTo` or before. */
  acknowledgeUpTo(upTo: number, now = Date.now()): void {
    this.handle.db
      .update(alerts)
      .set({ acknowledgedAt: now })
      .where(and(isNull(alerts.acknowledgedAt), lte(RAISED_AT, upTo)))
      .run();
  }
}
