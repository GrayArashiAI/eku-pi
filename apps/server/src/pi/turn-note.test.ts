import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { describe, expect, it } from 'vitest';
import { appendTurnNote, markBeforeTurnNote } from './turn-note.js';

const NOTE = '<turn_note>【被叫】</turn_note>';
const T = 1_797_000_000_000;

const user = (content: Extract<AgentMessage, { role: 'user' }>['content']): AgentMessage => ({
  role: 'user',
  content,
  timestamp: T,
});

describe('appendTurnNote', () => {
  it('joins the last text of the turn message', () => {
    const batch = user([{ type: 'text', text: '<chat>…</chat>' }]);
    const out = appendTurnNote([batch], NOTE, T + 1);
    expect(out).toEqual([user([{ type: 'text', text: `<chat>…</chat>\n${NOTE}` }])]);
    // The session's own message is left as it was.
    expect(batch).toEqual(user([{ type: 'text', text: '<chat>…</chat>' }]));
  });

  it('handles string content and content that ends with an image', () => {
    expect(appendTurnNote([user('<chat>…</chat>')], NOTE, T)).toEqual([
      user(`<chat>…</chat>\n${NOTE}`),
    ]);
    const image = { type: 'image' as const, data: 'AAAA', mimeType: 'image/png' };
    expect(appendTurnNote([user([image])], NOTE, T)).toEqual([
      user([image, { type: 'text', text: NOTE }]),
    ]);
  });

  it('follows tool results as a message of its own', () => {
    const toolResult: AgentMessage = {
      role: 'toolResult',
      toolCallId: 'call_1',
      toolName: 'read_chat',
      content: [{ type: 'text', text: '<history/>' }],
      isError: false,
      timestamp: T,
    };
    const before = [user('<chat>…</chat>'), toolResult];
    const out = appendTurnNote(before, NOTE, T + 5);
    expect(out.slice(0, 2)).toEqual(before);
    expect(out[2]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: NOTE }],
      timestamp: T + 5,
    });
  });

  it('adds nothing for an empty note', () => {
    const before = [user('<chat>…</chat>')];
    expect(appendTurnNote(before, '', T)).toEqual(before);
  });
});

describe('markBeforeTurnNote', () => {
  const mark = { type: 'ephemeral' };
  const system = {
    role: 'system',
    content: [{ type: 'text', text: '你是艾可', cache_control: mark }],
  };
  const tools = [{ type: 'function', function: { name: 'send_message' }, cache_control: mark }];
  const text = (value: string, marked = false) => ({
    type: 'text',
    text: value,
    ...(marked ? { cache_control: mark } : {}),
  });
  const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } };
  const messagesOf = (payload: unknown) => (payload as { messages: unknown[] }).messages;

  it('splits a note that joined the batch and marks the batch', () => {
    const payload = {
      model: 'anthropic/claude-x',
      messages: [system, { role: 'user', content: [text(`<chat>一</chat>\n${NOTE}`, true)] }],
      tools,
    };
    const before = structuredClone(payload);
    expect(markBeforeTurnNote(payload)).toEqual({
      ...payload,
      messages: [system, { role: 'user', content: [text('<chat>一</chat>', true), text(NOTE)] }],
    });
    expect(payload).toEqual(before);
  });

  it('marks a block that the next request repeats', () => {
    const first = markBeforeTurnNote({
      messages: [system, { role: 'user', content: [text(`<chat>一</chat>\n${NOTE}`, true)] }],
      tools,
    });
    const stored = (messagesOf(first)[1] as { content: Array<{ text: string }> }).content[0]?.text;
    // How the same batch is sent once it is history: whole, without the note.
    expect(stored).toBe('<chat>一</chat>');
  });

  it('marks the last text before a note that is a message of its own', () => {
    const call = { role: 'assistant', content: null, tool_calls: [{ id: 'c1' }] };
    const result = { role: 'tool', tool_call_id: 'c1', content: '<history/>' };
    const note = { role: 'user', content: [text(NOTE, true)] };
    const batch = { role: 'user', content: '<chat>一</chat>' };
    expect(
      messagesOf(markBeforeTurnNote({ messages: [system, batch, call, result, note], tools })),
    ).toEqual([
      system,
      batch,
      call,
      { ...result, content: [text('<history/>', true)] },
      { role: 'user', content: [text(NOTE)] },
    ]);
    // A message without text is passed over.
    expect(
      messagesOf(markBeforeTurnNote({ messages: [system, batch, call, note], tools })),
    ).toEqual([
      system,
      { role: 'user', content: [text('<chat>一</chat>', true)] },
      call,
      { role: 'user', content: [text(NOTE)] },
    ]);
  });

  it('marks the batch before its pictures and their labels, which only this turn sends', () => {
    const label = text('m3 的第 1 张图片（#3a69a475）：');
    const batch = { role: 'user', content: '<chat>早</chat>' };
    const content = [text('<chat>图</chat>'), label, image, label, image, text(NOTE, true)];
    expect(
      messagesOf(
        markBeforeTurnNote({ messages: [system, batch, { role: 'user', content }], tools }),
      ),
    ).toEqual([
      system,
      batch,
      {
        role: 'user',
        content: [text('<chat>图</chat>', true), label, image, label, image, text(NOTE)],
      },
    ]);
  });

  it('leaves the mark of a conversation without a note, unless nothing repeats the request', () => {
    const messages = [system, { role: 'user', content: [text('<chat>一</chat>', true)] }];
    expect(markBeforeTurnNote({ messages, tools })).toEqual({ messages, tools });
    expect(markBeforeTurnNote({ messages })).toEqual({
      messages: [system, { role: 'user', content: [text('<chat>一</chat>')] }],
    });
  });

  it('passes on what carries no mark', () => {
    const plain = { messages: [{ role: 'user', content: `<chat>一</chat>\n${NOTE}` }], tools };
    expect(markBeforeTurnNote(plain)).toBe(plain);
    expect(markBeforeTurnNote({ messages: [system] })).toEqual({ messages: [system] });
    expect(markBeforeTurnNote(null)).toBeNull();
  });
});
