import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ToolResultMessage, UserMessage } from '@earendil-works/pi-ai';
import type { VisionMode } from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import {
  type Block,
  injectTurnImages,
  NO_VISION_TOOL_NOTE,
  userMessageText,
} from './turn-images.js';

const BATCH = '<chat>\n<msg id="m3">看图</msg>\n</chat>';
const STEER = '<chat>\n<msg id="m4">还有这张</msg>\n</chat>';

const user = (content: UserMessage['content']): UserMessage => ({
  role: 'user',
  content,
  timestamp: 1,
});

const result = (toolCallId: string, text: string): ToolResultMessage => ({
  role: 'toolResult',
  toolCallId,
  toolName: 'inspect_media',
  content: [{ type: 'text', text }],
  isError: false,
  timestamp: 2,
});

const label = (text: string): Block => ({ type: 'text', text });
const image = (data: string): Block => ({ type: 'image', data, mimeType: 'image/jpeg' });

const transcript = (): AgentMessage[] => [
  user(BATCH),
  {
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'call_1', name: 'inspect_media', arguments: {} }],
    api: 'openai-completions',
    provider: 'p',
    model: 'm',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'toolUse',
    timestamp: 2,
  },
  result('call_1', '已附上 #aaaaaaaa 的原图。'),
  result('call_2', '#bbbbbbbb：一只猫。'),
  user([{ type: 'text', text: STEER }]),
];

const blocks = {
  userBlocks: new Map<string, Block[]>([
    [BATCH, [label('m3 的第 1 张图片（#cccccccc）：'), image('batch')]],
    [STEER, [label('m4 的第 1 张图片（#dddddddd）：'), image('steer')]],
  ]),
  toolBlocks: new Map<string, Block[]>([['call_1', [image('tool')]]]),
};

function inject(mode: VisionMode): { messages: AgentMessage[]; original: AgentMessage[] } {
  const original = transcript();
  return { messages: injectTurnImages(original, { mode, ...blocks }), original };
}

describe('injectTurnImages', () => {
  it('in auto_current_turn adds the user blocks and the tool blocks', () => {
    const { messages, original } = inject('auto_current_turn');
    expect(messages[0]).toEqual(
      user([
        { type: 'text', text: BATCH },
        label('m3 的第 1 张图片（#cccccccc）：'),
        image('batch'),
      ]),
    );
    expect(messages[2]).toMatchObject({
      content: [{ type: 'text', text: '已附上 #aaaaaaaa 的原图。' }, image('tool')],
    });
    // A result without blocks and messages of other roles are passed on as they are.
    expect(messages[1]).toBe(original[1]);
    expect(messages[3]).toBe(original[3]);
    expect(messages[4]).toEqual(
      user([
        { type: 'text', text: STEER },
        label('m4 的第 1 张图片（#dddddddd）：'),
        image('steer'),
      ]),
    );
  });

  it('in on_demand adds the tool blocks only', () => {
    const { messages, original } = inject('on_demand');
    expect(messages[0]).toBe(original[0]);
    expect(messages[4]).toBe(original[4]);
    expect(messages[2]).toMatchObject({
      content: [{ type: 'text', text: '已附上 #aaaaaaaa 的原图。' }, image('tool')],
    });
    expect(messages[3]).toBe(original[3]);
  });

  it('in disabled adds no image and notes the result whose images are left out', () => {
    const { messages, original } = inject('disabled');
    expect(messages[0]).toBe(original[0]);
    expect(messages[4]).toBe(original[4]);
    expect(messages[2]).toMatchObject({
      content: [
        { type: 'text', text: '已附上 #aaaaaaaa 的原图。' },
        { type: 'text', text: NO_VISION_TOOL_NOTE },
      ],
    });
    expect(messages[3]).toBe(original[3]);
    expect(JSON.stringify(messages)).not.toContain('"type":"image"');
    expect(NO_VISION_TOOL_NOTE).toBe('（当前模型看不了图，原图没有附上）');
  });

  it('matches a user message by its exact text and leaves the input untouched', () => {
    const input = transcript();
    const before = structuredClone(input);
    const messages = injectTurnImages(input, {
      mode: 'auto_current_turn',
      userBlocks: new Map([[`${BATCH}\n`, [image('other')]]]),
      toolBlocks: new Map([['call_1', []]]),
    });
    expect(messages).toEqual(before);
    expect(input).toEqual(before);
  });
});

describe('userMessageText', () => {
  it('joins the text blocks of a user message and is null for other roles', () => {
    expect(userMessageText(user('一'))).toBe('一');
    expect(
      userMessageText(
        user([{ type: 'text', text: '一' }, image('x'), { type: 'text', text: '二' }]),
      ),
    ).toBe('一二');
    expect(userMessageText(result('call_1', '一'))).toBeNull();
  });
});
