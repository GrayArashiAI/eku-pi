import type { TranscriptStep } from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import {
  argumentsOf,
  callSummary,
  noteCount,
  noteText,
  partsOf,
  resultSummary,
  systemParts,
  toolLabel,
  type WorkStep,
  workSummary,
} from './step-view.js';

describe('toolLabel', () => {
  it('names known tools and shows others as they are', () => {
    expect(toolLabel('web_search')).toBe('联网搜索');
    expect(toolLabel('new_tool')).toBe('new_tool');
  });
});

describe('partsOf', () => {
  const step = (id: string, kind: string, dropped = false) =>
    ({ id, at: 0, dropped, kind, text: id }) as unknown as TranscriptStep;
  const shape = (steps: TranscriptStep[], inside?: boolean) =>
    partsOf(steps, inside).map((p) => [p.kind, p.steps.map((s) => s.id).join(' ')]);

  it('keeps the order and puts thinking and calls together between what the chat got', () => {
    const steps = [
      step('prompt', 'system'),
      step('batch', 'input'),
      step('note', 'note'),
      step('think', 'thinking'),
      step('search', 'tool'),
      step('fetch', 'tool'),
      step('steer1', 'input'),
      step('steer2', 'input'),
      step('note2', 'note'),
      step('think2', 'thinking'),
      step('words', 'text'),
      step('send', 'tool'),
      step('bubble1', 'chat'),
      step('bubble2', 'chat'),
      step('unsend', 'tool'),
    ];
    expect(shape(steps)).toEqual([
      ['setup', 'prompt'],
      ['input', 'batch note'],
      ['work', 'think search fetch'],
      ['input', 'steer1'],
      ['input', 'steer2 note2'],
      ['work', 'think2'],
      ['output', 'words'],
      ['work', 'send'],
      ['chat', 'bubble1 bubble2'],
      ['work', 'unsend'],
    ]);
  });

  it('keeps the calls of one request together above what they sent', () => {
    const steps = [
      step('a.0', 'thinking'),
      step('a.1', 'tool'),
      step('a.1.msg_1', 'chat'),
      step('a.2', 'tool'),
      step('a.2.msg_2', 'chat'),
      step('b.0', 'thinking'),
    ];
    expect(shape(steps)).toEqual([
      ['work', 'a.0 a.1 a.2'],
      ['chat', 'a.1.msg_1 a.2.msg_2'],
      ['work', 'b.0'],
    ]);
  });

  it('puts a failed attempt into one part, which holds parts of its own', () => {
    const attempt = [step('u1', 'input', true), step('a1', 'failure', true)];
    expect(shape([...attempt, step('u2', 'input')])).toEqual([
      ['dropped', 'u1 a1'],
      ['input', 'u2'],
    ]);
    expect(shape(attempt, true)).toEqual([
      ['input', 'u1'],
      ['output', 'a1'],
    ]);
  });

  it('shows a request that only failed as itself', () => {
    const steps = [step('u1', 'input'), step('a1', 'failure', true), step('b.0', 'thinking')];
    expect(shape(steps)).toEqual([
      ['input', 'u1'],
      ['output', 'a1'],
      ['work', 'b.0'],
    ]);
  });
});

describe('workSummary', () => {
  const think = (durationMs: number | null) =>
    ({ id: 't', at: 0, dropped: false, kind: 'thinking', text: '想', durationMs }) as WorkStep;
  const call = (name: string, result: object | null = {}) =>
    ({
      id: name,
      at: 0,
      dropped: false,
      kind: 'tool',
      name,
      args: {},
      result: result && {
        text: '',
        images: 0,
        isError: false,
        bounced: false,
        messages: 0,
        durationMs: null,
        ...result,
      },
    }) as WorkStep;

  it('counts thinking and calls in the order they first came', () => {
    const steps = [
      think(1200),
      call('web_search'),
      call('bilibili_search'),
      call('fetch_url'),
      think(2300),
      call('send_message', { messages: 2 }),
      call('new_tool'),
    ];
    expect(workSummary(steps)).toEqual({
      done: '思考 2 次共 3.5 秒，搜索 2 次，打开 1 个网页，发送 2 条消息，new_tool 1 次',
      failed: '',
      held: '',
    });
  });

  it('is short for one thought, and says only that a turn was skipped', () => {
    expect(workSummary([think(900), call('stay_silent')]).done).toBe('思考 0.9 秒，跳过');
    expect(workSummary([think(null)]).done).toBe('思考 1 次');
  });

  it('counts a message only when it reached the chat', () => {
    const steps = [
      call('send_message', { bounced: true }),
      call('send_message', { isError: true }),
      call('unsend_message', {}),
      call('web_search', { isError: true }),
      call('send_message', null),
    ];
    expect(workSummary(steps)).toEqual({
      done: '搜索 1 次',
      failed: '3 次失败',
      held: '1 条未发送',
    });
  });
});

