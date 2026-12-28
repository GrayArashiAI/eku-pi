import { describe, expect, it } from 'vitest';
import { repeatQuickFailures } from './repeat-request.js';

interface Attempt {
  /** Seconds until the answer or the failure. */
  after?: number;
  status?: number;
  headers?: Record<string, string>;
  body?: string;
}

/** Runs one request against `attempts`; an attempt without a status brings no answer. */
async function run(attempts: Attempt[], options: { times?: number; signal?: AbortSignal } = {}) {
  let now = 0;
  const startedAt: number[] = [];
  const fetch = repeatQuickFailures(
    async () => {
      const attempt = attempts[startedAt.length];
      startedAt.push(now);
      if (!attempt) throw new Error('no attempt left');
      now += (attempt.after ?? 0) * 1000;
      if (attempt.status === undefined) throw new TypeError(`fetch failed ${startedAt.length}`);
      return new Response(attempt.body ?? 'busy', {
        status: attempt.status,
        ...(attempt.headers ? { headers: attempt.headers } : {}),
      });
    },
    {
      times: options.times ?? 2,
      maxWaitMs: 5_000,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
  );
  const outcome = await fetch('https://service.test', {
    method: 'POST',
    ...(options.signal ? { signal: options.signal } : {}),
  }).then(
    async (res) => `${res.status} ${await res.text()}`,
    (err: unknown) => String(err),
  );
  return { outcome, startedAt };
}

const OK: Attempt = { status: 200, body: 'ok' };

describe('repeatQuickFailures', () => {
  it('sends a request again after a lost connection and after a busy service', async () => {
    expect(await run([{}, { status: 503 }, OK])).toEqual({
      outcome: '200 ok',
      startedAt: [0, 500, 1500],
    });
  });

  it('ends with what the last attempt brought', async () => {
    expect(await run([{}, {}, {}, OK])).toMatchObject({ outcome: 'TypeError: fetch failed 3' });
    const busy = { status: 429, body: 'insufficient_quota' };
    expect(await run([busy, busy, busy, OK])).toMatchObject({ outcome: '429 insufficient_quota' });
  });

  it('sends a request once when it may not be repeated', async () => {
    expect((await run([{ status: 400 }, OK])).startedAt).toHaveLength(1);
    expect((await run([{ status: 503 }, OK], { times: 0 })).startedAt).toHaveLength(1);
    const no = { status: 503, headers: { 'x-should-retry': 'false' } };
    expect((await run([no, OK])).startedAt).toHaveLength(1);
    expect((await run([{}, OK], { signal: AbortSignal.abort() })).startedAt).toHaveLength(1);
  });

  it('leaves a failure that took long to the next step', async () => {
    expect(await run([{ after: 60, status: 504 }, OK])).toEqual({
      outcome: '504 busy',
      startedAt: [0],
    });
    expect((await run([{ after: 6 }, { after: 6 }, OK])).startedAt).toEqual([0, 6500]);
  });

  it('waits as long as the service asks, unless that is too long', async () => {
    const asks = (headers: Record<string, string>) => ({ status: 429, headers });
    expect((await run([asks({ 'retry-after': '3' }), OK])).startedAt).toEqual([0, 3000]);
    expect((await run([asks({ 'retry-after-ms': '40' }), OK])).startedAt).toEqual([0, 40]);
    expect(await run([asks({ 'retry-after': '60' }), OK])).toEqual({
      outcome: '429 busy',
      startedAt: [0],
    });
    // Google's way of asking.
    const body = JSON.stringify({ error: { details: [{ retryDelay: '34.07s' }] } }, null, 2);
    expect(await run([{ status: 429, body }, OK])).toEqual({
      outcome: `429 ${body}`,
      startedAt: [0],
    });
  });
});
