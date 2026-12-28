import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  calculateContextTokens,
  convertToLlm,
  estimateTokens,
  type SessionEntry,
  serializeConversation,
} from '@earendil-works/pi-coding-agent';
import { withoutMemories } from '../memory/note.js';
import type { CompactionHandler, CompactionRequest, SummaryModelCall } from './hooks.js';

/** With less than this to compare, a session does not tell how far pi's count is off. */
const MEASURABLE_TOKENS = 4000;

/**
 * The number that makes pi keep `tokens` of a session when it compacts. pi counts four characters
 * as one token there, which fits English; Chinese has two or three times the tokens it counts. How
 * far it is off shows in how the context grew from one answer to the next, as the model counted it.
 */
export function toPiTokens(tokens: number, branch: readonly SessionEntry[]): number {
  // A batch sent again after a timeout stands there twice, while the context has it once.
  const editedOut = new Set(
    branch.flatMap((e) =>
      e.type === 'context_edit' && e.replacement === null ? [e.targetId] : [],
    ),
  );
  let real = 0;
  let counted = 0;
  let lastModel = '';
  let lastSize = 0;
  let since = 0;
  for (const entry of branch) {
    // The context starts over, so the next answer's size says nothing about what came in since.
    if (entry.type === 'compaction') lastModel = '';
    if (entry.type !== 'message' || editedOut.has(entry.id)) continue;
    const { message } = entry;
    since += estimateTokens(message);
    if (message.role !== 'assistant') continue;
    if (message.stopReason === 'error' || message.stopReason === 'aborted') continue;
    const size = calculateContextTokens(message.usage);
    if (size === 0) continue;
    const model = `${message.provider}/${message.model}`;
    if (model === lastModel) {
      real += size - lastSize;
      counted += since;
    }
    lastModel = model;
    lastSize = size;
    since = 0;
  }
  if (real < MEASURABLE_TOKENS) return tokens;
  // At the least a token for every character.
  return Math.round(tokens * Math.min(1, Math.max(0.25, counted / real)));
}

const CHAT_SUMMARY_SYSTEM_PROMPT = [
  '你负责把一段群聊记录压缩成摘要，聊天机器人之后继续聊天时会读它。',
  '写清：在聊的人和他们之间的关系、还没聊完的话题、机器人答应过的事和别人对它的要求、群里正在用的梗和约定、查过的事实。',
  '不写对机器人能力的判断和技术细节。',
  '机器人说出口的话只有 send_message 调用里的 text。',
  '不引用机器人的原话，也不写它的说话方式和口头禅。',
  '只输出摘要，不要继续聊天。',
].join('\n');

/**
 * The memories of a turn stay in the book, which gives them to her again when they matter; in the
 * summary they would pass for something said in the chat.
 */
function dropRecalledMemories(message: AgentMessage): AgentMessage {
  if (message.role !== 'user') return message;
  const { content } = message;
  return {
    ...message,
    content:
      typeof content === 'string'
        ? withoutMemories(content)
        : content.map((b) => (b.type === 'text' ? { ...b, text: withoutMemories(b.text) } : b)),
  };
}

/** Summarizes chat for the next context window; pi's default summary is written for coding work. */
export class ChatCompactionHandler implements CompactionHandler {
  async compact(req: CompactionRequest, callModel: SummaryModelCall): Promise<{ summary: string }> {
    const conversation = serializeConversation(
      convertToLlm(
        [...req.messagesToSummarize, ...req.turnPrefixMessages].map(dropRecalledMemories),
      ),
    );
    const systemLines = [CHAT_SUMMARY_SYSTEM_PROMPT];
    const parts: string[] = [];
    if (req.previousSummary) {
      // Without the earlier summary, everything compacted before would be lost on this pass.
      systemLines.push('摘要要同时涵盖旧摘要和新记录。');
      parts.push(`<previous_summary>\n${req.previousSummary}\n</previous_summary>`);
    }
    parts.push(`<conversation>\n${conversation}\n</conversation>`);

    const summary = await callModel({
      systemPrompt: systemLines.join('\n'),
      userText: parts.join('\n\n'),
      signal: req.signal,
    });
    return { summary: summary.trim() };
  }
}
