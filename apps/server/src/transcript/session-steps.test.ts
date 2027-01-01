import { CURRENT_SESSION_VERSION, type SessionEntry } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import {
  branchEntries,
  outputSpeedOf,
  type RunSettings,
  settingsAfter,
  stepsOf,
  withNotes,
} from './session-steps.js';

const AT = '2026-12-22T01:00:00.000Z';

function entry(id: string, fields: Record<string, unknown>): SessionEntry {
  return { id, parentId: null, timestamp: AT, ...fields } as unknown as SessionEntry;
}

/**
 * Session files stay on disk for as long as the instance runs, and this module reads them without
 * the SDK's own migration. When an update of the SDK changes this number, check that sessions of
 * the previous version can still be read before changing it here.
 */
it('reads the session format the SDK writes', () => {
  expect(CURRENT_SESSION_VERSION).toBe(3);
});

function message(id: string, fields: Record<string, unknown>): SessionEntry {
  return entry(id, { type: 'message', message: fields });
}

const user = (id: string, text: string) => message(id, { role: 'user', content: text });
const assistant = (id: string, content: unknown[], more: Record<string, unknown> = {}) =>
  message(id, { role: 'assistant', content, stopReason: 'toolUse', ...more });
const call = (id: string, name: string, args: unknown = {}) => ({
  type: 'toolCall',
  id,
  name,
  arguments: args,
});
const result = (id: string, callId: string, text: string, more: Record<string, unknown> = {}) =>
  message(id, {
    role: 'toolResult',
    toolCallId: callId,
    toolName: 'any',
    content: [{ type: 'text', text }],
    isError: false,
    ...more,
  });

describe('branchEntries', () => {
  const line = (id: string, parentId: string | null) =>
    JSON.stringify({ type: 'model_change', id, parentId, timestamp: AT, modelId: id });

  it('follows the parents of the last entry', () => {
    const header = JSON.stringify({ type: 'session', id: 's', timestamp: AT, cwd: '/' });
    const file = [header, line('a', null), line('left', 'a'), line('b', 'a'), line('c', 'b')];
    expect(branchEntries(file.join('\n')).map((e) => e.id)).toEqual(['a', 'b', 'c']);
  });

  it('ends on entries that point at each other', () => {
    expect(branchEntries([line('a', 'b'), line('b', 'a')].join('\n'))).toHaveLength(2);
  });
});

describe('outputSpeedOf', () => {
  const wrote = (id: string, output: number, durationMs: number, stopReason = 'toolUse') =>
    assistant(id, [], { usage: { output }, durationMs, stopReason });

  it('goes by the time of the requests, not of the tools between them', () => {
    const slowTool = result('r', 'c', '好', { durationMs: 60_000 });
    expect(outputSpeedOf([wrote('a', 100, 1000), slowTool, wrote('b', 50, 2000)])).toBe(50);
  });

  it('leaves out failed requests, and is unknown without a time', () => {
    const failed = wrote('f', 5, 30_000, 'error');
    expect(outputSpeedOf([failed, wrote('a', 100, 1000)])).toBe(100);
    expect(outputSpeedOf([failed, assistant('old', []), user('u', '一')])).toBeNull();
  });
});

