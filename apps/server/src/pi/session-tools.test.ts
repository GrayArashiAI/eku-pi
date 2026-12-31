import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentSession } from '@earendil-works/pi-coding-agent';
import type { PersonaCapabilities, ProviderKind } from '@eku-pi/shared';
import { describe, expect, it, vi } from 'vitest';
import { BilibiliService, type VideoInfo } from '../bilibili/service.js';
import { YtDlpRunner } from '../bilibili/yt-dlp.js';
import { AlertRepository } from '../db/alerts.js';
import { UrlCacheRepository } from '../db/url-cache.js';
import { MemoryRepository } from '../memory/repository.js';
import { PageReader } from '../net/page-reader.js';
import { SafeFetcher } from '../net/safe-fetch.js';
import type { RoleScope } from '../providers/role-steps.js';
import type { SearchAnswer, WebSearchClient } from '../providers/search/client.js';
import type { FakeLLMResponsePlan } from '../test-harness/fake-llm.js';
import { FakeHopClient, FakeResolver, NO_BROWSER } from '../test-harness/fake-net.js';
import { FakeProcessRunner } from '../test-harness/fake-process.js';
import { seedMemoryEntries } from '../test-harness/memory-seed.js';
import {
  allText,
  cleanups,
  descriptionOf,
  hang,
  messageText,
  type StepSpec,
  sendCall,
  setGateway,
  setup,
  silentLogger,
} from '../test-harness/session-world.js';
import type { TimerHandle } from '../util/clock.js';
import { VirtualClock } from '../util/virtual-clock.js';
import type { SessionToolsOptions } from './session-tools.js';
import { MAIN_REQUEST_TIMEOUT_MS } from './turn-state.js';

