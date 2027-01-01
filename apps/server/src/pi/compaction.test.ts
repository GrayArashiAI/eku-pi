import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { describe, expect, it, vi } from 'vitest';
import {
  allText,
  hang,
  type ManagerOptions,
  messageText,
  type ProviderSpec,
  recordingMemoryHook,
  type ScriptEntry,
  sendCall,
  setGateway,
  setup,
  type WorldOptions,
} from '../test-harness/session-world.js';
import { toPiTokens } from './compaction.js';
import type { CompactionRequest } from './hooks.js';
import { MAIN_REQUEST_TIMEOUT_MS } from './turn-state.js';

let ids = 0;
const base = () => ({ id: `e${++ids}`, parentId: null, timestamp: '2026-11-20T00:00:00.000Z' });

const entry = (message: AgentMessage): SessionEntry => ({ type: 'message', ...base(), message });

/** A message of as many tokens as pi counts them. */
const chat = (tokens: number) =>
  entry({ role: 'user', content: '聊'.repeat(tokens * 4), timestamp: 1 });

/** An answer that adds nothing itself, with the size of the context after it. */
const answer = (totalTokens: number, over: Partial<AssistantMessage> = {}) =>
  entry({
    role: 'assistant',
    content: [],
    api: 'openai-completions',
    provider: 'p',
    model: 'm',
    usage: {
      input: totalTokens,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'toolUse',
    timestamp: 2,
    ...over,
  });

const compaction = (): SessionEntry => ({
  type: 'compaction',
  ...base(),
  summary: '摘要',
  firstKeptEntryId: 'e1',
  tokensBefore: 1,
});

describe('toPiTokens', () => {
  it('goes by how much the context grew, leaving out what was there from the start', () => {
    const branch = [
      chat(500),
      answer(9000),
      chat(4000),
      answer(17_000),
      chat(1000),
      answer(19_000),
    ];
    expect(toPiTokens(20_000, branch)).toBe(10_000);
  });

  it('leaves the number alone until there is enough to compare', () => {
    expect(toPiTokens(20_000, [])).toBe(20_000);
    expect(toPiTokens(20_000, [chat(10_000), answer(30_000)])).toBe(20_000);
    expect(toPiTokens(20_000, [answer(9000), chat(1000), answer(12_000)])).toBe(20_000);
  });

  it('does not compare across a compaction or a change of the model', () => {
    const grown = [answer(9000), chat(4000), answer(17_000)];
    const compacted = [...grown, compaction(), chat(100), answer(12_000)];
    expect(toPiTokens(20_000, compacted)).toBe(10_000);
    const switched = [...grown, chat(100), answer(60_000, { model: 'n' })];
    expect(toPiTokens(20_000, switched)).toBe(10_000);
  });

  it('passes over answers without a count', () => {
    const failed = answer(500_000, { stopReason: 'error' });
    const branch = [answer(9000), chat(2000), failed, answer(0), chat(2000), answer(17_000)];
    expect(toPiTokens(20_000, branch)).toBe(10_000);
  });

  it('leaves out what was edited out of the context', () => {
    const timedOut = chat(4000);
    const edit: SessionEntry = {
      type: 'context_edit',
      ...base(),
      targetId: timedOut.id,
      replacement: null,
    };
    const branch = [answer(9000), timedOut, edit, chat(4000), answer(17_000)];
    expect(toPiTokens(20_000, branch)).toBe(10_000);
  });

  it('stays between a token for each character and what pi counts', () => {
    expect(toPiTokens(20_000, [answer(1000), chat(100), answer(50_000)])).toBe(5000);
    expect(toPiTokens(20_000, [answer(1000), chat(50_000), answer(9000)])).toBe(20_000);
  });
});

function agentText(messages: readonly AgentMessage[]): string {
  return messages
    .map((m) => {
      if (m.role !== 'user' && m.role !== 'assistant' && m.role !== 'toolResult') return '';
      if (typeof m.content === 'string') return m.content;
      return m.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
    })
    .join('\n');
}

describe('compaction', () => {
  const big = (label: string) => `${label}${'很长的聊天内容。'.repeat(500)}`;
  const smallWindow = {
    contextWindow: 8000,
    compactionPolicyJson: JSON.stringify({ reserveTokens: 1024, keepRecentTokens: 1024 }),
  };
  /** The first kept entry of the one compaction among a turn's entries. */
  const cutIn = (turnEntriesJson: string) => {
    const entries = JSON.parse(turnEntriesJson) as Array<{
      type: string;
      firstKeptEntryId?: string;
    }>;
    const compactions = entries.filter((e) => e.type === 'compaction');
    expect(compactions).toHaveLength(1);
    return compactions[0]?.firstKeptEntryId;
  };

  it('uses the handler summary and reports the turns before the running one once pi saved it', async () => {
    const memory = recordingMemoryHook();
    const compact = vi.fn(async () => ({ summary: 'SUMMARY-XYZ' }));
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [sendCall('一'), { ...sendCall('二'), inputTokens: 7500 }, sendCall('三')],
          ...smallWindow,
        },
      ],
      main: ['prvA'],
      compactionHandler: { compact },
      memoryHook: memory.hook,
    });
    await h.manager.runTurn(h.turnInput(big('第一轮')));
    expect(h.entity().contextStartedAt).toBe(h.clock.now());
    await h.clock.advanceBy(1000);
    await h.manager.runTurn(h.turnInput(big('第二轮')));
    expect(compact).toHaveBeenCalledTimes(1);
    // The cut keeps the second turn, which has no snapshot while it runs, so the walk stops at
    // the first turn: its batch m1 has left; her reply m2 is reported by a later exit.
    expect(memory.calls).toEqual([
      {
        reason: 'compaction',
        scope: expect.objectContaining({ entityId: h.world.entityId }),
        leftToSeq: 1,
      },
    ]);
    expect(h.entity().contextStartedAt).toBe(h.clock.now());

    await h.manager.runTurn(h.turnInput('第三轮'));
    expect(h.requests('prvA')).toHaveLength(3);
    const third = allText(h.requests('prvA')[2]);
    expect(third).toContain('SUMMARY-XYZ');
    expect(third).not.toContain('第一轮');
  });

  it('summarizes with the group chat prompt and reports the rows below a finished turn at the cut', async () => {
    const memory = recordingMemoryHook();
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [
            sendCall('一'),
            sendCall('二'),
            { ...sendCall('三'), inputTokens: 7500 },
            { text: 'GROUP-SUMMARY' },
            sendCall('四'),
          ],
          ...smallWindow,
        },
      ],
      main: ['prvA'],
      memoryHook: memory.hook,
    });
    const first = h.turnInput(big('第一轮'));
    const memories = '<memories>\n- 「小明住在名古屋」（2026-11-19）\n</memories>';
    await h.manager.runTurn({ ...first, userMessage: `${first.userMessage}\n${memories}` });
    expect(allText(h.requests('prvA')[0])).toContain(memories);
    await h.manager.runTurn(h.turnInput(big('第二轮')));
    await h.manager.runTurn(h.turnInput('第三轮'));

    const summary = h.requests('prvA')[3];
    expect(summary?.systemPrompt).toBe(
      [
        '你负责把一段群聊记录压缩成摘要，聊天机器人之后继续聊天时会读它。',
        '写清：在聊的人和他们之间的关系、还没聊完的话题、机器人答应过的事和别人对它的要求、群里正在用的梗和约定、查过的事实。',
        '不写对机器人能力的判断和技术细节。',
        '机器人说出口的话只有 send_message 调用里的 text。',
        '不引用机器人的原话，也不写它的说话方式和口头禅。',
        '只输出摘要，不要继续聊天。',
      ].join('\n'),
    );
    expect(allText(summary)).toContain('第一轮');
    expect(allText(summary)).not.toContain('第二轮');
    // The memories of the first turn are still in the book.
    expect(allText(summary)).not.toContain('memories');
    expect(allText(summary)).not.toContain('小明住在名古屋');
    // m1 in, m2 out, then the second turn's batch m3 starts at the cut and stays in view.
    expect(memory.calls.map((c) => [c.reason, c.leftToSeq])).toEqual([['compaction', 2]]);

    await h.manager.runTurn(h.turnInput('第四轮'));
    const fourth = allText(h.requests('prvA')[4]);
    expect(fourth).toContain('GROUP-SUMMARY');
    expect(fourth).toContain('第二轮');
  });

  it('keeps as many tokens as the model counts, not as pi estimates', async () => {
    const requests: CompactionRequest[] = [];
    const h = setup({
      providers: [
        {
          id: 'prvA',
          // Each turn adds about 1000 tokens by pi's estimate, and 3000 by the model's count.
          script: ['一', '二', '三', '四', '五', '六'].map((n, i) => ({
            ...sendCall(n),
            inputTokens: 3000 * (i + 1),
          })),
          contextWindow: 18_000,
          compactionPolicyJson: JSON.stringify({ reserveTokens: 1024, keepRecentTokens: 5000 }),
        },
      ],
      main: ['prvA'],
      compactionHandler: {
        compact: async (req) => {
          requests.push(req);
          return { summary: '摘要' };
        },
      },
    });
    for (const n of ['一', '二', '三', '四', '五', '六']) {
      await h.manager.runTurn(h.turnInput(big(`第${n}轮`)));
    }
    expect(requests).toHaveLength(1);
    const left = agentText(requests[0]?.messagesToSummarize ?? []);
    expect(left).toContain('第四轮');
    expect(left).not.toContain('第五轮');
  });

  it('reports nothing when the cut splits the only turn, which has no snapshot yet', async () => {
    const memory = recordingMemoryHook();
    const requests: CompactionRequest[] = [];
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [
            { text: big('前半段'), ...sendCall('一', { continue: true }) },
            { text: big('后半段'), ...sendCall('二'), inputTokens: 7500 },
          ],
          ...smallWindow,
        },
      ],
      main: ['prvA'],
      compactionHandler: {
        compact: async (req) => {
          requests.push(req);
          await h.clock.advanceBy(1000);
          return { summary: 'SPLIT-SUMMARY' };
        },
      },
      memoryHook: memory.hook,
    });
    const result = await h.manager.runTurn({
      ...h.turnInput('一句话'),
      recalledMemoryIds: ['mem_1'],
    });
    expect(requests).toHaveLength(1);
    const prefix = requests[0]?.turnPrefixMessages ?? [];
    expect(agentText(prefix)).toContain('前半段');
    expect(agentText(prefix)).not.toContain('后半段');
    // The batch went into the summary, and what was recalled for it is no longer in her context.
    expect(JSON.parse(h.snapshot(result.snapshotId).recalledMemoryIdsJson)).toEqual([]);
    expect(memory.calls).toEqual([]);
    expect(h.entity().contextStartedAt).toBe(h.clock.now());
  });

  it('cancels compaction when the handler throws, reporting nothing', async () => {
    const memory = recordingMemoryHook();
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [sendCall('一'), { ...sendCall('二'), inputTokens: 7500 }, sendCall('三')],
          ...smallWindow,
        },
      ],
      main: ['prvA'],
      compactionHandler: {
        compact: async () => {
          throw new Error('summary model down');
        },
      },
      memoryHook: memory.hook,
    });
    await h.manager.runTurn(h.turnInput(big('第一轮')));
    const started = h.entity().contextStartedAt;
    await h.clock.advanceBy(1000);
    const second = await h.manager.runTurn(h.turnInput(big('第二轮')));
    expect(second.outcome).toBe('completed');
    expect(h.alertCodes()).toContain('COMPACTION_FAILED');
    expect(memory.calls).toEqual([]);
    expect(h.entity().contextStartedAt).toBe(started);

    await h.manager.runTurn(h.turnInput('第三轮'));
    // pi's own summary would have been one more request to the model.
    expect(h.requests('prvA')).toHaveLength(3);
    expect(allText(h.requests('prvA')[2])).toContain('第一轮');
  });

  it('cancels an aborted compaction without blaming the summary steps', async () => {
    const memory = recordingMemoryHook();
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [sendCall('一'), { ...sendCall('二'), inputTokens: 7500 }],
          ...smallWindow,
        },
        { id: 'prvC', script: [hang] },
        { id: 'prvD', script: [{ text: 'D-SUMMARY' }] },
      ],
      main: ['prvA'],
      compaction: ['prvC', 'prvD'],
      memoryHook: memory.hook,
    });
    setGateway(h, { turnTimeoutSec: 60 });
    await h.manager.runTurn(h.turnInput(big('第一轮')));
    const started = h.entity().contextStartedAt;
    const running = h.manager.runTurn(h.turnInput(`第二轮${'很长的聊天内容。'.repeat(800)}`));
    await h.fake('prvC').waitForRequests(1);
    await h.clock.advanceBy(60_000);
    const result = await running;
    expect(result.outcome).toBe('timeout');
    expect(h.requests('prvD')).toHaveLength(0);
    expect(h.keyPool.isInCooldown('prvC')).toBe(false);
    expect(h.alertCodes()).not.toContain('COMPACTION_FAILED');
    expect(h.alertCodes()).not.toContain('ALL_FALLBACK_STEPS_FAILED');
    expect(memory.calls).toEqual([]);
    expect(h.entity().contextStartedAt).toBe(started);
  });

  it('falls back across compaction_summary steps', async () => {
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [sendCall('一'), { ...sendCall('二'), inputTokens: 7500 }, sendCall('三')],
          ...smallWindow,
        },
        { id: 'prvC', script: [{ status: 401 }] },
        { id: 'prvD', script: [{ text: 'D-SUMMARY' }] },
      ],
      main: ['prvA'],
      compaction: ['prvC', 'prvD'],
      // Memory would take answers of the main script.
      capabilities: { memoryEnabled: false },
    });
    await h.manager.runTurn(h.turnInput(big('第一轮')));
    await h.manager.runTurn(h.turnInput(big('第二轮')));
    expect(h.requests('prvC')).toHaveLength(1);
    expect(h.requests('prvD')).toHaveLength(1);
    expect(h.requests('prvD')[0]?.systemPrompt).toContain('压缩成摘要');
    expect(allText(h.requests('prvD')[0])).toContain('第一轮');
    expect(h.keyPool.isInCooldown('prvC')).toBe(true);

    await h.manager.runTurn(h.turnInput('第三轮'));
    expect(allText(h.requests('prvA')[2])).toContain('D-SUMMARY');
  });

  it.each([
    // A reasoning model that spent its whole output budget on thinking, or most of it.
    ['answers no text', { outputTokens: 4096 }],
    ['stops at the output limit', { text: '写到一半的', cutOff: true }],
  ])('moves to the next compaction_summary step when a step %s', async (_, answer) => {
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [sendCall('一'), { ...sendCall('二'), inputTokens: 7500 }, sendCall('三')],
          ...smallWindow,
        },
        { id: 'prvC', script: [answer] },
        { id: 'prvD', script: [{ text: 'D-SUMMARY' }] },
      ],
      main: ['prvA'],
      compaction: ['prvC', 'prvD'],
      // Memory would take answers of the main script.
      capabilities: { memoryEnabled: false },
    });
    await h.manager.runTurn(h.turnInput(big('第一轮')));
    await h.clock.advanceBy(1000);
    await h.manager.runTurn(h.turnInput(big('第二轮')));
    expect(h.requests('prvC')).toHaveLength(1);
    expect(h.requests('prvD')).toHaveLength(1);
    expect(h.alertCodes()).not.toContain('COMPACTION_FAILED');
    expect(h.keyPool.isInCooldown('prvC')).toBe(false);
    expect(h.entity().contextStartedAt).toBe(h.clock.now());

    await h.manager.runTurn(h.turnInput('第三轮'));
    expect(allText(h.requests('prvA')[2])).toContain('D-SUMMARY');
  });

  it('raises MEMORY_POSITION_FAILED when the hook fails, and the compaction still completes', async () => {
    const memory = recordingMemoryHook({ extract: true });
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [sendCall('一'), { ...sendCall('二'), inputTokens: 7500 }, sendCall('三')],
          ...smallWindow,
        },
      ],
      main: ['prvA'],
      // A recall step, so the only alert is the one under test.
      recall: ['prvA'],
      compactionHandler: { compact: async () => ({ summary: 'STILL-SUMMARY' }) },
      memoryHook: memory.hook,
    });
    await h.manager.runTurn(h.turnInput(big('第一轮')));
    await h.clock.advanceBy(1000);
    await h.manager.runTurn(h.turnInput(big('第二轮')));
    expect(memory.calls).toHaveLength(1);
    expect(h.alertCodes()).toEqual(['MEMORY_POSITION_FAILED']);
    expect(h.entity().contextStartedAt).toBe(h.clock.now());

    await h.manager.runTurn(h.turnInput('第三轮'));
    expect(allText(h.requests('prvA')[2])).toContain('STILL-SUMMARY');
  });

  it('keeps the batch of a turn pi compacted before its prompt when a later cut is at that prompt', async () => {
    const memory = recordingMemoryHook();
    let compactions = 0;
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [
            sendCall('一'),
            { ...sendCall('二'), inputTokens: 7500 },
            sendCall('三'),
            { ...sendCall('四'), inputTokens: 7500 },
          ],
          ...smallWindow,
        },
      ],
      main: ['prvA'],
      compactionHandler: {
        compact: async () => {
          compactions += 1;
          // The summary after the second turn fails, so pi compacts before the third prompt.
          if (compactions === 1) throw new Error('summary model down');
          return { summary: `SUMMARY-${compactions}` };
        },
      },
      memoryHook: memory.hook,
    });
    // m1 in, m2 out, m3 in, m4 out.
    await h.manager.runTurn(h.turnInput(big('第一轮')));
    await h.manager.runTurn(h.turnInput(big('第二轮')));
    expect(memory.calls).toEqual([]);
    // m5 in, m6 out: the turn's first entry is the compaction, its batch the prompt after it.
    const third = await h.manager.runTurn(h.turnInput(big('第三轮')));
    const entries = JSON.parse(h.snapshot(third.snapshotId).turnEntriesJson) as Array<{
      id: string;
      type: string;
      message?: { role: string };
    }>;
    expect(entries[0]?.type).toBe('compaction');
    const prompt = entries.find((e) => e.message?.role === 'user');
    expect(memory.calls.map((c) => [c.reason, c.leftToSeq])).toEqual([['compaction', 2]]);

    // m7 in, m8 out; pi cuts at the third turn's prompt, so its batch m5 stays in view.
    const fourth = await h.manager.runTurn(h.turnInput('第四轮'));
    expect(compactions).toBe(3);
    expect(cutIn(h.snapshot(fourth.snapshotId).turnEntriesJson)).toBe(prompt?.id);
    expect(memory.calls.map((c) => [c.reason, c.leftToSeq])).toEqual([
      ['compaction', 2],
      ['compaction', 4],
    ]);
  });

  it('keeps the batch of a turn retried after a timeout when pi cuts at its edited-out first prompt', async () => {
    const memory = recordingMemoryHook();
    const h = setup({
      providers: [
        { id: 'prvA', script: [sendCall('一'), hang], ...smallWindow },
        {
          id: 'prvB',
          script: [sendCall('二'), { ...sendCall('三'), inputTokens: 7500 }],
          ...smallWindow,
        },
      ],
      main: ['prvA', 'prvB'],
      compactionHandler: { compact: async () => ({ summary: 'RETRY-SUMMARY' }) },
      memoryHook: memory.hook,
    });
    // m1 in, m2 out.
    await h.manager.runTurn(h.turnInput(big('第一轮')));
    // m3 in, m4 out: the first prompt times out and the batch goes again in a new prompt.
    const running = h.manager.runTurn(h.turnInput(big('第二轮')));
    await h.fake('prvA').waitForRequests(2);
    await h.clock.advanceBy(MAIN_REQUEST_TIMEOUT_MS);
    const second = await running;
    expect(h.snapshot(second.snapshotId)).toMatchObject({
      outcome: 'completed',
      providerId: 'prvB',
    });
    const entries = JSON.parse(h.snapshot(second.snapshotId).turnEntriesJson) as Array<{
      id: string;
      message?: { role: string };
    }>;
    const prompts = entries.filter((e) => e.message?.role === 'user');
    expect(prompts).toHaveLength(2);
    expect(h.snapshot(second.snapshotId).fromEntryId).toBe(prompts[0]?.id);

    // m5 in, m6 out. pi moves a cut at the retried prompt back over the entries the retry edited
    // out, to the first prompt; the retried batch m3 is still in view.
    const third = await h.manager.runTurn(h.turnInput('第三轮'));
    expect(cutIn(h.snapshot(third.snapshotId).turnEntriesJson)).toBe(prompts[0]?.id);
    expect(memory.calls.map((c) => [c.reason, c.leftToSeq])).toEqual([['compaction', 2]]);
  });
});

