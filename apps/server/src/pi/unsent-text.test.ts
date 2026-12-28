import type { AssistantMessage } from '@earendil-works/pi-ai';
import { describe, expect, it } from 'vitest';
import { unsentNote } from '../gateway/unsent-note.js';
import type { CapturedLLMRequest, FakeLLMResponsePlan } from '../test-harness/fake-llm.js';
import { allText, hang, messageText, sendCall, setup } from '../test-harness/session-world.js';
import type { PreSendCheckInput } from '../tools/send-message.js';
import { STAY_SILENT_TOOL } from '../tools/stay-silent.js';
import { MAIN_REQUEST_TIMEOUT_MS, type TurnState } from './turn-state.js';
import { withTextAsCall } from './unsent-text.js';

/** Names a tool, so it does not go out as a message. */
const UNSENT = '用 send_message 说十点关门';

const silent: FakeLLMResponsePlan = { toolCalls: [{ name: STAY_SILENT_TOOL, arguments: {} }] };

const world = (script: FakeLLMResponsePlan[]) =>
  setup({ providers: [{ id: 'prvA', script }], main: ['prvA'] });

/** What the request shows of her own earlier answers. */
const ownText = (request: CapturedLLMRequest | undefined) =>
  request?.messages.filter((m) => m.role === 'assistant').map(messageText);

describe('text she wrote without a call', () => {
  it('goes out as a call that keeps her thought', async () => {
    const h = world([{ thinking: '问几点关门', text: '十点关门' }, sendCall('不客气')]);
    const result = await h.manager.runTurn(h.turnInput('几点关门'));
    expect(result.outcome).toBe('completed');
    expect(h.adapter.outbound.map((o) => o.request.text)).toEqual(['十点关门']);
    expect(h.snapshot(result.snapshotId).uncalledSendAnomaly).toBe(false);

    await h.manager.runTurn(h.turnInput('谢谢'));
    expect(h.requests('prvA')).toHaveLength(2);
    const [, wrote, sent] = h.requests('prvA')[1]?.messages ?? [];
    expect(wrote?.content).toEqual([
      { type: 'thinking', thinking: '问几点关门' },
      expect.objectContaining({ name: 'send_message', arguments: { text: '十点关门' } }),
    ]);
    expect(sent?.role).toBe('toolResult');
  });

  it('is checked like any other message before it goes out', async () => {
    const checks: PreSendCheckInput[] = [];
    const h = setup({
      providers: [{ id: 'prvA', script: [{ text: '十点关门' }, silent] }],
      main: ['prvA'],
      preSendChecks: checks,
      preSendAnswer: (input) => ({
        action: 'block',
        reason: 'injection',
        checkedToSeq: input.checkedToSeq,
        newMessagesXml: null,
        newMessagesOmitted: 0,
      }),
    });
    await h.manager.runTurn(h.turnInput('几点关门'));
    expect(checks.map((c) => c.draft.text)).toEqual(['十点关门']);
    expect(h.adapter.outbound).toHaveLength(0);
  });

  it('stays text when it answers the owner', async () => {
    const h = world([{ text: '好的' }]);
    await h.manager.runTurn({ ...h.turnInput('记得早睡'), triggerType: 'owner' });
    expect(h.adapter.outbound).toHaveLength(0);
    expect(h.requests('prvA')).toHaveLength(1);
  });
});

describe('withTextAsCall', () => {
  const answer = (text: string, more: Partial<AssistantMessage> = {}) =>
    ({
      role: 'assistant',
      api: 'openai-completions',
      stopReason: 'stop',
      content: [{ type: 'text', text }],
      ...more,
    }) as AssistantMessage;
  const turn = (calledTools: string[] = []) =>
    ({ input: { triggerType: 'chime' }, sendBlocked: false, calledTools }) as unknown as TurnState;
  const tools = new Set(['send_message', 'web_search', 'read']);

  it.each([
    ['<think>有人问我</think>在的'],
    ['<｜DSML｜function_calls>'],
    ['{ "name": "read", "arguments": {} }'],
    ['先用 web_search 查一下'],
  ])('leaves text that may not be meant for the chat: %s', (text) => {
    expect(withTextAsCall(turn(), answer(text), tools)).toBeNull();
  });

  it('leaves text after a call to send_message, and an answer that was cut off', () => {
    expect(withTextAsCall(turn(['send_message']), answer('发好了'), tools)).toBeNull();
    expect(withTextAsCall(turn(), answer('在', { stopReason: 'length' }), tools)).toBeNull();
  });

  it('takes ordinary text, also with a word that names a tool', () => {
    for (const text of ['I read it too', '3 < 5 呀', '在的\n\n怎么了'])
      expect(withTextAsCall(turn(), answer(text), tools)?.content).toEqual([
        expect.objectContaining({ name: 'send_message', arguments: { text } }),
      ]);
  });

  it('gives a call for Gemini the signature it asks for', () => {
    const call = (api: string) =>
      withTextAsCall(turn(), answer('在', { api }), tools)?.content.find(
        (c) => c.type === 'toolCall',
      );
    expect(call('google-generative-ai')).toHaveProperty('thoughtSignature');
    expect(call('openai-completions')).not.toHaveProperty('thoughtSignature');
  });
});

