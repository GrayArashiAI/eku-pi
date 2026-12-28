import type {
  ModelRole,
  OverviewBucket,
  OverviewChat,
  OverviewRange,
  OverviewRoleUsage,
  OverviewStats,
  TriggerType,
} from '@eku-pi/shared';
import { and, asc, count, desc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import {
  entities,
  groups,
  mediaItems,
  memories,
  messages,
  stickerPacks,
  stickers,
  turnSnapshots,
  usageLedger,
  wakeups,
} from '../db/schema.js';
import { LIBRARY_KINDS } from '../media/repository.js';
import { bucketStarts } from './buckets.js';

/**
 * Rows are summed in SQL per quarter of an hour, the largest step that every zone's full hours are
 * a multiple of, and the quarters are then put into the chart's columns.
 */
const QUARTER_MS = 15 * 60 * 1000;

/** The value that `share` of the values do not exceed; null for none. */
export function percentile(sorted: readonly number[], share: number): number | null {
  return sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)] ?? null;
}

export function readOverviewStats(
  { db }: DatabaseHandle,
  { range, now, timeZone }: { range: OverviewRange; now: number; timeZone: string },
): OverviewStats {
  const starts = bucketStarts(range, now, timeZone);
  const from = starts[0] ?? now;
  const bucketAt = (at: number) => starts.findLastIndex((start) => start <= at);

  const buckets: OverviewBucket[] = starts.map((start) => ({
    from: start,
    received: 0,
    sent: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    turns: 0,
    medianTurnMs: null,
  }));

  const chats = new Map<string, OverviewChat>();
  for (const entity of db.select().from(entities).all()) {
    const last = db
      .select({ at: messages.createdAt })
      .from(messages)
      .where(and(eq(messages.groupId, entity.groupId), eq(messages.accountId, entity.accountId)))
      .orderBy(desc(messages.createdAt))
      .limit(1)
      .get();
    chats.set(`${entity.accountId}:${entity.groupId}`, {
      entityId: entity.id,
      received: 0,
      sent: 0,
      activity: starts.map(() => 0),
      lastMessageAt: last?.at ?? null,
    });
  }

  const messageQuarter = sql<number>`${messages.createdAt} / ${sql.raw(String(QUARTER_MS))}`;
  const messageRows = db
    .select({
      groupId: messages.groupId,
      accountId: messages.accountId,
      direction: messages.direction,
      quarter: messageQuarter,
      n: count(),
    })
    .from(messages)
    .where(
      and(
        // Named so that the index on group and time serves the window.
        inArray(messages.groupId, db.select({ id: groups.id }).from(groups)),
        gte(messages.createdAt, from),
        isNull(messages.memberEvent),
      ),
    )
    .groupBy(messages.groupId, messages.accountId, messages.direction, messageQuarter)
    .all();
  for (const row of messageRows) {
    const index = bucketAt(row.quarter * QUARTER_MS);
    const kind = row.direction === 'out' ? 'sent' : 'received';
    const bucket = buckets[index];
    if (bucket) bucket[kind] += row.n;
    const chat = chats.get(`${row.accountId}:${row.groupId}`);
    if (chat) {
      chat[kind] += row.n;
      chat.activity[index] = (chat.activity[index] ?? 0) + row.n;
    }
  }

  const usageQuarter = sql<number>`${usageLedger.createdAt} / ${sql.raw(String(QUARTER_MS))}`;
  const usageRows = db
    .select({
      role: sql<ModelRole>`${usageLedger.role}`,
      quarter: usageQuarter,
      calls: count(),
      inputTokens: sql<number>`sum(${usageLedger.inputTokens})`,
      cachedInputTokens: sql<number>`sum(${usageLedger.cachedInputTokens})`,
      outputTokens: sql<number>`sum(${usageLedger.outputTokens})`,
      costUsd: sql<number>`sum(${usageLedger.estimatedCostUsd})`,
    })
    .from(usageLedger)
    .where(gte(usageLedger.createdAt, from))
    .groupBy(usageLedger.role, usageQuarter)
    .all();
  const roles = new Map<ModelRole, OverviewRoleUsage>();
  for (const { role, quarter, calls, ...usage } of usageRows) {
    const total = roles.get(role) ?? {
      role,
      calls: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    };
    roles.set(role, total);
    total.calls += calls;
    for (const sums of [total, buckets[bucketAt(quarter * QUARTER_MS)]]) {
      if (!sums) continue;
      sums.inputTokens += usage.inputTokens;
      sums.cachedInputTokens += usage.cachedInputTokens;
      sums.outputTokens += usage.outputTokens;
      sums.costUsd += usage.costUsd;
    }
  }

  // The ledger has one row per turn for the main role, with how long the whole turn took.
  const turnRows = db
    .select({ at: usageLedger.createdAt, ms: usageLedger.durationMs })
    .from(usageLedger)
    .where(and(gte(usageLedger.createdAt, from), eq(usageLedger.role, 'main')))
    .orderBy(asc(usageLedger.durationMs))
    .all();
  const turnsPerBucket = Map.groupBy(turnRows, (row) => bucketAt(row.at));
  for (const [index, bucket] of buckets.entries()) {
    const turns = turnsPerBucket.get(index) ?? [];
    bucket.turns = turns.length;
    bucket.medianTurnMs = percentile(
      turns.map((t) => t.ms),
      0.5,
    );
  }
  const turnTimes = turnRows.map((row) => row.ms);

  const triggerRows = db
    .select({ trigger: sql<TriggerType>`${turnSnapshots.triggerType}`, n: count() })
    .from(turnSnapshots)
    .where(gte(turnSnapshots.createdAt, from))
    .groupBy(turnSnapshots.triggerType)
    .all();

  const added = (at: typeof memories.createdAt | typeof mediaItems.createdAt) =>
    sql<number>`coalesce(sum(${at} >= ${from}), 0)`;
  const none = { total: 0, added: 0 };
  return {
    range,
    timeZone,
    now,
    buckets,
    turns: {
      count: turnTimes.length,
      medianMs: percentile(turnTimes, 0.5),
      p90Ms: percentile(turnTimes, 0.9),
    },
    roles: [...roles.values()].sort(
      (a, b) =>
        b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) || b.calls - a.calls,
    ),
    triggers: Object.fromEntries(triggerRows.map((row) => [row.trigger, row.n])),
    chats: [...chats.values()],
    memories:
      db
        .select({ total: count(), added: added(memories.createdAt) })
        .from(memories)
        .where(eq(memories.status, 'active'))
        .get() ?? none,
    media:
      db
        .select({ total: count(), added: added(mediaItems.createdAt) })
        .from(mediaItems)
        .where(
          and(eq(mediaItems.origin, 'source'), inArray(mediaItems.mediaKind, [...LIBRARY_KINDS])),
        )
        .get() ?? none,
    stickers: {
      total: db.select({ n: count() }).from(stickers).get()?.n ?? 0,
      packs: db.select({ n: count() }).from(stickerPacks).get()?.n ?? 0,
    },
    wakeups: db
      .select({ scheduled: count(), nextAt: sql<number | null>`min(${wakeups.fireAt})` })
      .from(wakeups)
      .where(eq(wakeups.status, 'scheduled'))
      .get() ?? { scheduled: 0, nextAt: null },
  };
}
