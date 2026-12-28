import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { untilAborted } from '../util/abort.js';
import type { ExtractedPage, PageShareInfo, ReadabilityLimits } from './html-text.js';
import { SafeFetchError, type SafeFetchFailure, type SafeFetchResult } from './safe-fetch.js';

type FetchedPage = Extract<SafeFetchResult, { kind: 'body' }>;

export interface PageJob {
  page: FetchedPage;
  limits: ReadabilityLimits;
}

export type PageAnswer =
  | { type: 'started' }
  | ({ type: 'done' } & PageContent)
  | { type: 'failed'; reason: SafeFetchFailure; message: string };

export interface PageContent {
  page: ExtractedPage;
  /** null when the page is not HTML. */
  share: PageShareInfo | null;
}

export interface PageExtractorLimits {
  /** Real time one page may take, from the moment the worker starts on it. */
  timeoutMs: number;
  /** V8 heap of one worker, garbage included. */
  maxHeapMb: number;
  /** A worker that holds more than this after a page is replaced instead of reused. */
  reuseHeapMb: number;
  maxWorkers: number;
  /** An unused worker is stopped after this long, which frees the memory of its last page. */
  idleMs: number;
}

const DEFAULT_LIMITS: PageExtractorLimits = {
  timeoutMs: 5000,
  maxHeapMb: 512,
  reuseHeapMb: 128,
  maxWorkers: 2,
  idleMs: 60_000,
};

/**
 * V8's own limit for a worker. A single large allocation that meets it ends the whole process
 * instead of the worker, so maxHeapMb is watched from outside and this one stays out of reach:
 * parsing fills well under 1 GB per second.
 */
const HARD_HEAP_MB = 2048;
const HEAP_CHECK_MS = 100;

function startWorker(): Worker {
  // The worker sits next to this file: .js in the build, .ts under tsx and Vitest. Node itself
  // does not map the .js import specifiers of a .ts file, so there the worker loads tsx.
  const fromSource = import.meta.url.endsWith('.ts');
  const worker = new Worker(
    new URL(fromSource ? './page-worker.ts' : './page-worker.js', import.meta.url),
    {
      resourceLimits: { maxOldGenerationSizeMb: HARD_HEAP_MB },
      ...(fromSource && {
        execArgv: ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href],
      }),
    },
  );
  // An 'error' event without a listener would end the process.
  worker.on('error', () => {});
  return worker;
}

/**
 * Runs the extraction of fetched pages in worker threads. Parsing is synchronous and hostile
 * markup can keep it busy for minutes, so only ending the thread can stop it. A worker is reused
 * while its pages end normally, since a new one has to load the parser first.
 */
export class PageExtractor {
  private readonly limits: PageExtractorLimits;
  private readonly idle: Array<{ worker: Worker; timer: NodeJS.Timeout }> = [];
  /** Workers at work or being stopped. */
  private busy = 0;
  private waiting: Array<() => void> = [];

  constructor(limits: Partial<PageExtractorLimits> = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
  }

  /**
   * Fails with SafeFetchError('timeout') when the page takes too long or too much memory, or its
   * worker dies on it, and with the signal's reason when that aborts.
   */
  async extract(job: PageJob, signal: AbortSignal): Promise<PageContent> {
    while (this.busy >= this.limits.maxWorkers) {
      await untilAborted(new Promise<void>((resolve) => this.waiting.push(resolve)), signal);
    }
    signal.throwIfAborted();
    const worker = this.takeIdle() ?? startWorker();
    this.busy += 1;
    // The process stays up for a page at work, never for an idle worker.
    worker.ref();
    let answer: Exclude<PageAnswer, { type: 'started' }>;
    try {
      answer = await this.run(worker, job, signal);
    } catch (err) {
      void worker.terminate().finally(() => this.release());
      throw err;
    }
    // V8 keeps the garbage of earlier pages for long, and the next page would be charged for it.
    const heap = await worker.getHeapStatistics().catch(() => null);
    if (heap && heap.used_heap_size <= this.limits.reuseHeapMb * 2 ** 20) {
      worker.unref();
      this.putIdle(worker);
      this.release();
    } else {
      void worker.terminate().finally(() => this.release());
    }
    if (answer.type === 'failed') throw new SafeFetchError(answer.reason, answer.message);
    return { page: answer.page, share: answer.share };
  }

  private run(
    worker: Worker,
    job: PageJob,
    signal: AbortSignal,
  ): Promise<Exclude<PageAnswer, { type: 'started' }>> {
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      let heapCheck: NodeJS.Timeout | undefined;
      const fail = (err: unknown) => {
        settled();
        reject(err);
      };
      const onMessage = (answer: PageAnswer) => {
        if (answer.type !== 'started') {
          settled();
          resolve(answer);
          return;
        }
        const { timeoutMs, maxHeapMb } = this.limits;
        timer = setTimeout(
          () => fail(new SafeFetchError('timeout', `page not parsed in ${timeoutMs} ms`)),
          timeoutMs,
        );
        heapCheck = setInterval(async () => {
          // Rejects once the worker has ended, which 'exit' reports as well.
          const heap = await worker.getHeapStatistics().catch(() => null);
          if (heap && heap.used_heap_size > maxHeapMb * 2 ** 20) {
            fail(new SafeFetchError('timeout', `page took over ${maxHeapMb} MB to parse`));
          }
        }, HEAP_CHECK_MS);
      };
      // Before 'started' the worker itself is broken; after it, the page was too much for it.
      const onError = (err: unknown) =>
        fail(timer ? new SafeFetchError('timeout', `page worker died: ${String(err)}`) : err);
      const onExit = (code: number) => onError(new Error(`page worker exited with code ${code}`));
      const onAbort = () => fail(signal.reason);
      const settled = () => {
        clearTimeout(timer);
        clearInterval(heapCheck);
        worker.off('message', onMessage).off('error', onError).off('exit', onExit);
        signal.removeEventListener('abort', onAbort);
      };
      worker.on('message', onMessage).on('error', onError).on('exit', onExit);
      signal.addEventListener('abort', onAbort, { once: true });
      worker.postMessage(job);
    });
  }

  private takeIdle(): Worker | undefined {
    for (let entry = this.idle.pop(); entry; entry = this.idle.pop()) {
      clearTimeout(entry.timer);
      // An ended worker has no thread id and would never answer.
      if (entry.worker.threadId !== -1) return entry.worker;
    }
    return undefined;
  }

  private putIdle(worker: Worker): void {
    const timer = setTimeout(() => {
      this.idle.splice(
        this.idle.findIndex((entry) => entry.worker === worker),
        1,
      );
      void worker.terminate();
    }, this.limits.idleMs);
    timer.unref();
    this.idle.push({ worker, timer });
  }

  private release(): void {
    this.busy -= 1;
    const waiting = this.waiting;
    this.waiting = [];
    for (const wake of waiting) wake();
  }
}
