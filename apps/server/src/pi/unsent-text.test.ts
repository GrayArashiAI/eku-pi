import { describe, expect, it } from 'vitest';
import { unsentNote } from '../gateway/unsent-note.js';
import type { CapturedLLMRequest, FakeLLMResponsePlan } from '../test-harness/fake-llm.js';
import {
  allText,
  hang,
  messageText,
  sendCall,
  setup,
  type WorldOptions,
} from '../test-harness/session-world.js';
import { STAY_SILENT_TOOL } from '../tools/stay-silent.js';
import { MAIN_REQUEST_TIMEOUT_MS } from './turn-state.js';

const silent: FakeLLMResponsePlan = { toolCalls: [{ name: STAY_SILENT_TOOL, arguments: {} }] };

const world = (script: FakeLLMResponsePlan[], options: Partial<WorldOptions> = {}) =>
  setup({ providers: [{ id: 'prvA', script }], main: ['prvA'], ...options });

/** What the request shows of her own earlier answers. */
const ownText = (request: CapturedLLMRequest | undefined) =>
  request?.messages.filter((m) => m.role === 'assistant').map(messageText);

describe('text she wrote without sending it', () => {
  it('is asked for again, and stays out of every later request', async () => {
    const h = world([{ text: '十点关门' }, sendCall('十点关门哦'), sendCall('不客气')]);
    const result = await h.manager.runTurn(h.turnInput('几点关门'));
    expect(result.outcome).toBe('completed');
    expect(h.adapter.outbound.map((o) => o.request.text)).toEqual(['十点关门哦']);
    expect(h.snapshot(result.snapshotId).uncalledSendAnomaly).toBe(false);
    expect(h.snapshot(result.snapshotId).turnEntriesJson).toContain('十点关门');

    await h.manager.runTurn(h.turnInput('谢谢'));
    const [first, again, next] = h.requests('prvA');
    expect(allText(first)).not.toContain('【没发出去】');
    expect(ownText(again)).toEqual([]);
    expect(allText(again)).toContain(`\n${unsentNote('十点关门')}</turn_note>`);
    expect(allText(next)).not.toContain('【没发出去】');
    expect(ownText(next)?.join()).not.toContain('十点关门');
  });

  it('is asked for twice at most, and then ends the turn unsent', async () => {
    const h = world([{ text: '一' }, { text: '二' }, { text: '三' }, sendCall('在')]);
    const result = await h.manager.runTurn(h.turnInput());
    expect(result.outcome).toBe('completed');
    expect(h.requests('prvA')).toHaveLength(3);
    expect(h.adapter.outbound).toHaveLength(0);
    expect(h.snapshot(result.snapshotId).uncalledSendAnomaly).toBe(true);

    await h.manager.runTurn(h.turnInput());
    expect(ownText(h.requests('prvA')[3])).toEqual([]);
  });

  it('may turn out to be nothing she wants to say', async () => {
    const h = world([{ text: '没什么好说的' }, silent]);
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
        { id: 'prvA', script: [{ text: '十点关门' }, { errorMessage: '503 overloaded' }] },
        { id: 'prvB', script: [sendCall('十点关门')] },
      ],
      main: ['prvA', 'prvB'],
    });
    await h.manager.runTurn(h.turnInput('几点关门'));
    expect(allText(h.requests('prvB')[0])).toContain(unsentNote('十点关门'));
    expect(h.adapter.outbound).toHaveLength(1);
  });

  it('is forgotten when a timeout starts the turn over', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [{ text: '一' }, { text: '二' }, hang] },
        { id: 'prvB', script: [{ text: '三' }, { text: '四' }, sendCall('在')] },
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