describe('web_search and fetch_url', () => {
  const searchCall = (...queries: string[]): FakeLLMResponsePlan => ({
    toolCalls: queries.map((query) => ({ name: 'web_search', arguments: { query } })),
  });

  interface SearchCall {
    query: string;
    scope: RoleScope;
    startedAt: number;
    deadline: number;
    endedAt: number | null;
    aborted: boolean;
  }

  /**
   * A web_search client on the manager's clock: its n-th call answers after durations[n] ms, or
   * rejects when its slot's signal aborts first.
   */
  function timedSearch(clock: VirtualClock, durations: readonly number[], available = true) {
    const calls: SearchCall[] = [];
    const availability: string[] = [];
    const client: WebSearchClient = {
      isAvailable: (modelGroupId) => {
        availability.push(modelGroupId);
        return available;
      },
      findsPictures: () => false,
      search: (scope, query, time) => {
        const duration = durations[calls.length];
        const call: SearchCall = {
          query,
          scope,
          startedAt: clock.now(),
          deadline: time.deadline,
          endedAt: null,
          aborted: false,
        };
        calls.push(call);
        if (duration === undefined) return Promise.reject(new Error('No search duration left'));
        return new Promise<SearchAnswer>((resolve, reject) => {
          let timer: TimerHandle | null = null;
          const onAbort = () => {
            timer?.cancel();
            call.endedAt = clock.now();
            call.aborted = true;
            reject(time.signal.reason);
          };
          timer = clock.setTimeout(() => {
            time.signal.removeEventListener('abort', onAbort);
            call.endedAt = clock.now();
            resolve({
              result: {
                hits: [{ title: `关于${query}`, url: 'https://a.example/', snippet: '摘要' }],
              },
              providerId: 'srch',
              modelId: 'tavily-search',
            });
          }, duration);
          time.signal.addEventListener('abort', onAbort, { once: true });
        });
      },
    };
    const waitForCalls = (n: number) =>
      vi.waitFor(() => {
        if (calls.length < n) throw new Error(`${calls.length} of ${n} searches started`);
      });
    return { client, calls, availability, waitForCalls };
  }

  const autoClock = () => new VirtualClock(undefined, { autoAdvanceSleep: true });

  it('registers web_search exactly when the capability is on and a step is usable', async () => {
    const prepared = async (
      capabilities: Partial<PersonaCapabilities>,
      available: boolean,
    ): Promise<{ tools: string[]; asked: string[]; modelGroupId: string }> => {
      const clock = autoClock();
      const search = timedSearch(clock, [], available);
      const h = setup({
        providers: [{ id: 'prvA', script: [] }],
        main: ['prvA'],
        capabilities,
        clock,
        search: search.client,
      });
      const { toolNames } = await h.manager.prepareSession(h.world.entityId);
      return {
        tools: [...toolNames],
        asked: search.availability,
        modelGroupId: h.world.modelGroupId,
      };
    };

    const on = await prepared({}, true);
    expect(on.tools.slice(-5)).toEqual([
      'web_search',
      'fetch_url',
      'x_post',
      'douyin_post',
      'schedule_wakeup',
    ]);
    expect(on.asked).toEqual([on.modelGroupId]);
    expect((await prepared({}, false)).tools).not.toContain('web_search');
    const off = await prepared({ webSearchEnabled: false }, true);
    expect(off.tools).not.toContain('web_search');
    expect(off.tools).toContain('fetch_url');
    expect(off.asked).toEqual([]);
    const noFetch = await prepared({ fetchUrlEnabled: false }, true);
    expect(noFetch.tools).toContain('web_search');
    expect(noFetch.tools).not.toContain('fetch_url');
  });

  it('leaves the search to a Gemini model only when the group names no search service', async () => {
    const way = async (o: {
      modelId?: string;
      kind?: ProviderKind;
      capabilities?: Partial<PersonaCapabilities>;
      webSearch?: StepSpec[];
      available?: boolean;
    }) => {
      const clock = autoClock();
      const modelId = o.modelId ?? 'gemini-3.5-flash-lite';
      const h = setup({
        providers: [{ id: 'prvG', kind: o.kind ?? 'google', modelId, script: [] }],
        main: [{ providerId: 'prvG', modelId }],
        ...(o.capabilities ? { capabilities: o.capabilities } : {}),
        ...(o.webSearch ? { webSearch: o.webSearch } : {}),
        clock,
        search: timedSearch(clock, [], o.available ?? false).client,
      });
      const { webSearch, toolNames } = await h.manager.prepareSession(h.world.entityId);
      return { webSearch, tool: toolNames.has('web_search') };
    };
    expect(await way({})).toEqual({ webSearch: 'native', tool: false });
    expect(await way({ available: true })).toEqual({ webSearch: 'tool', tool: true });
    const none = { webSearch: null, tool: false };
    expect(await way({ webSearch: ['prvS'] })).toEqual(none);
    expect(await way({ capabilities: { webSearchEnabled: false } })).toEqual(none);
    expect(await way({ modelId: 'gemini-2.5-flash' })).toEqual(none);
    expect(await way({ kind: 'openai_compat' })).toEqual(none);
  });

  it('searches in the entity scope', async () => {
    const clock = autoClock();
    const search = timedSearch(clock, [0]);
    const h = setup({
      providers: [{ id: 'prvA', script: [searchCall('显卡价格'), sendCall('查到了')] }],
      main: ['prvA'],
      clock,
      search: search.client,
    });
    const running = h.manager.runTurn(h.turnInput());
    await search.waitForCalls(1);
    await clock.advanceBy(0);
    expect((await running).outcome).toBe('completed');
    expect(search.calls[0]?.scope).toEqual({
      entityId: h.world.entityId,
      groupId: h.world.groupId,
      modelGroupId: h.world.modelGroupId,
    });
    expect(allText(h.requests('prvA')[1])).toContain(
      '搜索「显卡价格」的结果：\n1. 关于显卡价格\nhttps://a.example/\n摘要',
    );
  });

  it('rebuilds the runtime when a provider of a web_search step changes', async () => {
    const h = setup({
      providers: [{ id: 'prvA', script: [sendCall('一')] }],
      main: ['prvA'],
      webSearch: [{ providerId: 'prvS', modelId: 'tavily-search' }],
    });
    await h.manager.runTurn(h.turnInput());
    const spy = vi.spyOn(AgentSession.prototype, 'dispose');
    cleanups.push(() => spy.mockRestore());
    h.manager.invalidate({ kind: 'provider', providerId: 'prvS' });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('does not time a turn out while a tool runs longer than the turn timeout', async () => {
    const clock = autoClock();
    const search = timedSearch(clock, [250_000]);
    const h = setup({
      providers: [{ id: 'prvA', script: [searchCall('天气'), sendCall('查到了')] }],
      main: ['prvA'],
      clock,
      search: search.client,
    });
    setGateway(h, { turnTimeoutSec: 180 });
    const running = h.manager.runTurn(h.turnInput());
    await search.waitForCalls(1);
    await clock.advanceBy(250_000);
    const result = await running;
    expect(result.outcome).toBe('completed');
    expect(search.calls[0]?.endedAt).toBe((search.calls[0]?.startedAt ?? 0) + 250_000);
    expect(allText(h.requests('prvA')[1])).toContain('搜索「天气」的结果：');
    expect(h.keyPool.isInCooldown('prvA')).toBe(false);
  });

  it('does not time a turn out while a message waits for the owner', async () => {
    const clock = autoClock();
    const h = setup({
      providers: [{ id: 'prvA', script: [sendCall('大家好')] }],
      main: ['prvA'],
      clock,
    });
    setGateway(h, { turnTimeoutSec: 180 });
    let approve: (() => void) | null = null;
    const running = h.manager.runTurn({
      ...h.turnInput(),
      triggerType: 'owner',
      triggers: [],
      approveSend: () =>
        new Promise((resolve) => {
          approve = () => resolve('approved');
        }),
    });
    await vi.waitFor(() => expect(approve).not.toBeNull());
    await clock.advanceBy(3_600_000);
    expect(h.adapter.outbound).toHaveLength(0);
    (approve as (() => void) | null)?.();
    expect((await running).outcome).toBe('completed');
    expect(h.adapter.outbound).toHaveLength(1);
  });

  it('still counts the model time before and after a tool against the turn', async () => {
    const clock = autoClock();
    const later = (ms: number) => new Promise<void>((resolve) => clock.setTimeout(resolve, ms));
    const search = timedSearch(clock, [250_000]);
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [() => ({ ...searchCall('天气'), waitFor: later(100_000) }), hang],
        },
      ],
      main: ['prvA'],
      clock,
      search: search.client,
    });
    setGateway(h, { turnTimeoutSec: 180 });
    let settled = false;
    const running = h.manager.runTurn(h.turnInput()).finally(() => {
      settled = true;
    });
    await h.fake('prvA').waitForRequests(1);
    await clock.advanceBy(100_000);
    await search.waitForCalls(1);
    await clock.advanceBy(250_000);
    await h.fake('prvA').waitForRequests(2);
    // 100 s before the tool leave 80 s of the turn's 180 s; the request itself is not blamed.
    await clock.advanceBy(79_999);
    expect(settled).toBe(false);
    await clock.advanceBy(1);
    expect(await running).toMatchObject({
      outcome: 'timeout',
      error: 'main turn timed out after 180000 ms',
    });
    expect(h.adapter.outbound).toHaveLength(0);
    expect(h.keyPool.isInCooldown('prvA')).toBe(false);
  });

  it('completes a lookup whose requests together run past the step timeout', async () => {
    const clock = autoClock();
    const search = timedSearch(clock, [0, 0, 0]);
    const slow = (plan: FakeLLMResponsePlan) => () => ({ ...plan, waitFor: clock.sleep(50_000) });
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [
            slow(searchCall('甲')),
            slow(searchCall('乙')),
            slow(searchCall('丙')),
            slow(sendCall('查到了')),
          ],
        },
      ],
      main: ['prvA'],
      clock,
      search: search.client,
    });
    const start = clock.now();
    const running = h.manager.runTurn(h.turnInput());
    for (const n of [1, 2, 3]) {
      await search.waitForCalls(n);
      await clock.advanceBy(0);
    }
    const result = await running;
    // Four requests of 50 s each: 200 s of model time, none of them near the 180 s one request may take.
    expect(clock.now() - start).toBeGreaterThanOrEqual(200_000);
    expect(h.snapshot(result.snapshotId)).toMatchObject({
      outcome: 'completed',
      providerId: 'prvA',
    });
    expect(h.adapter.outbound.map((o) => o.request.text)).toEqual(['查到了']);
    expect(h.keyPool.isInCooldown('prvA')).toBe(false);
  });

  it('pauses the timer once for overlapping tools and counts their overlap once', async () => {
    const clock = autoClock();
    const search = timedSearch(clock, [100_000, 200_000, 0]);
    const h = setup({
      providers: [
        { id: 'prvA', script: [searchCall('甲', '乙'), searchCall('丙'), sendCall('好')] },
      ],
      main: ['prvA'],
      clock,
      search: search.client,
    });
    // Resumed when the first search ended, the turn timer would fire 60 s later, before the
    // second ends.
    setGateway(h, { turnTimeoutSec: 60 });
    const start = clock.now();
    const running = h.manager.runTurn(h.turnInput());
    await search.waitForCalls(2);
    await clock.advanceBy(200_000);
    await search.waitForCalls(3);
    await clock.advanceBy(0);
    expect((await running).outcome).toBe('completed');
    const [first, second, third] = search.calls;
    expect(first?.startedAt).toBe(start);
    expect(second?.startedAt).toBe(start);
    expect(first?.deadline).toBe(start + 600_000);
    expect(second?.deadline).toBe(start + 600_000);
    // 200 s of the 600 s budget used, not 300 s.
    expect((third?.deadline ?? 0) - (third?.startedAt ?? 0)).toBe(400_000);
  });

  it('refuses tools once the budget is used up, after the running stage reported its timeout', async () => {
    const clock = autoClock();
    const search = timedSearch(clock, []);
    const hop = new FakeHopClient({ 'https://a.example/slow': { status: 200, hang: true } });
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [
            { toolCalls: [{ name: 'fetch_url', arguments: { url: 'https://a.example/slow' } }] },
            searchCall('乙'),
            sendCall('查不到'),
          ],
        },
      ],
      main: ['prvA'],
      clock,
      search: search.client,
      pages: ({ settings }) =>
        new PageReader({
          fetcher: new SafeFetcher({
            resolver: new FakeResolver({ 'a.example': ['93.184.215.14'] }),
            hop,
            clock,
          }),
          browser: NO_BROWSER,
          logger: silentLogger,
          settings,
          clock,
        }),
    });
    const current = h.settings.get();
    h.settings.override({
      ...current,
      externalTools: { turnBudgetSec: 30 },
      fetchUrl: { ...current.fetchUrl, timeoutSec: 60 },
    });
    const start = clock.now();
    const running = h.manager.runTurn(h.turnInput());
    await vi.waitFor(() => {
      if (hop.exchanges.length === 0) throw new Error('no hop yet');
    });
    await clock.advanceBy(30_000);
    expect((await running).outcome).toBe('completed');
    expect(hop.exchanges[0]?.request.signal.aborted).toBe(true);
    expect(clock.now()).toBe(start + 30_000);
    expect(allText(h.requests('prvA')[1])).toContain('网页太久没响应。');
    expect(allText(h.requests('prvA')[2])).toContain('这一轮查资料的时间已经用完，这次没有执行。');
    expect(search.calls).toHaveLength(0);
  });

  it('aborts a running tool when the turn is halted', async () => {
    const clock = autoClock();
    const search = timedSearch(clock, [500_000]);
    const h = setup({
      providers: [{ id: 'prvA', script: [searchCall('甲')] }],
      main: ['prvA'],
      clock,
      search: search.client,
    });
    const running = h.manager.runTurn(h.turnInput());
    await search.waitForCalls(1);
    await h.manager.abortTurn(h.world.entityId);
    expect((await running).outcome).toBe('aborted');
    expect(search.calls[0]).toMatchObject({ aborted: true, endedAt: search.calls[0]?.startedAt });
    expect(h.requests('prvA')).toHaveLength(1);
  });
});

