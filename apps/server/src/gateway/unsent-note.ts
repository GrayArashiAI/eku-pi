import { escapeXmlText } from '@eku-pi/shared';
import { SEND_MESSAGE_TOOL } from '../tools/send-message.js';
import { STAY_SILENT_TOOL } from '../tools/stay-silent.js';
import { oneLine } from '../util/text.js';
import { addNoteLine } from './turn-input.js';

/** How much of the text the line quotes. */
const QUOTE_CHARS = 200;

/** What she wrote last went into no tool call, so nobody in the chat saw it. */
export function unsentNote(text: string): string {
  const line = oneLine(text);
  const quote = line.length > QUOTE_CHARS ? `${line.slice(0, QUOTE_CHARS).toWellFormed()}…` : line;
  return `【没发出去】你刚才写的「${escapeXmlText(quote)}」没有用 ${SEND_MESSAGE_TOOL}，聊天里的人看不到。要说就用 ${SEND_MESSAGE_TOOL} 发，不说就调用 ${STAY_SILENT_TOOL}。`;
}

/** A note of buildTurnNote with the unsent line last, for the request after that text. */
export function withUnsentNote(turnNote: string, text: string): string {
  return addNoteLine(turnNote, unsentNote(text));
}
