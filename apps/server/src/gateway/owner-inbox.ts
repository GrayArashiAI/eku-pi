import { type OwnerMessage, ownerMessageStatusSchema } from '@eku-pi/shared';
import { asc, eq, inArray } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import { newId } from '../db/ids.js';
import { ownerMessages } from '../db/schema.js';

/** Why a message that waited when the program stopped was not taken. */
export const RESTARTED = '程序重启了，请重新发送';

/** How many messages are remembered with their turn. */
const KEPT_DONE = 200;

/** Where a message is: with its chat until its turn has ended, then only with that turn. */
export type OwnerMessageState =
  | ({ entityId: string } & Pick<OwnerMessage, 'status' | 'error'>)
  | { status: 'done'; turnId: string };

function toMessage(row: typeof ownerMessages.$inferSelect): OwnerMessage {
  return {
    id: row.id,
    text: row.text,
    at: row.sentAt,
    status: ownerMessageStatusSchema.parse(row.status),
    error: row.error,
  };
}

/**
 * What the owner wrote to her outside the chat, by entity, oldest first, until its turn has ended;
 * then only which turn that was. It is no chat message: it never enters the messages table. What a
 * restart cuts short is kept as failed, so the owner can send it again.
 */
export class OwnerInbox {
  /** The turns that had the messages, by message id, the newest last. */
  private readonly done = new Map<string, string>();

  constructor(private readonly handle: DatabaseHandle) {}

  add(entityId: string, text: string, at: number): OwnerMessage {
    const message: OwnerMessage = { id: newId('own'), text, at, status: 'queued', error: null };
    this.handle.db
      .insert(ownerMessages)
      .values({ id: message.id, entityId, text, sentAt: at, status: message.status })
      .run();
    return message;
  }

  list(entityId: string): readonly OwnerMessage[] {
    return this.handle.db
      .select()
      .from(ownerMessages)
      .where(eq(ownerMessages.entityId, entityId))
      .orderBy(asc(ownerMessages.no))
      .all()
      .map(toMessage);
  }

  hasQueued(entityId: string): boolean {
    return this.list(entityId).some((m) => m.status === 'queued');
  }

  /** undefined for a message that was taken back, or was answered long ago or before a restart. */
  find(id: string): OwnerMessageState | undefined {
    const turnId = this.done.get(id);
    if (turnId !== undefined) return { status: 'done', turnId };
    const row = this.handle.db.select().from(ownerMessages).where(eq(ownerMessages.id, id)).get();
    if (!row) return undefined;
    const { status, error } = toMessage(row);
    return { entityId: row.entityId, status, error };
  }

  /** Every waiting message, for the turn that starts now. */
  take(entityId: string): OwnerMessage[] {
    const taken = this.list(entityId).filter((m) => m.status === 'queued');
    this.update(taken, { status: 'running' });
    return taken.map((m) => ({ ...m, status: 'running' }));
  }

  /** The turn has ended, and its record shows the messages. */
  settle(taken: readonly OwnerMessage[], turnId: string): void {
    this.drop(taken.map((m) => m.id));
    for (const { id } of taken) this.done.set(id, turnId);
    for (const id of [...this.done.keys()].slice(0, -KEPT_DONE)) this.done.delete(id);
  }

  /** No turn began with the messages. */
  fail(taken: readonly OwnerMessage[], error: string): void {
    this.update(taken, { status: 'failed', error });
  }

  /** Nothing will take the waiting messages any more. */
  failQueued(entityId: string, error: string): void {
    this.fail(
      this.list(entityId).filter((m) => m.status === 'queued'),
      error,
    );
  }

  /** What the last run of the program left unfinished. */
  failInterrupted(): void {
    const mark = (status: OwnerMessage['status'], error: string) =>
      this.handle.db
        .update(ownerMessages)
        .set({ status: 'failed', error })
        .where(eq(ownerMessages.status, status))
        .run();
    mark('queued', RESTARTED);
    mark('running', '处理时程序重启了，可能已经做了一部分');
  }

  /** Takes back a message no turn has; false when a turn has it, or for an unknown one. */
  remove(entityId: string, id: string): boolean {
    const found = this.list(entityId).find((m) => m.id === id);
    if (!found || found.status === 'running') return false;
    this.drop([id]);
    return true;
  }

  private update(
    messages: readonly OwnerMessage[],
    patch: Partial<Pick<OwnerMessage, 'status' | 'error'>>,
  ): void {
    if (messages.length === 0) return;
    this.handle.db
      .update(ownerMessages)
      .set(patch)
      .where(
        inArray(
          ownerMessages.id,
          messages.map((m) => m.id),
        ),
      )
      .run();
  }

  private drop(ids: readonly string[]): void {
    if (ids.length === 0) return;
    this.handle.db
      .delete(ownerMessages)
      .where(inArray(ownerMessages.id, [...ids]))
      .run();
  }
}
