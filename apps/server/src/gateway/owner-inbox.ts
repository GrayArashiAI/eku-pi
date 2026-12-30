import type { OwnerMessage } from '@eku-pi/shared';
import { newId } from '../db/ids.js';

/** How many messages are remembered with their turn. */
const KEPT_DONE = 200;

/** Where a message is: with its chat until its turn has ended, then only with that turn. */
export type OwnerMessageState =
  | ({ entityId: string } & Pick<OwnerMessage, 'status' | 'error'>)
  | { status: 'done'; turnId: string };

/**
 * What the owner wrote to her outside the chat, by entity, oldest first, until its turn has ended;
 * then only which turn that was. It is no chat message: it never enters the messages table, and a
 * restart drops what still waits.
 */
export class OwnerInbox {
  private readonly byEntity = new Map<string, OwnerMessage[]>();
  /** The turns that had the messages, by message id, the newest last. */
  private readonly done = new Map<string, string>();

  add(entityId: string, text: string, at: number): OwnerMessage {
    const message: OwnerMessage = { id: newId('own'), text, at, status: 'queued', error: null };
    this.byEntity.set(entityId, [...this.list(entityId), message]);
    return message;
  }

  list(entityId: string): readonly OwnerMessage[] {
    return this.byEntity.get(entityId) ?? [];
  }

  hasQueued(entityId: string): boolean {
    return this.list(entityId).some((m) => m.status === 'queued');
  }

  /** undefined for a message that was taken back, was there before a restart or is long done. */
  find(id: string): OwnerMessageState | undefined {
    const turnId = this.done.get(id);
    if (turnId !== undefined) return { status: 'done', turnId };
    for (const [entityId, messages] of this.byEntity) {
      const found = messages.find((m) => m.id === id);
      if (found) return { entityId, status: found.status, error: found.error };
    }
    return undefined;
  }

  /** Every waiting message, for the turn that starts now. */
  take(entityId: string): OwnerMessage[] {
    const taken = this.list(entityId).filter((m) => m.status === 'queued');
    this.update(entityId, taken, { status: 'running' });
    return taken;
  }

  /** The turn has ended, and its record shows the messages. */
  settle(entityId: string, taken: readonly OwnerMessage[], turnId: string): void {
    this.drop(entityId, new Set(taken.map((m) => m.id)));
    for (const { id } of taken) this.done.set(id, turnId);
    for (const id of [...this.done.keys()].slice(0, -KEPT_DONE)) this.done.delete(id);
  }

  /** No turn began with the messages. */
  fail(entityId: string, taken: readonly OwnerMessage[], error: string): void {
    this.update(entityId, taken, { status: 'failed', error });
  }

  /** Nothing will take the waiting messages any more. */
  failQueued(entityId: string, error: string): void {
    this.fail(
      entityId,
      this.list(entityId).filter((m) => m.status === 'queued'),
      error,
    );
  }

  /** Takes back a message no turn has; false when a turn has it, or for an unknown one. */
  remove(entityId: string, id: string): boolean {
    const found = this.list(entityId).find((m) => m.id === id);
    if (!found || found.status === 'running') return false;
    this.drop(entityId, new Set([id]));
    return true;
  }

  private update(
    entityId: string,
    messages: readonly OwnerMessage[],
    patch: Partial<OwnerMessage>,
  ): void {
    const ids = new Set(messages.map((m) => m.id));
    this.store(
      entityId,
      this.list(entityId).map((m) => (ids.has(m.id) ? { ...m, ...patch } : m)),
    );
  }

  private drop(entityId: string, ids: ReadonlySet<string>): void {
    this.store(
      entityId,
      this.list(entityId).filter((m) => !ids.has(m.id)),
    );
  }

  private store(entityId: string, messages: OwnerMessage[]): void {
    if (messages.length === 0) this.byEntity.delete(entityId);
    else this.byEntity.set(entityId, messages);
  }
}
