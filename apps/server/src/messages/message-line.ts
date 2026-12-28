import { type SerializableMessage, serializeChatMessages } from '@eku-pi/shared';

const CHAT_OPEN = '<chat>\n';
const CHAT_CLOSE = '\n</chat>';

/**
 * One message as the main session renders it: absolute time, her rows as 我, nothing cut. A body
 * may span lines, so the <msg> element is cut out of the <chat> wrapper rather than split by line.
 */
export function messageLine(
  message: SerializableMessage,
  selfDisplayName: string,
  { timeZone, maxOcrChars }: { timeZone: string; maxOcrChars: number },
): string {
  const xml = serializeChatMessages([message], {
    rootTag: 'chat',
    timeZone,
    maxOcrChars,
    selfDisplayName,
    fullMessageSeqs: new Set([message.seq]),
  });
  if (!xml.startsWith(CHAT_OPEN) || !xml.endsWith(CHAT_CLOSE)) {
    throw new Error(`Unexpected serialization of m${message.seq}`);
  }
  return xml.slice(CHAT_OPEN.length, xml.length - CHAT_CLOSE.length);
}
