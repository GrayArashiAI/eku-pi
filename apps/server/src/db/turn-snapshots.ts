import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { DatabaseHandle } from './database.js';
import { systemPromptVersions, turnSnapshots } from './schema.js';

export type TurnSnapshotRow = typeof turnSnapshots.$inferSelect;

export class TurnSnapshotRepository {
  constructor(private readonly handle: DatabaseHandle) {}

  /** Stores the prompt text once and returns its sha256 hex. */
  ensureSystemPrompt(text: string, now: number): string {
    const hash = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
    this.handle.db
      .insert(systemPromptVersions)
      .values({ hash, text, createdAt: now })
      .onConflictDoNothing()
      .run();
    return hash;
  }

  insert(row: typeof turnSnapshots.$inferInsert): void {
    this.handle.db.insert(turnSnapshots).values(row).run();
  }

  getWithPrompt(id: string): { snapshot: TurnSnapshotRow; systemPromptText: string } | undefined {
    return this.handle.db
      .select({ snapshot: turnSnapshots, systemPromptText: systemPromptVersions.text })
      .from(turnSnapshots)
      .innerJoin(
        systemPromptVersions,
        eq(systemPromptVersions.hash, turnSnapshots.systemPromptHash),
      )
      .where(eq(turnSnapshots.id, id))
      .get();
  }
}