describe('text that may not be meant for the chat', () => {
  it('is asked for again, and stays out of every later request', async () => {
    const h = world([{ text: UNSENT }, sendCall('十点关门哦'), sendCall('不客气')]);
    const result = await h.manager.runTurn(h.turnInput('几点关门'));
    expect(result.outcome).toBe('completed');
    expect(h.adapter.outbound.map((o) => o.request.text)).toEqual(['十点关门哦']);
    expect(h.snapshot(result.snapshotId).uncalledSendAnomaly).toBe(false);
    expect(h.snapshot(result.snapshotId).turnEntriesJson).toContain(UNSENT);

    await h.manager.runTurn(h.turnInput('谢谢'));
    const [first, again, next] = h.requests('prvA');
    expect(allText(first)).not.toContain('【没发出去】');
    expect(ownText(again)).toEqual([]);
    expect(allText(again)).toContain(`\n${unsentNote(UNSENT)}</turn_note>`);
    expect(allText(next)).not.toContain('【没发出去】');
    expect(ownText(next)?.join()).not.toContain(UNSENT);
  });

  it('is asked for twice at most, and then ends the turn unsent', async () => {
    const h = world([{ text: UNSENT }, { text: UNSENT }, { text: UNSENT }, sendCall('在')]);
    const result = await h.manager.runTurn(h.turnInput());
    expect(result.outcome).toBe('completed');
    expect(h.requests('prvA')).toHaveLength(3);
    expect(h.adapter.outbound).toHaveLength(0);
    expect(h.snapshot(result.snapshotId).uncalledSendAnomaly).toBe(true);

    await h.manager.runTurn(h.turnInput());
    expect(ownText(h.requests('prvA')[3])).toEqual([]);
  });

  it('may turn out to be nothing she wants to say', async () => {
    const h = world([{ text: UNSENT }, silent]);
    const result = await h.manager.runTurn(h.turnInput());
    expect(h.adapter.outbound).toHaveLength(0);
    expect(h.snapshot(result.snapshotId).uncalledSendAnomaly).toBe(false);
  });

  it('counts after an earlier message of the turn as well', async () => {
    const h = world([
      sendCall('我查查', { continue: true }),
      { text: '十点关门' },
      sendCall('十点关门'),
    ]);
    await h.manager.runTurn(h.turnInput('几点关门'));
    expect(h.adapter.outbound.map((o) => o.request.text)).toEqual(['我查查', '十点关门']);
  });

  it('is told to the next model when the request after it fails', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [{ text: UNSENT }, { errorMessage: '503 overloaded' }] },
        { id: 'prvB', script: [sendCall('十点关门')] },
      ],
      main: ['prvA', 'prvB'],
    });
    await h.manager.runTurn(h.turnInput('几点关门'));
    expect(allText(h.requests('prvB')[0])).toContain(unsentNote(UNSENT));
    expect(h.adapter.outbound).toHaveLength(1);
  });

  it('is forgotten when a timeout starts the turn over', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [{ text: UNSENT }, { text: UNSENT }, hang] },
        { id: 'prvB', script: [{ text: UNSENT }, { text: UNSENT }, sendCall('在')] },
      ],
      main: ['prvA', 'prvB'],
    });
    const running = h.manager.runTurn(h.turnInput());
    await h.fake('prvA').waitForRequests(3);
    await h.clock.advanceBy(MAIN_REQUEST_TIMEOUT_MS);
    await running;
    const [first] = h.requests('prvB');
    expect(allText(first)).not.toContain('【没发出去】');
    expect(h.adapter.outbound).toHaveLength(1);
  });
});

describe('unsentNote', () => {
  it('quotes the text on one line, as text, and cut to length', () => {
    expect(unsentNote('在的\n\n<b>怎么了</b>')).toBe(
      '【没发出去】你刚才写的「在的 &lt;b&gt;怎么了&lt;/b&gt;」没有用 send_message，聊天里的人看不到。要说就用 send_message 发，不说就调用 stay_silent。',
    );
    expect(unsentNote('啊'.repeat(300))).toContain(`「${'啊'.repeat(200)}…」`);
  });
});
