import { setTimeout as sleepFor } from 'node:timers/promises';

/**
 * A request is sent again only this long after it was first sent. A gateway whose model is stuck
 * answers after a minute, and would each time, while the next model step waits.
 */
const REPEAT_WITHIN_MS = 10_000;
/** The wait before the first repeat; it doubles for the next one. */
const FIRST_WAIT_MS = 500;

export interface RepeatOptions {
  /** How often a request is sent again. */
  times: number;
  /** A service that asks for a longer wait than this is not asked again. */
  maxWaitMs: number;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
}

/** Whether the same request may be answered when it is sent again. */
function mayPass(res: Response): boolean {
  const asked = res.headers.get('x-should-retry');
  if (asked === 'true' || asked === 'false') return asked === 'true';
  return res.status === 408 || res.status === 409 || res.status === 429 || res.status >= 500;
}

/** The wait the service asks for; null when it names none. */
async function requestedWaitMs(res: Response): Promise<number | null> {
  const inMs = Number.parseFloat(res.headers.get('retry-after-ms') ?? '');
  if (Number.isFinite(inMs)) return inMs;
  const after = res.headers.get('retry-after');
  if (after !== null) {
    const seconds = Number.parseFloat(after);
    const wait = Number.isNaN(seconds) ? Date.parse(after) - Date.now() : seconds * 1000;
    if (Number.isFinite(wait)) return wait;
  }
  if (res.status !== 429) return null;
  // Google names it in the body only.
  const delay = /"retryDelay":\s*"(\d+(?:\.\d+)?)s"/.exec(
    await res
      .clone()
      .text()
      .catch(() => ''),
  );
  return delay ? Number(delay[1]) * 1000 : null;
}

/**
 * `fetch` that sends a request again when no answer came, or one that may pass: a lost connection
 * or a busy service is often over a second later. What it returns or throws in the end is the last
 * attempt's own, so the error of the service can be classified. pi can repeat requests as well,
 * but it does so however long each attempt took, and hides the service's error behind its own when
 * the service asks for a longer wait.
 */
export function repeatQuickFailures(
  fetch: typeof globalThis.fetch,
  options: RepeatOptions,
): typeof globalThis.fetch {
  const now = options.now ?? (() => performance.now());
  const sleep =
    options.sleep ??
    ((ms, signal) => sleepFor(ms, undefined, signal === undefined ? {} : { signal }));
  return async (url, init) => {
    const signal = init?.signal ?? undefined;
    const startedAt = now();
    for (let repeats = 0; ; repeats += 1) {
      let res: Response | null = null;
      let failure: unknown;
      try {
        res = await fetch(url, init);
      } catch (err) {
        failure = err;
      }
      const isOver = signal?.aborted || repeats >= options.times || (res !== null && !mayPass(res));
      const asked = isOver || res === null ? null : await requestedWaitMs(res);
      const wait = asked ?? FIRST_WAIT_MS * 2 ** repeats;
      if (isOver || wait > options.maxWaitMs || now() - startedAt + wait > REPEAT_WITHIN_MS) {
        if (res === null) throw failure;
        return res;
      }
      // The answer is not read; the connection is free for the next attempt.
      res?.body?.cancel().catch(() => {});
      await sleep(Math.max(0, wait), signal);
    }
  };
}