describe('stepsOf', () => {
  it('marks a call that was made out of her text', () => {
    const steps = stepsOf([
      assistant('a', [call('written_1', 'send_message'), call('call_1', 'send_message')]),
    ]);
    expect(steps.map((s) => s.kind === 'tool' && s.fromText)).toEqual([true, undefined]);
  });

  it('keeps the order of the model and puts each result with its call', () => {
    const steps = stepsOf([
      user('u', '<chat />'),
      assistant(
        'a',
        [
          { type: 'thinking', thinking: '先查一下' },
          { type: 'text', text: '  ' },
          call('c1', 'web_search', { query: '天气' }),
          call('c2', 'send_message', { text: '好', reply_to: 'm3' }),
        ],
        { durationMs: 900 },
      ),
      result('r2', 'c2', '已发送', { details: { sentMessageIds: ['msg_1'] } }),
      result('r1', 'c1', '晴', { durationMs: 40, isError: true }),
    ]);
    expect(steps.map((s) => [s.id, s.kind])).toEqual([
      ['u', 'input'],
      ['a>.0', 'thinking'],
      ['a>.2', 'tool'],
      ['a>.3', 'tool'],
      ['a>.3.msg_1', 'chat'],
    ]);
    expect(steps[1]).toMatchObject({ text: '先查一下', durationMs: 900 });
    expect(steps[2]).toMatchObject({
      name: 'web_search',
      args: { query: '天气' },
      result: { text: '晴', isError: true, bounced: false, durationMs: 40 },
    });
    expect(steps[3]).toMatchObject({ result: { messages: 1 } });
    expect(steps[4]).toMatchObject({ messageId: 'msg_1', replyTo: 'm3' });
  });

  it('marks a call without a result, a message sent back and a picture in a result', () => {
    const steps = stepsOf([
      assistant('a', [call('c1', 'read_chat'), call('c2', 'send_message')]),
      message('r', {
        role: 'toolResult',
        toolCallId: 'c2',
        content: [
          { type: 'text', text: '未发送' },
          { type: 'image', data: '', mimeType: 'image/png' },
        ],
        details: { sentMessageIds: [], bounced: true },
        isError: false,
      }),
    ]);
    expect(steps[0]).toMatchObject({ result: null });
    expect(steps[1]).toMatchObject({ result: { bounced: true, images: 1, durationMs: null } });
  });

  it('names the steps of an answer alike while it is written and once it is stored', () => {
    const content = [{ type: 'thinking', thinking: '想' }, call('c1', 'read')];
    const after = (id: string): SessionEntry => ({ ...assistant(id, content), parentId: 'u' });
    const ids = (entry: SessionEntry) => stepsOf([entry]).map((s) => s.id);
    expect(ids(after('writing'))).toEqual(ids(after('a')));
  });

  it('counts what a call took back, which the message itself shows', () => {
    const steps = stepsOf([
      assistant('a', [call('c1', 'unsend_message'), call('c2', 'unsend_message')]),
      result('r1', 'c1', '已撤回 m4。', { details: { ok: true, messageId: 'msg_4' } }),
      result('r2', 'c2', '撤不回来了', { details: { ok: false, reason: 'too_late' } }),
    ]);
    expect(steps).toMatchObject([
      { id: 'a>.0', result: { messages: 1 } },
      { id: 'a>.1', result: { messages: 0 } },
    ]);
  });

  it('shows a model with its thinking level, and only when it changes', () => {
    const settings = settingsAfter([
      entry('m0', { type: 'model_change', modelId: 'm0' }),
      entry('m1', { type: 'model_change', modelId: 'm1' }),
      entry('t0', { type: 'thinking_level_change', thinkingLevel: 'low' }),
    ]);
    const steps = stepsOf(
      [
        entry('same', { type: 'model_change', modelId: 'm1' }),
        entry('m2', { type: 'model_change', modelId: 'm2' }),
        entry('t1', { type: 'thinking_level_change', thinkingLevel: 'high' }),
      ],
      settings,
    );
    expect(steps).toMatchObject([
      {
        id: 'm2',
        kind: 'model',
        from: { id: 'm1', thinkingLevel: 'low' },
        to: { id: 'm2', thinkingLevel: 'high' },
      },
    ]);
    // What follows starts from here.
    const model = (modelId: string) => [entry('m3', { type: 'model_change', modelId })];
    expect(stepsOf(model('m2'), settings)).toEqual([]);
    expect(stepsOf(model('m3'), settings)).toMatchObject([
      { from: { id: 'm2', thinkingLevel: 'high' }, to: { id: 'm3', thinkingLevel: 'high' } },
    ]);
    expect(stepsOf(model('m4'), { modelId: 'm3' })).toMatchObject([
      { from: { id: 'm3', thinkingLevel: null }, to: { id: 'm4', thinkingLevel: null } },
    ]);
  });

  it('leaves out switches that no request ran with', () => {
    const level = (id: string, thinkingLevel: string) =>
      entry(id, { type: 'thinking_level_change', thinkingLevel });
    const switches = (settings: RunSettings) =>
      stepsOf(
        [
          level('start', 'low'),
          level('raised', 'high'),
          user('u1', '一'),
          level('back', 'low'),
          user('u2', '二'),
        ],
        settings,
      ).filter((s) => s.kind === 'thinking_level');
    // A session starts at its own level before the turn sets the one it needs.
    expect(switches({ thinkingLevel: 'high' })).toMatchObject([
      { id: 'back', from: 'high', to: 'low' },
    ]);
    expect(switches({ thinkingLevel: 'low' })).toMatchObject([
      { id: 'raised', from: 'low', to: 'high' },
      { id: 'back', from: 'high', to: 'low' },
    ]);
    expect(switches({})).toMatchObject([{ id: 'back', from: 'high', to: 'low' }]);
  });

  it('gives the time of a request to its first thinking only', () => {
    const steps = stepsOf([
      assistant(
        'a',
        [
          { type: 'thinking', thinking: '一' },
          { type: 'thinking', thinking: '二' },
        ],
        { durationMs: 900 },
      ),
    ]);
    expect(steps).toMatchObject([{ durationMs: 900 }, { durationMs: null }]);
  });

  it('marks what a retry took out, and shows the failure', () => {
    const steps = stepsOf([
      user('u1', '一'),
      assistant('a', [], { stopReason: 'error', errorMessage: '超时' }),
      entry('e1', { type: 'context_edit', targetId: 'u1', replacement: null }),
      entry('e2', { type: 'context_edit', targetId: 'a', replacement: null }),
      user('u2', '一'),
    ]);
    expect(steps.map((s) => [s.id, s.kind, s.dropped])).toEqual([
      ['u1', 'input', true],
      ['a', 'failure', true],
      ['u2', 'input', false],
    ]);
    expect(steps[1]).toMatchObject({ reason: 'error', message: '超时', retry: null });
  });

  it('says how a failed request was made again', () => {
    const model = (id: string, modelId: string) =>
      entry(id, { type: 'model_change', provider: 'p', modelId });
    const failed = (id: string, errorMessage: string) =>
      assistant(id, [], { stopReason: 'error', errorMessage });
    const drop = (targetId: string) =>
      entry(`drop-${targetId}`, { type: 'context_edit', targetId, replacement: null });
    const retries = (...rest: Parameters<typeof stepsOf>[0]) =>
      stepsOf([model('m', 'm1'), user('u', '一'), ...rest]).flatMap((s) =>
        s.kind === 'failure' ? [s.retry] : [],
      );
    const done = assistant('done', [{ type: 'text', text: '好' }]);
    const refusal = '400: only `auto` is supported for `tool_choice`';

    expect(retries(failed('a', '503'), drop('a'), done)).toEqual(['again']);
    expect(retries(failed('a', refusal), drop('a'), done)).toEqual(['without_tool_choice']);
    // Known as soon as it is made again, before there is an answer.
    expect(retries(failed('a', '503'), model('m2', 'm2'), drop('a'))).toEqual(['switched']);
    // The last model failed as well, and the turn gave up.
    expect(
      retries(
        failed('a', refusal),
        drop('a'),
        failed('b', refusal),
        model('m2', 'm2'),
        drop('b'),
        failed('c', '503'),
        drop('u'),
        drop('c'),
      ),
    ).toEqual(['without_tool_choice', 'switched', null]);
    expect(retries(failed('a', '503'))).toEqual([null]);
  });

  it('shows the system message, a compaction and entries it does not know', () => {
    const steps = stepsOf([
      entry('m', { type: 'model_change', provider: 'p', modelId: 'm1' }),
      entry('t', { type: 'thinking_level_change', thinkingLevel: 'low' }),
      message('s', {
        role: 'system',
        content: '',
        sections: { preamble: '你是小助手', cwd: null },
        toolsAdded: [{ name: 'read', description: '读', parameters: {} }],
        toolsRemoved: [{ name: 'bash' }],
      }),
      entry('c', { type: 'compaction', summary: '聊了天气', tokensBefore: 9 }),
      entry('u', { type: 'usage' }),
      entry('x', { type: 'custom', customType: 'note' }),
      result('r', 'gone', '没有对应的调用'),
    ]);
    expect(steps.map((s) => s.kind)).toEqual(['system', 'compaction', 'other', 'other']);
    expect(steps[0]).toMatchObject({
      sections: [
        { name: 'preamble', text: '你是小助手' },
        { name: 'cwd', text: null },
      ],
      toolsAdded: [{ name: 'read' }],
      toolsRemoved: ['bash'],
    });
  });
});

