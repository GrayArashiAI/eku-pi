import { and, desc, eq, gte, lte, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { DatabaseHandle } from '../db/database.js';
import type { EntityViewKey } from '../db/messages.js';
import { messages, turnSnapshots, users } from '../db/schema.js';
import type { PaceInput, StepRow } from './pacing.js';

const directionSchema = z.enum(['in', 'out']);
const replyModeSchema = z.enum(['addressed', 'follow', 'chime', 'wakeup', 'owner']).nullable();

/**
 * The rows the pace is computed from: the newest `limit` rows of the view up to `upToSeq`
 * (ascending), and her turn starts from the oldest of them on, plus the running turn's start.
 * `limit` is PACE_READ_HALF_LIVES × paceMemorySteps, beyond which weights are negligible.
 */
export function loadPaceInput(
  handle: DatabaseHandle,
  q: {
    view: EntityViewKey;
    entityId: string;
    upToSeq: number;
    limit: number;
    now: number;
    runningTurnStartedAt: number | null;
  },
): PaceInput {
  if (!Number.isInteger(q.limit) || q.limit < 1) {
    throw new Error(`limit must be a positive integer, got ${q.limit}`);
  }
  const read = handle.db
    .select({
      seq: messages.seq,
      createdAt: messages.createdAt,
      direction: messages.direction,
      userId: messages.userId,
      memberEvent: messages.memberEvent,
      replyMode: messages.replyMode,
      isBotManual: users.isBotManual,
      botCountInPace: users.botCountInPace,
      botPlatform: sql<number>`EXISTS (SELECT 1 FROM user_mappings um WHERE um.user_id = ${messages.userId} AND um.is_bot_platform = 1)`,
    })
    .from(messages)
    .leftJoin(users, eq(users.id, messages.userId))
    .where(
      and(
        eq(messages.groupId, q.view.groupId),
        eq(messages.accountId, q.view.accountId),
        lte(messages.seq, q.upToSeq),
      ),
    )
    .orderBy(desc(messages.seq))
    .limit(q.limit)
    .all()
    .reverse();

  const rows: StepRow[] = read.map((r) => {
    const direction = directionSchema.parse(r.direction);
    if (direction === 'out') {
      const mode = replyModeSchema.parse(r.replyMode);
      return {
        createdAt: r.createdAt,
        userId: null,
        member: false,
        // Nobody in the chat called her for these: a wakeup reply counts like a chime.
        herProactive: mode !== null && mode !== 'addressed',
      };
    }
    if (r.userId === null || r.isBotManual === null || r.botCountInPace === null) {
      throw new Error(`Inbound message m${r.seq} has no user`);
    }
    const isBot = r.isBotManual || r.botPlatform === 1;
    return {
      createdAt: r.createdAt,
      userId: r.userId,
      // Someone who came or left has said nothing.
      member: r.memberEvent === null && (!isBot || r.botCountInPace),
      herProactive: false,
    };
  });

  const oldest = rows[0];
  const turnStarts =
    oldest === undefined
      ? []
      : handle.db
          .select({
            startedAt: sql<number>`${turnSnapshots.createdAt} - ${turnSnapshots.durationMs}`,
          })
          .from(turnSnapshots)
          .where(
            and(
              eq(turnSnapshots.entityId, q.entityId),
              // The chat sees nothing of a turn the owner started.
              ne(turnSnapshots.triggerType, 'owner'),
              gte(turnSnapshots.createdAt, oldest.createdAt),
            ),
          )
          .all()
          .map((t) => t.startedAt);
  if (q.runningTurnStartedAt !== null) turnStarts.push(q.runningTurnStartedAt);
  turnStarts.sort((a, b) => a - b);
  return { rows, turnStarts, now: q.now };
}
