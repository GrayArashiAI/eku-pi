/**
 * Serialises every RPC of one entity. Path checks in fs-ops look at the workspace before using it;
 * holding the lock, with the supervisor having killed every process of earlier runs, means nothing
 * can change the workspace in between.
 */
export class EntityLock {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(entityId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(entityId) ?? Promise.resolve();
    let release: () => void = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.tails.set(entityId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(entityId) === tail) this.tails.delete(entityId);
    }
  }

  /** Entities with a holder or waiters; used by tests. */
  get activeCount(): number {
    return this.tails.size;
  }
}