describe('idle compaction', () => {
  const big = (label: string) => `${label}${'很长的聊天内容。'.repeat(500)}`;
  // pi compacts on its own above 8000 − 1024 tokens; the default idle ratio 0.5 starts at 3488.
  const smallWindow = {
    contextWindow: 8000,
    compactionPolicyJson: JSON.stringify({ reserveTokens: 1024, keepRecentTokens: 1024 }),
  };

  /** Two long turns, then a short one that leaves the session above the idle ratio. */
  async function aboveRatio(
    options: Omit<WorldOptions & ManagerOptions, 'providers' | 'main'> & {
      extraProviders?: ProviderSpec[];
      after?: ScriptEntry[];
    } = {},
  ) {
    const { extraProviders = [], after = [], ...rest } = options;
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [
            sendCall('一'),
            sendCall('二'),
            { ...sendCall('三'), inputTokens: 4000 },
            ...after,
          ],
          ...smallWindow,
        },
        ...extraProviders,
      ],
      main: ['prvA'],
      ...rest,
    });
    await h.manager.runTurn(h.turnInput(big('第一轮')));
    await h.clock.advanceBy(1000);
    await h.manager.runTurn(h.turnInput(big('第二轮')));
    await h.clock.advanceBy(1000);
    const last = await h.manager.runTurn(h.turnInput('第三轮'));
    expect(last.idleCompactAfterMs).toBe(300_000);
    return h;
  }

  it('reports the cache TTL once the context reaches the ratio of window minus reserve', async () => {
    const afterOneTurn = async (inputTokens: number, model: Partial<ProviderSpec> = {}) => {
      const h = setup({
        providers: [
          { id: 'prvA', script: [{ ...sendCall('一'), inputTokens }], ...smallWindow, ...model },
        ],
        main: ['prvA'],
      });
      return (await h.manager.runTurn(h.turnInput('一'))).idleCompactAfterMs;
    };
    expect(await afterOneTurn(3300)).toBeNull();
    expect(await afterOneTurn(3600)).toBe(300_000);
    expect(await afterOneTurn(3600, { cacheTtlSec: 60 })).toBe(60_000);
    // No cache to wait for: compacted right after the turn.
    expect(await afterOneTurn(3600, { cacheTtlSec: 0 })).toBe(0);
    expect(await afterOneTurn(3600, { idleCompactRatio: 0 })).toBeNull();
    expect(await afterOneTurn(3600, { contextWindow: 16_000 })).toBeNull();
    expect(await afterOneTurn(2100)).toBeNull();
    expect(await afterOneTurn(2100, { idleCompactRatio: 0.3 })).toBe(300_000);
    expect(
      await afterOneTurn(2100, {
        compactionPolicyJson: JSON.stringify({ reserveTokens: 4000, keepRecentTokens: 1024 }),
      }),
    ).toBe(300_000);
  });

  it('reports nothing while the token count is unknown after a compaction in the turn', async () => {
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [sendCall('一'), { ...sendCall('二'), inputTokens: 7500 }],
          ...smallWindow,
        },
      ],
      main: ['prvA'],
      compactionHandler: { compact: async () => ({ summary: 'IN-TURN-SUMMARY' }) },
    });
    await h.manager.runTurn(h.turnInput(big('第一轮')));
    await h.clock.advanceBy(1000);
    const compacted = await h.manager.runTurn(h.turnInput(big('第二轮')));
    expect(h.entity().contextStartedAt).toBe(h.clock.now());
    expect(compacted.idleCompactAfterMs).toBeNull();
    expect(await h.manager.compactIdle(h.world.entityId)).toBe('skipped');
  });

  it('compacts with the chat summary, reports the position, and the next turn starts from it', async () => {
    const memory = recordingMemoryHook();
    const h = await aboveRatio({
      memoryHook: memory.hook,
      after: [{ text: 'IDLE-SUMMARY' }, sendCall('四')],
    });
    const lastEnd = h.clock.now();
    await h.clock.advanceBy(300_000);
    expect(await h.manager.compactIdle(h.world.entityId)).toBe('compacted');
    const summary = h.requests('prvA')[3];
    expect(summary?.systemPrompt).toContain('压缩成摘要');
    expect(allText(summary)).toContain('第一轮');
    expect(memory.calls.map((c) => [c.reason, c.leftToSeq])).toEqual([['compaction', 2]]);
    // The second turn stays in view, a second before the last one, so what it recalled does too.
    expect(h.entity().contextStartedAt).toBe(lastEnd - 1000);
    expect(h.manager.isRunning(h.world.entityId)).toBe(false);
    // Nobody has answered since, so the size is unknown.
    expect(await h.manager.compactIdle(h.world.entityId)).toBe('skipped');

    const next = await h.manager.runTurn(h.turnInput('第四轮'));
    expect(next.outcome).toBe('completed');
    expect(h.requests('prvA')).toHaveLength(5);
    const fourth = h.requests('prvA')[4];
    expect(messageText(fourth?.messages[0])).toContain('IDLE-SUMMARY');
    expect(allText(fourth)).not.toContain('第一轮');
  });

  it('reads skipped when pi has nothing to compact, below the ratio, or without a runtime', async () => {
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [{ ...sendCall('一'), inputTokens: 4000 }, sendCall('二')],
          ...smallWindow,
        },
      ],
      main: ['prvA'],
    });
    expect(await h.manager.compactIdle(h.world.entityId)).toBe('skipped');
    const short = await h.manager.runTurn(h.turnInput('一'));
    const started = h.entity().contextStartedAt;
    await h.clock.advanceBy(1000);
    expect(short.idleCompactAfterMs).toBe(300_000);
    // The whole session fits in the kept tail.
    expect(await h.manager.compactIdle(h.world.entityId)).toBe('skipped');
    await h.manager.runTurn(h.turnInput('二'));
    expect(await h.manager.compactIdle(h.world.entityId)).toBe('skipped');
    expect(h.requests('prvA')).toHaveLength(2);
    expect(h.alertCodes()).not.toContain('COMPACTION_FAILED');
    expect(h.entity().contextStartedAt).toBe(started);
  });

  it('refuses to run during a turn', async () => {
    const h = setup({ providers: [{ id: 'prvA', script: [hang] }], main: ['prvA'] });
    const turn = h.manager.runTurn(h.turnInput('一'));
    await h.fake('prvA').waitForRequests(1);
    await expect(h.manager.compactIdle(h.world.entityId)).rejects.toThrow('running turn');
    await h.manager.abortTurn(h.world.entityId);
    expect((await turn).outcome).toBe('aborted');
  });

  it('ends aborted without a position or an alert, and the next turn starts normally', async () => {
    const memory = recordingMemoryHook();
    const h = await aboveRatio({
      memoryHook: memory.hook,
      extraProviders: [{ id: 'prvC', script: [hang] }],
      compaction: ['prvC'],
      after: [sendCall('四')],
    });
    const started = h.entity().contextStartedAt;
    const compaction = h.manager.compactIdle(h.world.entityId);
    expect(h.manager.isRunning(h.world.entityId)).toBe(true);
    await h.fake('prvC').waitForRequests(1);
    await h.manager.abortTurn(h.world.entityId);
    expect(await compaction).toBe('aborted');
    expect(h.manager.isRunning(h.world.entityId)).toBe(false);
    expect(memory.calls).toEqual([]);
    expect(h.alertCodes()).not.toContain('COMPACTION_FAILED');
    expect(h.keyPool.isInCooldown('prvC')).toBe(false);
    expect(h.entity().contextStartedAt).toBe(started);

    const next = await h.manager.runTurn(h.turnInput('第四轮'));
    expect(next.outcome).toBe('completed');
    expect(allText(h.requests('prvA')[3])).toContain('第一轮');
  });

  it('stops before the summary request when the abort lands while pi starts the compaction', async () => {
    const h = await aboveRatio({
      extraProviders: [{ id: 'prvC', script: [{ text: 'NEVER-SENT' }] }],
      compaction: ['prvC'],
    });
    const started = h.entity().contextStartedAt;
    const compaction = h.manager.compactIdle(h.world.entityId);
    await h.manager.abortTurn(h.world.entityId);
    expect(await compaction).toBe('aborted');
    expect(h.requests('prvC')).toHaveLength(0);
    expect(h.alertCodes()).not.toContain('COMPACTION_FAILED');
    expect(h.entity().contextStartedAt).toBe(started);
  });

  it.each([
    ['disposeAll', (h: ReturnType<typeof setup>) => h.manager.disposeAll()],
    [
      'resetEntitySession',
      (h: ReturnType<typeof setup>) => h.manager.resetEntitySession(h.world.entityId),
    ],
  ])('%s aborts and awaits a running idle compaction', async (_name, end) => {
    const memory = recordingMemoryHook();
    const h = await aboveRatio({
      memoryHook: memory.hook,
      extraProviders: [{ id: 'prvC', script: [hang] }],
      compaction: ['prvC'],
    });
    const compaction = h.manager.compactIdle(h.world.entityId);
    await h.fake('prvC').waitForRequests(1);
    await end(h);
    expect(h.manager.isRunning(h.world.entityId)).toBe(false);
    expect(await compaction).toBe('aborted');
    expect(memory.calls.filter((c) => c.reason === 'compaction')).toEqual([]);
  });

  it('reads failed when the summary fails, which raises COMPACTION_FAILED', async () => {
    const memory = recordingMemoryHook();
    const h = await aboveRatio({
      memoryHook: memory.hook,
      compactionHandler: {
        compact: async () => {
          throw new Error('summary model down');
        },
      },
    });
    const started = h.entity().contextStartedAt;
    expect(await h.manager.compactIdle(h.world.entityId)).toBe('failed');
    expect(h.alertCodes()).toContain('COMPACTION_FAILED');
    expect(memory.calls).toEqual([]);
    expect(h.entity().contextStartedAt).toBe(started);
    expect(h.manager.isRunning(h.world.entityId)).toBe(false);
  });
});
