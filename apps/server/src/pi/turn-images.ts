import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import type { VisionMode } from '@eku-pi/shared';

export type Block =
  { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

/** Takes the place of the images a tool result holds when the active model cannot see them. */
export const NO_VISION_TOOL_NOTE = '（当前模型看不了图，原图没有附上）';

/** The text of a user message, its text blocks joined; null for any other message. */
export function userMessageText(message: AgentMessage): string | null {
  if (message.role !== 'user') return null;
  if (typeof message.content === 'string') return message.content;
  return message.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
}

function asContent(
  content: string | (TextContent | ImageContent)[],
): (TextContent | ImageContent)[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
}

/**
 * Adds the turn's images to one request copy; the session never holds them, so a later turn sees
 * only text. User blocks follow the user message whose text is their key, and only in
 * auto_current_turn. Tool blocks follow the result of their tool call in on_demand and
 * auto_current_turn; in disabled a result with images gets NO_VISION_TOOL_NOTE instead, so the
 * model does not take the images as shown. Messages without blocks are passed on unchanged.
 */
export function injectTurnImages(
  messages: readonly AgentMessage[],
  input: {
    mode: VisionMode;
    /** Key: the exact text of a user message of this turn. */
    userBlocks: ReadonlyMap<string, readonly Block[]>;
    /** Key: toolCallId. */
    toolBlocks: ReadonlyMap<string, readonly Block[]>;
  },
): AgentMessage[] {
  return messages.map((message) => {
    if (message.role === 'user') {
      if (input.mode !== 'auto_current_turn') return message;
      const text = userMessageText(message);
      const blocks = text === null ? undefined : input.userBlocks.get(text);
      if (!blocks || blocks.length === 0) return message;
      return { ...message, content: [...asContent(message.content), ...blocks] };
    }
    if (message.role === 'toolResult') {
      const blocks = input.toolBlocks.get(message.toolCallId);
      if (!blocks || blocks.length === 0) return message;
      const added: readonly Block[] =
        input.mode === 'disabled' ? [{ type: 'text', text: NO_VISION_TOOL_NOTE }] : blocks;
      return { ...message, content: [...message.content, ...added] };
    }
    return message;
  });
}
