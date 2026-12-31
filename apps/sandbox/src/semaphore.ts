/** Counting semaphore whose waiters give up on abort or at their deadline. */
export class Semaphore {
  private active = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(private readonly max: number) {}

  acquire(signal: AbortSignal, deadline: number): Promise<'acquired' | 'aborted' | 'timeout'> {
    if (signal.aborted) return Promise.resolve('aborted');
    if (this.active < this.max) {
      this.active++;
      return Promise.resolve('acquired');
    }
    return new Promise((resolve) => {
      const finish = (result: 'acquired' | 'aborted' | 'timeout') => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      };
      const waiter = () => finish('acquired');
      const drop = (result: 'aborted' | 'timeout') => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        finish(result);
      };
      const onAbort = () => drop('aborted');
      const timer = setTimeout(() => drop('timeout'), Math.max(0, deadline - Date.now()));
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  /** Hands the slot to the next waiter, if any, without freeing it in between. */
  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.active--;
  }
}
