/**
 * Serialises every RPC of one entity. Path checks in fs-ops look at the workspace before using it;
 * holding the lock, with the supervisor having killed every process of earlier runs, means nothing
 * can change the workspace in between.
 *
 * The shared folder has a lock for those who change it. A chat that reads there holds only its own:
 * its run cannot change the shared files, they are replaced as a whole, and there are no links.
 */
export class EntityLock {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(entityId: string, fn: () => Promise<T>): Promise<T> {
    const { turn, leave } = this.enter(entityId);
    await turn;
    try {
      return await fn();
    } finally {
      leave();
    }
  }

  /**
   * Holds the locks of both. They are taken together, once neither has anyone waiting: with one of
   * them in hand, a caller would hold it up for as long as a command runs under the other.
   */
  async runBoth<T>(one: string, other: string, fn: () => Promise<T>): Promise<T> {
    if (one === other) return this.run(one, fn);
    for (;;) {
      const waited = [this.tails.get(one), this.tails.get(other)].filter((tail) => tail);
      if (waited.length === 0) break;
      await Promise.all(waited);
    }
    const locks = [this.enter(one), this.enter(other)];
    await Promise.all(locks.map(({ turn }) => turn));
    try {
      return await fn();
    } finally {
      for (const { leave } of locks) leave();
    }
  }

  /** Joins the end of the queue. */
  private enter(entityId: string): { turn: Promise<void>; leave: () => void } {
    const turn = this.tails.get(entityId) ?? Promise.resolve();
    let release: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = turn.then(() => done);
    this.tails.set(entityId, tail);
    return {
      turn,
      leave: () => {
        release();
        if (this.tails.get(entityId) === tail) this.tails.delete(entityId);
      },
    };
  }

  /** Entities with a holder or waiters; used by tests. */
  get activeCount(): number {
    return this.tails.size;
  }
}
