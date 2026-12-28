import { describe, expect, it } from 'vitest';
import { extractPage, extractShareInfo, type ReadabilityLimits } from './html-text.js';
import { PageExtractor, type PageJob } from './page-extractor.js';

const LIMITS: ReadabilityLimits = {
  readabilityMinChars: 200,
  readabilityMaxElements: 20_000,
  readabilityMaxDepth: 40,
};

function job(body: string | Buffer, contentType = 'text/html', charset: string | null = 'utf-8') {
  return {
    page: {
      kind: 'body',
      finalUrl: 'https://a.example/1',
      status: 200,
      contentType,
      charset,
      body: Buffer.from(body),
      truncated: false,
    },
    limits: LIMITS,
  } satisfies PageJob;
}

const never = () => new AbortController().signal;

const ARTICLE = `<html><head><title>纸箱猫</title><meta property="og:title" content="做一只猫">
  <meta property="og:image" content="/cover.jpg"></head><body><nav>首页</nav><article>
  ${'<p>先把纸箱剪开，再照着图样折出耳朵，最后用胶带粘好。</p>'.repeat(20)}
  <img src="/1.jpg" alt="剪开的纸箱"></article></body></html>`;

/** The longest time the event loop stood still while `run` was going on. */
async function longestStall(run: () => Promise<unknown>): Promise<number> {
  let last = performance.now();
  let longest = 0;
  const beat = () => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  };
  const timer = setInterval(beat, 5);
  try {
    await run();
  } finally {
    clearInterval(timer);
  }
  beat();
  return longest;
}

describe('PageExtractor', () => {
  it('gives the same result as extracting on the main thread', async () => {
    const extractor = new PageExtractor();
    const jobs = [
      job(ARTICLE),
      job('<p>只有片段</p>'),
      // "中文" in GBK, declared by the page itself.
      job(
        Buffer.concat([Buffer.from('<meta charset="gbk"><p>'), Buffer.from('d6d0cec4', 'hex')]),
        'text/html',
        null,
      ),
      job('{"a":  1}\r\n\r\n\r\n', 'application/json'),
    ];
    for (const j of jobs) {
      expect(await extractor.extract(j, never())).toStrictEqual({
        page: extractPage(j.page, LIMITS),
        share: extractShareInfo(j.page),
      });
    }
  });

  it('reports an unknown charset and reads the next page', async () => {
    const extractor = new PageExtractor();
    await expect(
      extractor.extract(job('<p>x</p>', 'text/html', 'x-unknown-charset'), never()),
    ).rejects.toMatchObject({ name: 'SafeFetchError', reason: 'encoding' });
    expect((await extractor.extract(job('<p>好</p>'), never())).page.text).toBe('好');
  });

  // Each of these would hold the main thread for seconds up to minutes.
  it.each([
    ['nested tags', '<div>', {}],
    ['"<" characters', '<', {}],
    ['"<" characters over the memory limit', '<', { timeoutMs: 10_000, maxHeapMb: 64 }],
  ])('ends a page of 2 MB of %s while the event loop runs on', async (_name, unit, limits) => {
    const extractor = new PageExtractor({ timeoutMs: 300, ...limits });
    // The worker is up, so the time below is the page's own.
    await extractor.extract(job('<p>x</p>'), never());
    const hostile = job(unit.repeat(Math.ceil(2_000_000 / unit.length)));
    const start = performance.now();
    const stall = await longestStall(() =>
      expect(extractor.extract(hostile, never())).rejects.toMatchObject({
        name: 'SafeFetchError',
        reason: 'timeout',
      }),
    );
    expect(performance.now() - start).toBeLessThan(5000);
    expect(stall).toBeLessThan(1000);
    // The worker that was ended is replaced.
    expect((await extractor.extract(job('<p>好</p>'), never())).page.text).toBe('好');
  });

  it('does not charge a page for the memory of the pages before it', async () => {
    const extractor = new PageExtractor({ maxHeapMb: 300, reuseHeapMb: 60 });
    const dense = job('<b>粗</b> '.repeat(40_000));
    for (let i = 0; i < 8; i++) {
      expect((await extractor.extract(dense, never())).page.text.startsWith('粗')).toBe(true);
    }
  });

  it('ends a page at work or waiting for a worker with the reason of its signal', async () => {
    const extractor = new PageExtractor({ maxWorkers: 1, timeoutMs: 10_000 });
    const hostile = job('<div>'.repeat(400_000));
    const atWork = new AbortController();
    const waiting = new AbortController();
    const first = extractor.extract(hostile, atWork.signal);
    const second = extractor.extract(hostile, waiting.signal);
    const third = extractor.extract(job('<p>第三页</p>'), never());
    const halted = new Error('turn halted');
    waiting.abort(halted);
    await expect(second).rejects.toBe(halted);
    atWork.abort(halted);
    await expect(first).rejects.toBe(halted);
    expect((await third).page.text).toBe('第三页');
    await expect(extractor.extract(hostile, atWork.signal)).rejects.toBe(halted);
  });

  it('stops an unused worker and starts another for the next page', async () => {
    const extractor = new PageExtractor({ idleMs: 0 });
    for (const text of ['一', '二']) {
      expect((await extractor.extract(job(`<p>${text}</p>`), never())).page.text).toBe(text);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
});
