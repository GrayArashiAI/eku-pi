import type { OwnerMessage } from '@eku-pi/shared';
import { newId } from '../db/ids.js';

/**
 * What the owner wrote in the web UI, by entity, oldest first, until a turn took it. It is no chat
 * message: it never enters the messages table, and a restart drops what still waits.
 */
export class OwnerInbox {
  private readonly byEntity = new Map<string, OwnerMessage[]>();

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

  /** Every waiting message, for the turn that starts now. */
  take(entityId: string): OwnerMessage[] {
    const taken = this.list(entityId).filter((m) => m.status === 'queued');
    this.update(entityId, taken, { status: 'running' });
    return taken;
  }

  /** The turn has ended: its record shows the messages, unless `error` says why it never began. */
  settle(entityId: string, taken: readonly OwnerMessage[], error: string | null): void {
    if (error === null) this.drop(entityId, new Set(taken.map((m) => m.id)));
    else this.update(entityId, taken, { status: 'failed', error });
  }

  /** Nothing will take the waiting messages any more. */
  failQueued(entityId: string, error: string): void {
    this.settle(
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
