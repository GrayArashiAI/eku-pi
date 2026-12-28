import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { newId } from '../db/ids.js';
import { SEND_MESSAGE_TOOL } from '../tools/send-message.js';
import { assistantText } from './one-shot.js';
import type { TurnState } from './turn-state.js';

const CALL_ID_PREFIX = 'written';

/** Google's own value for a call its model did not make; without one, Gemini refuses the turn. */
const NO_THOUGHT_SIGNATURE = 'skip_thought_signature_validator';

/** The start of a tag or a JSON object: a thought or a call the service left in the text. */
const MARKUP_RE = /<[/|｜]?[a-z]|\{\s*"/i;

/**
 * The text of an answer that called no tool, which nobody in the chat sees; '' when nothing is
 * wrong with it. The owner reads her text as it is, and after a blocked send she was told not to
 * speak.
 */
export function unsentTextOf(turn: TurnState, message: AssistantMessage): string {
  if (turn.input.triggerType === 'owner' || turn.sendBlocked) return '';
  if (message.stopReason !== 'stop' || message.content.some((c) => c.type === 'toolCall'))
    return '';
  return assistantText(message);
}

/**
 * The answer with its unsent text as a send_message call and its thought as it was, so the text
 * goes out and later answers find a call to go by. null when there is no such text, or when it may
 * not be meant for the chat: she used send_message earlier in the turn, or it has markup or the
 * name of a tool in it.
 */
export function withTextAsCall(
  turn: TurnState,
  message: AssistantMessage,
  toolNames: ReadonlySet<string>,
): AssistantMessage | null {
  const text = unsentTextOf(turn, message);
  if (text === '' || turn.calledTools.includes(SEND_MESSAGE_TOOL)) return null;
  // A name of one word, such as `read`, may as well be a word of the chat.
  const named = [...toolNames].some((name) => name.includes('_') && text.includes(name));
  if (named || MARKUP_RE.test(text)) return null;
  const call: ToolCall = {
    type: 'toolCall',
    id: newId(CALL_ID_PREFIX),
    name: SEND_MESSAGE_TOOL,
    arguments: { text },
    ...(message.api === 'google-generative-ai' ? { thoughtSignature: NO_THOUGHT_SIGNATURE } : {}),
  };
  return {
    ...message,
    content: [...message.content.filter((c) => c.type !== 'text'), call],
    stopReason: 'toolUse',
  };
}

/** Whether withTextAsCall made the call. */
export function isCallFromText(callId: string): boolean {
  return callId.startsWith(`${CALL_ID_PREFIX}_`);
}
