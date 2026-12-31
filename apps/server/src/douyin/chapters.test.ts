import type { SandboxPageReplyRequest } from '@eku-pi/shared';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { BrowserError } from '../net/browser.js';
import { ToolDeadlineError } from '../util/tool-budget.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { DouyinChapterReader } from './chapters.js';

const ID = '7000000000000000001';

/** A browser that gets this reply. */
function setup(reply: unknown, available = true) {
  const clock = new VirtualClock();
  const asked: SandboxPageReplyRequest[] = [];
  const logged: { msg: string; error?: string }[] = [];
  const reader = new DouyinChapterReader({
    browser: {
      available: async () => available,
      reply: async (req) => {
        asked.push(req);
        if (reply instanceof Error) throw reply;
        return { body: typeof reply === 'string' ? reply : JSON.stringify(reply) };
      },
    },
    clock,
    logger: pino({ level: 'warn' }, { write: (line) => void logged.push(JSON.parse(line)) }),
  });
  const read = (leftMs = 600_000, signal = new AbortController().signal) =>
    reader.read(ID, { signal, deadline: clock.now() + leftMs });
  return { asked, logged, read };
}

const detail = (o: object, id = ID) => ({ status_code: 0, aweme_detail: { aweme_id: id, ...o } });

describe('DouyinChapterReader', () => {
  it('reads the chapters with their points', async () => {
    const { asked, read } = setup(
      detail({
        chapter_abstract: '',
        chapter_list: null,
        recommend_chapter_info: {
          chapter_abstract: '讲怎么\n养猫。',
          recommend_chapter_list: [
            { desc: '引言', detail: '', points: [], timestamp: 0 },
            {
              desc: '喂食',
              detail: '一天两次',
              points: [{ desc: '・猫粮', detail: '看成分' }, { desc: '・水' }, {}],
              timestamp: 41_500,
            },
          ],
        },
      }),
    );
    expect(await read()).toEqual({
      ok: true,
      chapters: {
        abstract: '讲怎么 养猫。',
        chapters: [
          { atSec: 0, title: '引言', detail: '', points: [] },
          { atSec: 41, title: '喂食', detail: '一天两次', points: ['猫粮：看成分', '水'] },
        ],
      },
    });
    expect(asked).toEqual([
      {
        url: `https://www.douyin.com/video/${ID}`,
        path: '/aweme/v1/web/aweme/detail/',
        query: { aweme_id: ID },
        timeoutMs: 45_000,
      },
    ]);
  });

  it('reads the other form, and only it when both are there', async () => {
    const { read } = setup(
      detail({
        chapter_abstract: '摘要',
        chapter_list: [{ desc: '开头', detail: '说明', timestamp: 1000 }],
        recommend_chapter_info: {
          chapter_abstract: '另一份',
          recommend_chapter_list: [{ desc: '另一章' }],
        },
      }),
    );
    expect(await read()).toEqual({
      ok: true,
      chapters: {
        abstract: '摘要',
        chapters: [{ atSec: 1, title: '开头', detail: '说明', points: [] }],
      },
    });
  });

  it('tells a video without chapters from one whose page gave nothing', async () => {
    const none = setup(detail({ chapter_abstract: '', chapter_list: null }));
    expect(await none.read()).toEqual({ ok: true, chapters: null });
    expect(none.logged).toEqual([]);

    const other = detail({ chapter_abstract: '别的视频' }, '7000000000000000002');
    for (const reply of ['', { status_code: 8 }, other, new BrowserError('no page')]) {
      const failed = setup(reply);
      expect(await failed.read()).toEqual({ ok: false });
      expect(failed.logged).toMatchObject([
        { msg: 'Could not read the chapters of a Douyin video', error: expect.any(String) },
      ]);
    }
  });

  it('asks for nothing where there is no browser', async () => {
    const { asked, read } = setup(detail({ chapter_abstract: '摘要' }), false);
    expect(await read()).toEqual({ ok: true, chapters: null });
    expect(asked).toEqual([]);
  });

  it('stays within the time of the turn', async () => {
    const { asked, read } = setup(detail({}));
    await read(3_000);
    expect(asked[0]?.timeoutMs).toBe(3_000);
    expect(await read(400)).toEqual({ ok: false });
    expect(asked).toHaveLength(1);

    const late = AbortSignal.abort(new ToolDeadlineError('late'));
    expect(await setup(late.reason).read(1_000, late)).toEqual({ ok: false });
    const halted = AbortSignal.abort(new Error('halted'));
    await expect(setup(halted.reason).read(1_000, halted)).rejects.toThrow('halted');
  });
});
