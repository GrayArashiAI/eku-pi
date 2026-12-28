import { describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { RoleUnavailableError } from '../providers/role-steps.js';
import type { SearchAnswer, WebSearchClient } from '../providers/search/client.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { ToolBudgetExhaustedError, type ToolTime } from '../util/tool-budget.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { createWebSearchTool, renderSearchResult } from './web-search.js';

const ANSWER: SearchAnswer = {
  result: {
    hits: [
      { title: '第一条', url: 'https://a.example/1', snippet: '摘要一' },
      { title: '第二条', url: 'https://a.example/2', snippet: '' },
    ],
  },
  providerId: 'tv',
  modelId: 'tavily-search',
};

function setup(search: WebSearchClient['search'], time?: ToolTime, pictures = false) {
  const handle = openDatabase(':memory:');
  const clock = new VirtualClock();
  const queries: string[] = [];
  let spans = 0;
  let ended = 0;
  const tool = createWebSearchTool({
    client: {
      isAvailable: () => true,
      findsPictures: () => pictures,
      search: (scope, query, slot, opts) => {
        queries.push(query);
        return search(scope, query, slot, opts);
      },
    },
    scope: { entityId: null, groupId: null, modelGroupId: 'mg1' },
    settings: new AppSettingsService(handle, clock),
    pictures,
    time: time ?? {
      begin: (signal) => {
        spans += 1;
        return {
          signal,
          deadline: clock.now() + 600_000,
          end: () => {
            ended += 1;
          },
        };
      },
    },
  });
  type ToolCtx = Parameters<typeof tool.execute>[4];
  const run = async (query: string, signal?: AbortSignal, withPictures?: boolean) => {
    const params = withPictures === undefined ? { query } : { query, pictures: withPictures };
    const res = await tool.execute('call_1', params, signal, undefined, {} as ToolCtx);
    const [block] = res.content;
    if (block?.type !== 'text') throw new Error('expected text');
    return {
      text: block.text,
      isError: (res as { isError?: boolean }).isError ?? false,
      details: res.details,
    };
  };
  return { run, queries, spans: () => spans, ended: () => ended, close: () => handle.close() };
}

describe('web_search', () => {
  it('lists the hits, leaving out empty snippets, and says when there are none', () => {
    expect(renderSearchResult('驱动', ANSWER.result)).toBe(
      [
        '搜索「驱动」的结果：',
        '1. 第一条',
        'https://a.example/1',
        '摘要一',
        '',
        '2. 第二条',
        'https://a.example/2',
      ].join('\n'),
    );
    expect(renderSearchResult('驱动', { hits: [] })).toBe('没有搜到结果。');
  });

  it('searches with the query inside one span and records the answering step', async () => {
    const t = setup(async () => ANSWER);
    expect(await t.run('显卡驱动最新版本')).toEqual({
      text: renderSearchResult('显卡驱动最新版本', ANSWER.result),
      isError: false,
      details: { ok: true, providerId: 'tv', modelId: 'tavily-search', count: 2 },
    });
    expect([t.spans(), t.ended()]).toEqual([1, 1]);
    t.close();
  });

  it('lists the pictures it was asked for, where they can be opened', async () => {
    const asked: unknown[] = [];
    const search: WebSearchClient['search'] = async (_scope, _query, _slot, opts) => {
      asked.push(opts);
      return {
        ...ANSWER,
        result: {
          hits: [{ title: '第一条', url: 'https://a.example/1', snippet: '' }],
          pictures: [
            { url: 'https://a.example/1.jpg', description: '雪地里的狐狸' },
            { url: 'https://a.example/2.jpg', description: null },
          ],
        },
      };
    };
    const t = setup(search, undefined, true);
    expect((await t.run('狐狸', undefined, true)).text).toBe(
      [
        '搜索「狐狸」的结果：',
        '1. 第一条',
        'https://a.example/1',
        '',
        '相关的图片：',
        '- 雪地里的狐狸 https://a.example/1.jpg',
        '- https://a.example/2.jpg',
      ].join('\n'),
    );
    expect((await t.run('狐狸')).text).not.toContain('图片');
    t.close();
    const closed = setup(search);
    expect((await closed.run('狐狸', undefined, true)).text).not.toContain('图片');
    closed.close();
    expect(asked).toEqual([{ pictures: true }, { pictures: false }, { pictures: false }]);
    // An engine that finds none answered.
    expect(renderSearchResult('狐狸', { hits: [] }, true)).toBe(
      '没有搜到结果。\n\n没有找到相关的图片。',
    );
  });

  it('refuses a query that is empty, multi-line, padded or longer than 200 characters', async () => {
    const t = setup(async () => ANSWER);
    const refusal = '搜索词不能为空，不能换行，首尾不能有空格，最多 200 个字。';
    for (const query of ['', '两\n行', ' 前面有空格', '后面有空格 ', '字'.repeat(201)]) {
      expect(await t.run(query), JSON.stringify(query)).toMatchObject({
        text: refusal,
        isError: true,
        details: { ok: false, reason: 'query' },
      });
    }
    expect(t.queries).toEqual([]);
    expect(t.spans()).toBe(0);
    // 200 characters, one of them outside the BMP, pass.
    expect((await t.run(`😀${'字'.repeat(199)}`)).isError).toBe(false);
    t.close();
  });

  it('does not search once the turn has no time left for tools', async () => {
    const t = setup(async () => ANSWER, {
      begin: () => {
        throw new ToolBudgetExhaustedError('used up');
      },
    });
    expect(await t.run('问题')).toMatchObject({
      text: '这一轮查资料的时间已经用完，这次没有执行。',
      isError: true,
      details: { ok: false, reason: 'tool_budget' },
    });
    expect(t.queries).toEqual([]);
    t.close();
  });

  it('says the service failed when no step is usable', async () => {
    const t = setup(async () => {
      throw new RoleUnavailableError('No usable web_search step');
    });
    expect(await t.run('问题')).toMatchObject({
      text: '搜索失败：服务出错。',
      isError: true,
      details: { ok: false, reason: 'unavailable' },
    });
    expect(t.ended()).toBe(1);
    t.close();
  });

  it('passes a halt on and still ends its span', async () => {
    const halt = new AbortController();
    const t = setup(
      (_scope, _query, slot) =>
        new Promise<SearchAnswer>((_resolve, reject) => {
          slot.signal.addEventListener('abort', () => reject(slot.signal.reason), { once: true });
        }),
    );
    const running = t.run('问题', halt.signal);
    halt.abort(new Error('halt'));
    await expect(running).rejects.toThrow('halt');
    expect(t.ended()).toBe(1);
    t.close();
  });
});