describe('systemParts', () => {
  const tool = (name: string, parameters: unknown = {}) => ({
    name,
    description: `${name} 的说明`,
    parameters,
  });
  const system = (fields: object) => ({
    id: 's',
    at: 0,
    dropped: false,
    kind: 'system' as const,
    sections: [],
    toolsAdded: [],
    toolsRemoved: [],
    ...fields,
  });

  it('puts small sections together and the tools into one text', () => {
    const parts = systemParts(
      system({
        sections: [
          { name: 'preamble', text: '你是小助手。' },
          { name: 'model', text: '<model />' },
          { name: 'cwd', text: '<cwd />' },
          { name: 'other', text: '别的' },
        ],
        toolsAdded: [
          tool('group_info', {
            properties: {
              what: { anyOf: [{ const: 'info' }, { const: 'avatar' }], description: '看什么' },
              limit: { type: 'integer' },
            },
            required: ['what'],
          }),
          tool('stay_silent'),
        ],
      }),
    );
    expect(parts.map((p) => [p.title, p.size, p.text])).toEqual([
      ['设定与规则', '6 字', '你是小助手。'],
      ['环境', '18 字', '<model />\n\n<cwd />'],
      ['other', '2 字', '别的'],
      [
        '工具',
        '2 个',
        [
          '### group_info\ngroup_info 的说明\n- what（info | avatar，必填）：看什么\n- limit（integer）',
          '### stay_silent\nstay_silent 的说明',
        ].join('\n\n'),
      ],
    ]);
  });

  it('says what a later change did', () => {
    const parts = systemParts(
      system({
        sections: [{ name: 'skills', text: null }],
        toolsAdded: [tool('send_message'), tool('x_post')],
        toolsRemoved: ['send_message', 'bash'],
      }),
    );
    expect(parts.map((p) => [p.title, p.size])).toEqual([
      ['Skill', '去掉了'],
      ['工具', '加上 1 个、更新 1 个、去掉 1 个'],
    ]);
    expect(parts[1]?.text).toMatch(/^去掉的工具：bash\n\n### send_message/);
    expect(systemParts(system({}))).toEqual([]);
  });
});

describe('callSummary', () => {
  it('takes the most telling argument', () => {
    expect(callSummary({ media_id: '#0a1b2c3d', question: '图上\n写了什么' })).toBe(
      '图上 写了什么',
    );
  });

  it('joins the arguments of an unknown shape', () => {
    expect(callSummary({ what: 'avatar', uid: 'u3' })).toBe('avatar · u3');
    expect(callSummary({})).toBe('');
    expect(callSummary(null)).toBe('');
  });
});

describe('argumentsOf', () => {
  it('writes values that are no text as JSON', () => {
    expect(argumentsOf({ continue: true, ids: [1] })).toEqual([
      { name: 'continue', value: 'true' },
      { name: 'ids', value: '[\n  1\n]' },
    ]);
    expect(argumentsOf('loose')).toEqual([{ name: '参数', value: 'loose' }]);
  });
});

describe('texts', () => {
  it('shows the first line of a result', () => {
    const result = { images: 0, isError: true, bounced: false, messages: 0, durationMs: 1 };
    expect(resultSummary({ ...result, text: '\n没有找到。\n再试试' })).toBe('没有找到。');
  });

  it('takes a note out of its element', () => {
    expect(noteText('<turn_note>【被叫】一\n【提醒】二</turn_note>')).toBe(
      '【被叫】一\n【提醒】二',
    );
  });

  it('counts the instructions of a note, not its lines', () => {
    expect(noteCount('【被叫】一\n【想起】\n- 「二」\n- 「三」\n【记忆】小红')).toBe(3);
  });
});