describe('schedule_wakeup', () => {
  it('registers the tool exactly when the capability is on', async () => {
    const prepared = async (capabilities: Partial<PersonaCapabilities>) => {
      const h = setup({
        providers: [{ id: 'prvA', script: [sendCall('好')] }],
        main: ['prvA'],
        capabilities,
      });
      await h.manager.runTurn(h.turnInput());
      return h.requests('prvA')[0];
    };
    const on = await prepared({});
    expect(on?.toolNames.at(-1)).toBe('schedule_wakeup');
    const off = await prepared({ wakeupEnabled: false });
    expect(off?.toolNames).not.toContain('schedule_wakeup');
  });

  it('records whether a stranger was part of the turn that schedules a wakeup', async () => {
    const create = (prompt: string): FakeLLMResponsePlan => ({
      toolCalls: [
        { name: 'schedule_wakeup', arguments: { action: 'create', after_minutes: 30, prompt } },
      ],
    });
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [create('提醒大家开黑'), sendCall('定好了'), create('问阿光'), sendCall('好')],
        },
      ],
      main: ['prvA'],
    });
    const stranger = h.turnInput('半小时后提醒大家开黑');
    await h.manager.runTurn(stranger);
    const operator = { ...h.turnInput('半小时后问阿光'), triggeredByNonOperator: false };
    await h.manager.runTurn(operator);

    const result = h
      .requests('prvA')[1]
      ?.messages.filter((m) => m.role === 'toolResult')
      .at(-1);
    expect(messageText(result)).toMatch(/^已定好 w1：\d{4}-\d\d-\d\d \d\d:\d\d 唤醒。$/);
    expect(h.wakeups.repo.getByNo(h.world.entityId, 1)).toMatchObject({
      createdBy: 'agent',
      originNonOperator: true,
      prompt: '提醒大家开黑',
    });
    expect(h.wakeups.repo.getByNo(h.world.entityId, 2)).toMatchObject({
      originNonOperator: false,
    });
  });

  it('runs a turn of wakeups alone and refuses a turn with neither triggers nor wakeups', async () => {
    const h = setup({ providers: [{ id: 'prvA', script: [sendCall('开黑啦')] }], main: ['prvA'] });
    const base = h.turnInput('今晚谁有空');
    const wakeup = {
      id: 'wku_1',
      no: 1,
      fireAt: h.clock.now(),
      prompt: '提醒大家开黑',
      createdBy: 'agent' as const,
      originNonOperator: false,
    };
    const result = await h.manager.runTurn({
      ...base,
      userMessage: `${base.userMessage}\n<wakeup id="w1" at="2026-12-18 16:00" by="我">提醒大家开黑</wakeup>`,
      turnNote: '<turn_note>【定时唤醒】</turn_note>',
      triggers: [],
      triggerType: 'wakeup',
      triggeredByNonOperator: false,
      wakeups: [wakeup],
    });
    expect(result.outcome).toBe('completed');
    expect(h.outbound().map((m) => [m.normalizedContent, m.replyMode])).toEqual([
      ['开黑啦', 'wakeup'],
    ]);
    expect(h.snapshot(result.snapshotId).triggerType).toBe('wakeup');

    expect(
      await h.manager.runTurn({ ...h.turnInput('又一句'), triggers: [], triggerType: 'wakeup' }),
    ).toMatchObject({
      outcome: 'not_started',
      error: 'A turn needs at least one trigger or wakeup',
    });
  });
});

