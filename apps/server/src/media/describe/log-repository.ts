import type { DescribeDemand, DescribeInputForm, MediaClass } from '@eku-pi/shared';
import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import type { DatabaseHandle } from '../../db/database.js';
import { newId } from '../../db/ids.js';
import { mediaDescribeLogs } from '../../db/schema.js';

export type MediaDescribeLogRow = typeof mediaDescribeLogs.$inferSelect;

export type DescribeOutcome = 'running' | 'ok' | 'failed' | 'timeout' | 'interrupted';

/** One step tried; `step` is 'providerId/modelId@level'. */
export interface DescribeAttempt {
  step: string;
  category: string | null;
  error: string | null;
  durationMs: number;
}

export interface NewDescribeLog {
  contentId: string;
  demand: DescribeDemand;
  mediaClass: MediaClass;
  inputForm: DescribeInputForm;
  question: string | null;
  createdAt: number;
}

export interface DescribeLogFinish {
  outcome: Exclude<DescribeOutcome, 'running'>;
  /** What that step was given; left out when none was given anything. */
  inputForm?: DescribeInputForm;
  /** The step that answered, or the last one tried; null when none was. */
  providerId: string | null;
  modelId: string | null;
  thinkingLevel: string | null;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  mediaTokens: number | null;
  attempts: readonly DescribeAttempt[];
  answer: string | null;
  error: string | null;
}

/** media_describe_logs: one row per describe job or inspect question that called a model. */
export class MediaDescribeLogRepository {
  constructor(private readonly handle: DatabaseHandle) {}

  /** Inserts the row as running; returns its id. */
  start(row: NewDescribeLog): string {
    const id = newId('mdl');
    this.handle.db
      .insert(mediaDescribeLogs)
      .values({ id, ...row, outcome: 'running' })
      .run();
    return id;
  }

  finish(id: string, patch: DescribeLogFinish): void {
    const { attempts, ...rest } = patch;
    const result = this.handle.db
      .update(mediaDescribeLogs)
      .set({ ...rest, attemptsJson: JSON.stringify(attempts) })
      .where(and(eq(mediaDescribeLogs.id, id), eq(mediaDescribeLogs.outcome, 'running')))
      .run();
    if (result.changes !== 1) throw new Error(`Describe log ${id} is not running`);
  }

  /** Calls started since `since` that no reply, inspect question or owner asked for. */
  countAutomaticSince(since: number, mediaClass: MediaClass): number {
    const row = this.handle.db
      .select({ n: sql<number>`count(*)` })
      .from(mediaDescribeLogs)
      .where(
        and(
          gte(mediaDescribeLogs.createdAt, since),
          eq(mediaDescribeLogs.mediaClass, mediaClass),
          inArray(mediaDescribeLogs.demand, ['judgment', 'background']),
        ),
      )
      .get();
    return row?.n ?? 0;
  }

  /** Startup: rows a stopped or crashed process left running. */
  markInterrupted(): number {
    return this.handle.db
      .update(mediaDescribeLogs)
      .set({ outcome: 'interrupted' })
      .where(eq(mediaDescribeLogs.outcome, 'running'))
      .run().changes;
  }

  /** Newest first. */
  listForContent(contentId: string, limit: number): MediaDescribeLogRow[] {
    return this.handle.db
      .select()
      .from(mediaDescribeLogs)
      .where(eq(mediaDescribeLogs.contentId, contentId))
      .orderBy(desc(mediaDescribeLogs.createdAt), desc(mediaDescribeLogs.id))
      .limit(limit)
      .all();
  }
}