describe('withNotes', () => {
  const kinds = (steps: ReturnType<typeof withNotes>) =>
    steps.map((s) => (s.kind === 'note' ? s.text : s.id));

  it('puts the note behind the batch that was sent last', () => {
    const steps = stepsOf([user('u1', '一'), user('u2', '一'), assistant('a', [])]);
    expect(kinds(withNotes(steps, { turnNote: '附注', steers: [] }))).toEqual(['u1', 'u2', '附注']);
    expect(kinds(withNotes(steps, { turnNote: '', steers: [] }))).toEqual(['u1', 'u2']);
  });

  it('puts the note of a steer behind the steer', () => {
    const steps = stepsOf([user('u1', '一'), user('u2', '二'), user('u3', '三')]);
    const steers = [{ turnNote: '二的附注' }, { turnNote: '三的附注' }];
    expect(kinds(withNotes(steps, { turnNote: '三的附注', steers }))).toEqual([
      'u1',
      'u2',
      '二的附注',
      'u3',
      '三的附注',
    ]);
  });

  it('skips what was taken out, and gives a prompt sent again the last note', () => {
    const gone = (id: string) =>
      entry(`e${id}`, { type: 'context_edit', targetId: id, replacement: null });
    const returned = stepsOf([user('u1', '一'), user('u2', '二'), gone('u2')]);
    expect(kinds(withNotes(returned, { turnNote: '附注', steers: [] }))).toEqual([
      'u1',
      '附注',
      'u2',
    ]);
    const again = stepsOf([
      user('u1', '一'),
      user('u2', '二'),
      gone('u1'),
      gone('u2'),
      user('u3', '一二'),
    ]);
    const steers = [{ turnNote: '二的附注' }];
    expect(kinds(withNotes(again, { turnNote: '二的附注', steers }))).toEqual([
      'u1',
      'u2',
      'u3',
      '二的附注',
    ]);
  });
});