describe('Bilibili tools', () => {
  const autoClock = () => new VirtualClock(undefined, { autoAdvanceSleep: true });
  const VIDEO = 'https://www.bilibili.com/video/BV1FakeVidA1';
  const INFO: VideoInfo = {
    id: 'BV1FakeVidA1',
    page: null,
    t: null,
    title: '纸箱猫',
    uploader: null,
    publishedAt: null,
    durationSec: 60,
    views: null,
    likes: null,
    comments: null,
    description: '',
    cover: null,
    url: VIDEO,
  };
  const subtitlesCall: FakeLLMResponsePlan = {
    toolCalls: [{ name: 'bilibili_subtitles', arguments: { video: 'BV1FakeVidA1' } }],
  };

  /** A Bilibili service whose subtitles take `durationMs` on the clock. */
  function slowBilibili(clock: VirtualClock, durationMs: number) {
    const started: number[] = [];
    const service: SessionToolsOptions['external']['bilibili'] = {
      available: () => true,
      hasLogin: () => true,
      videoInfo: () => Promise.reject(new Error('No video info scripted')),
      search: () => Promise.reject(new Error('No search scripted')),
      speech: (_input, _scope, _transcribe, time) => {
        started.push(clock.now());
        return new Promise((resolve, reject) => {
          const timer = clock.setTimeout(
            () =>
              resolve({
                ok: true,
                value: {
                  info: INFO,
                  speech: { source: 'ai', language: 'ai-zh', text: '大家好', fallbackReason: null },
                },
              }),
            durationMs,
          );
          time.signal.addEventListener(
            'abort',
            () => {
              timer.cancel();
              reject(time.signal.reason);
            },
            { once: true },
          );
        });
      },
    };
    return { service, started };
  }

  it('registers the tools that can work: yt-dlp for all of them, a login or transcription for subtitles', async () => {
    const turn = async (
      capabilities: Partial<PersonaCapabilities>,
      available: boolean,
      transcription = false,
      login = true,
    ) => {
      const askedFor: string[] = [];
      const h = setup({
        providers: [{ id: 'prvA', script: [sendCall('好')] }],
        main: ['prvA'],
        capabilities,
        bilibili: () => ({
          available: () => available,
          hasLogin: () => login,
          videoInfo: () => Promise.reject(new Error('unused')),
          search: () => Promise.reject(new Error('unused')),
          speech: () => Promise.reject(new Error('unused')),
        }),
        audioAvailable: (modelGroupId) => {
          askedFor.push(modelGroupId);
          return transcription;
        },
      });
      await h.manager.runTurn(h.turnInput());
      return { req: h.requests('prvA')[0], askedFor, modelGroupId: h.world.modelGroupId };
    };

    const on = await turn({}, true);
    expect(on.req?.toolNames.slice(-7)).toEqual([
      'fetch_url',
      'x_post',
      'douyin_post',
      'bilibili_video',
      'bilibili_search',
      'bilibili_subtitles',
      'schedule_wakeup',
    ]);
    expect(descriptionOf(on.req, 'fetch_url')).toBe(
      '打开一个网址：网页读出正文，图片和 MP4 视频给出 #编号和描述。只能打开公开的 http 和 https 网址；压缩包这类文件读不了。B 站视频用 bilibili_video。X 帖子用 x_post。抖音用 douyin_post。正文很长时分段返回，用 offset 继续读。',
    );
    expect(descriptionOf(on.req, 'bilibili_subtitles')).toBe(
      '读 B 站视频的字幕，问视频内容时用它，不要只看标题和简介就下结论。先给 UP 主上传的中文字幕，没有就给 B 站的 AI 字幕。没有字幕的视频读不了。很长时分段返回，用 offset 继续读。',
    );
    expect(on.askedFor).toEqual([on.modelGroupId]);

    const transcribing = await turn({}, true, true);
    expect(descriptionOf(transcribing.req, 'bilibili_subtitles')).toBe(
      '读 B 站视频里说了什么，问视频内容时用它，不要只看标题和简介就下结论。先给 UP 主上传的中文字幕，没有就给 B 站的 AI 字幕，都没有就下载音频转写成文字（要等一会儿）。很长时分段返回，用 offset 继续读。',
    );

    // Without a login nothing but the transcription can read a video's speech.
    const loggedOut = await turn({}, true, false, false);
    expect(loggedOut.req?.toolNames).toContain('bilibili_search');
    expect(loggedOut.req?.toolNames).not.toContain('bilibili_subtitles');
    const heard = await turn({}, true, true, false);
    expect(heard.req?.toolNames).toContain('bilibili_subtitles');

    for (const off of [await turn({}, false), await turn({ bilibiliEnabled: false }, true)]) {
      expect(off.req?.toolNames).not.toContain('bilibili_video');
      expect(off.req?.toolNames).not.toContain('bilibili_subtitles');
      expect(descriptionOf(off.req, 'fetch_url')).toBe(
        '打开一个网址：网页读出正文，图片和 MP4 视频给出 #编号和描述。只能打开公开的 http 和 https 网址；压缩包这类文件读不了。X 帖子用 x_post。抖音用 douyin_post。正文很长时分段返回，用 offset 继续读。',
      );
    }
  });

  it('rebuilds the runtime when a provider of a transcribe step changes', async () => {
    const h = setup({
      providers: [{ id: 'prvA', script: [sendCall('一')] }],
      main: ['prvA'],
      transcribe: [{ providerId: 'prvT', modelId: 'whisper-1' }],
    });
    await h.manager.runTurn(h.turnInput());
    const spy = vi.spyOn(AgentSession.prototype, 'dispose');
    cleanups.push(() => spy.mockRestore());
    h.manager.invalidate({ kind: 'provider', providerId: 'prvT' });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('does not time a turn out while bilibili_subtitles runs longer than the turn timeout', async () => {
    const clock = autoClock();
    const slow = slowBilibili(clock, 250_000);
    const h = setup({
      providers: [{ id: 'prvA', script: [subtitlesCall, sendCall('看完了')] }],
      main: ['prvA'],
      clock,
      bilibili: () => slow.service,
    });
    setGateway(h, { turnTimeoutSec: 180 });
    const running = h.manager.runTurn(h.turnInput());
    await vi.waitFor(() => expect(slow.started).toHaveLength(1));
    await clock.advanceBy(250_000);
    expect((await running).outcome).toBe('completed');
    expect(allText(h.requests('prvA')[1])).toContain(
      '《纸箱猫》的字幕（B 站 AI 生成，可能有错字）：\n大家好',
    );
  });

  it('kills the running yt-dlp when the turn is halted', async () => {
    const clock = autoClock();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-test-sm-ytdlp-'));
    cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const proc = new FakeProcessRunner(clock, [
      {
        args: [
          '--ignore-config',
          '--no-cache-dir',
          '--no-progress',
          '--encoding',
          'utf-8',
          '--sleep-requests',
          '0.5',
          '-J',
          '--no-playlist',
          '--skip-download',
          '--write-subs',
          '--sub-langs',
          'all,-danmaku',
          VIDEO,
        ],
        hang: true,
      },
    ]);
    const h = setup({
      providers: [{ id: 'prvA', script: [subtitlesCall] }],
      main: ['prvA'],
      clock,
      bilibili: ({ settings, handle }) => {
        const alerts = new AlertRepository(handle);
        const service = new BilibiliService({
          runner: new YtDlpRunner({
            binary: 'yt-dlp',
            run: proc.run,
            sessdata: { current: () => ({ state: 'missing' }) },
            settings,
            clock,
            logger: silentLogger,
            alerts,
            tmpRoot,
          }),
          fetcher: new SafeFetcher({
            resolver: new FakeResolver(),
            hop: new FakeHopClient(),
            clock,
          }),
          cache: new UrlCacheRepository(handle),
          audio: { transcribe: () => Promise.reject(new Error('No transcription')) },
          sessdata: { markExpired: () => {}, loginState: () => 'missing' },
          settings,
          clock,
          logger: silentLogger,
        });
        return {
          available: () => true,
          hasLogin: () => true,
          videoInfo: (...args) => service.videoInfo(...args),
          search: (...args) => service.search(...args),
          speech: (...args) => service.speech(...args),
        };
      },
    });
    const running = h.manager.runTurn(h.turnInput());
    await vi.waitFor(() => expect(proc.calls).toHaveLength(1));
    await h.manager.abortTurn(h.world.entityId);
    expect((await running).outcome).toBe('aborted');
    expect(proc.calls[0]?.killedBy).toBe('signal');
    expect(h.requests('prvA')).toHaveLength(1);
  });
});

describe('memory tools', () => {
  const RECALL_LINE = '【记忆】列出你有长期记忆的人';

  it('registers recall_memory with a memory_recall step', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [sendCall('一')] },
        { id: 'prvR', script: [] },
      ],
      main: ['prvA'],
      recall: ['prvR'],
    });
    await h.manager.runTurn(h.turnInput());
    const [req] = h.requests('prvA');
    expect(req?.toolNames).toEqual(expect.arrayContaining(['recall_memory', 'remember']));
    expect(req?.systemPrompt).toContain('## 长期记忆\n- <memories> 里的旧记忆');
    expect(req?.systemPrompt).toContain(RECALL_LINE);
    expect(h.alertCodes()).toEqual([]);
  });

  it('leaves recall_memory and its prompt line out without a memory_recall step', async () => {
    const h = setup({
      providers: [{ id: 'prvA', script: [sendCall('一')] }],
      main: ['prvA'],
    });
    await h.manager.runTurn(h.turnInput());
    const [req] = h.requests('prvA');
    expect(req?.toolNames).toContain('remember');
    expect(req?.toolNames).not.toContain('recall_memory');
    expect(req?.systemPrompt).toContain('## 长期记忆\n- <memories> 里的旧记忆');
    expect(req?.systemPrompt).not.toContain(RECALL_LINE);
    expect(h.alertCodes()).toEqual(['MEMORY_RECALL_UNCONFIGURED']);
  });

  it('has neither tool nor the prompt section with memory off', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [sendCall('一')] },
        { id: 'prvR', script: [] },
      ],
      main: ['prvA'],
      recall: ['prvR'],
      capabilities: { memoryEnabled: false },
    });
    await h.manager.runTurn(h.turnInput());
    const [req] = h.requests('prvA');
    expect(req?.toolNames).not.toContain('recall_memory');
    expect(req?.toolNames).not.toContain('remember');
    expect(req?.systemPrompt).not.toContain('长期记忆');
    expect(h.alertCodes()).toEqual([]);
  });

  it('stores the injected ids and the ones recall_memory returned in the snapshot', async () => {
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [
            { toolCalls: [{ name: 'recall_memory', arguments: { query: '大家怎么叫我' } }] },
            sendCall('好的'),
          ],
        },
        // Numbered by category: the group meme is 1, the directive 2.
        { id: 'prvR', script: [{ text: '2,1' }] },
      ],
      main: ['prvA'],
      recall: ['prvR'],
    });
    const book = { groupId: h.world.groupId, personaId: h.world.personaId };
    const [meme, directive] = seedMemoryEntries(h.handle, book, [
      {
        category: 'group_meme',
        content: '大家管这个群叫「摸鱼群」',
        about: 'group',
        sourceAt: h.clock.now() - 86_400_000,
      },
      {
        category: 'bot_directive',
        content: '大家叫我小艾',
        about: 'group',
        sourceAt: h.clock.now() - 86_400_000,
      },
    ]);
    if (!meme || !directive) throw new Error('Seeded entries are missing');
    const result = await h.manager.runTurn({ ...h.turnInput(), recalledMemoryIds: [meme.id] });
    expect(result.outcome).toBe('completed');
    const toolResult = messageText(
      h.requests('prvA')[1]?.messages.find((m) => m.role === 'toolResult'),
    );
    expect(toolResult).toContain('<memory date=');
    expect(toolResult).toContain('>大家叫我小艾</memory>');
    // The injected entry came back from the tool too; it is listed once.
    expect(JSON.parse(h.snapshot(result.snapshotId).recalledMemoryIdsJson)).toEqual([
      meme.id,
      directive.id,
    ]);
  });

  it('keeps only the injected ids when a timeout retry drops what recall_memory returned', async () => {
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [
            { toolCalls: [{ name: 'recall_memory', arguments: { query: '大家怎么叫我' } }] },
            hang,
          ],
        },
        { id: 'prvB', script: [sendCall('好的')] },
        { id: 'prvR', script: [{ text: '1' }] },
      ],
      main: ['prvA', 'prvB'],
      recall: ['prvR'],
    });
    const [directive] = seedMemoryEntries(
      h.handle,
      { groupId: h.world.groupId, personaId: h.world.personaId },
      [
        {
          category: 'bot_directive',
          content: '大家叫我小艾',
          about: 'group',
          sourceAt: h.clock.now() - 86_400_000,
        },
      ],
    );
    if (!directive) throw new Error('Seeded entry is missing');
    const running = h.manager.runTurn({ ...h.turnInput(), recalledMemoryIds: ['mem_injected'] });
    await h.fake('prvA').waitForRequests(2);
    expect(allText(h.requests('prvA')[1])).toContain('大家叫我小艾');
    await h.clock.advanceBy(MAIN_REQUEST_TIMEOUT_MS);
    const result = await running;

    expect(h.snapshot(result.snapshotId)).toMatchObject({
      outcome: 'completed',
      providerId: 'prvB',
    });
    expect(allText(h.requests('prvB')[0])).not.toContain('大家叫我小艾');
    expect(JSON.parse(h.snapshot(result.snapshotId).recalledMemoryIdsJson)).toEqual([
      'mem_injected',
    ]);
  });

  it('stores the id remember wrote in the snapshot', async () => {
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [
            {
              toolCalls: [
                {
                  name: 'remember',
                  arguments: { uid: 'u1', category: '个人', text: '我下周三生日' },
                },
              ],
            },
            sendCall('记住了'),
          ],
        },
      ],
      main: ['prvA'],
    });
    const input = h.turnInput('记住，我下周三生日');
    const result = await h.manager.runTurn(input);
    expect(result.outcome).toBe('completed');
    const toolResult = messageText(
      h.requests('prvA')[1]?.messages.find((m) => m.role === 'toolResult'),
    );
    expect(toolResult).toBe('记下了。');
    const [entry] = new MemoryRepository(h.handle).listActive({
      groupId: h.world.groupId,
      personaId: h.world.personaId,
    });
    expect(entry?.sourceMessageIdsJson).toBe(JSON.stringify([input.triggers[0]?.messageId]));
    expect(JSON.parse(h.snapshot(result.snapshotId).recalledMemoryIdsJson)).toEqual([entry?.id]);
  });
});
