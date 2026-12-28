import { describe, expect, it } from 'vitest';
import type { TypingResult } from '../adapters/platform.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { TypingIndicator } from './typing-indicator.js';

function setup(answer: (seconds: number) => Promise<TypingResult> = async () => ({ ok: true })) {
  const clock = new VirtualClock();
  const asked: number[] = [];
  const failures: string[] = [];
  const typing = new TypingIndicator({
    show: (seconds) => {
      asked.push(seconds);
      return answer(seconds);
    },
    clock,
    onFailure: (detail) => failures.push(detail.error),
  });
  return { clock, asked, failures, typing };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('TypingIndicator', () => {
  it('renews itself while she works and stops at her message', async () => {
    const t = setup();
    t.typing.show();
    t.typing.show();
    await t.clock.advanceBy(49_999);
    expect(t.asked).toEqual([60]);
    await t.clock.advanceBy(50_001);
    expect(t.asked).toEqual([60, 60, 60]);

    t.typing.sent();
    await t.clock.advanceBy(120_000);
    t.typing.end();
    await flush();
    expect(t.asked).toEqual([60, 60, 60]);
  });

  it('is taken back at the end when no message did it, and not shown afterwards', async () => {
    const t = setup();
    t.typing.show();
    t.typing.end();
    t.typing.show();
    await t.clock.advanceBy(120_000);
    await flush();
    expect(t.asked).toEqual([60, 0]);
  });

  it('is taken back at the end when the request may have come after her message', async () => {
    let answer: (result: TypingResult) => void = () => {};
    const t = setup((seconds) =>
      seconds === 0
        ? Promise.resolve({ ok: true })
        : new Promise((resolve) => {
            answer = resolve;
          }),
    );
    t.typing.show();
    await flush();
    t.typing.sent();
    t.typing.end();
    await flush();
    expect(t.asked).toEqual([60]);
    answer({ ok: true });
    await flush();
    expect(t.asked).toEqual([60, 0]);
  });

  it('gives up after a refusal and reports it once', async () => {
    const t = setup(async () => ({ ok: false, code: 1, error: 'no' }));
    t.typing.show();
    await flush();
    t.typing.show();
    await t.clock.advanceBy(120_000);
    t.typing.end();
    await flush();
    expect(t.asked).toEqual([60]);
    expect(t.failures).toEqual(['no']);
  });
});
