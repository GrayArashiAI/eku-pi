import { renderMentionText, type SerializableMessage } from '@eku-pi/shared';
import type { MessageRow } from '../db/messages.js';
import { oneLine } from '../util/text.js';
import { ATTACHMENT_NAMES, type MessageViewBuilder } from './message-view.js';

const PREVIEW_CHARS = 80;

/** A message the bot sent as one short line: its text, or what kind of media it is. */
export function ownMessagePreview(views: MessageViewBuilder, row: MessageRow): string | null {
  const text = oneLine(row.rawContent);
  if (text !== '') return [...text].slice(0, PREVIEW_CHARS).join('');
  if (row.accountId === null) return null;
  const view = { groupId: row.groupId, accountId: row.accountId };
  const [message] = views.build({ view, selfDisplayName: '' }, [row]);
  const attachment = message?.attachments[0];
  return attachment ? `[${ATTACHMENT_NAMES[attachment.kind]}]` : null;
}

/** What a message says, with the names of what is attached to it. */
export function messageText(message: SerializableMessage, selfDisplayName: string): string {
  const text = renderMentionText(message.text, message.mentions, selfDisplayName);
  return [text, ...message.attachments.map((a) => `[${ATTACHMENT_NAMES[a.kind]}]`)]
    .filter((part) => part !== '')
    .join(' ');
}

/** A message as one short line. */
export function messagePreview(message: SerializableMessage, selfDisplayName: string): string {
  const line = oneLine(messageText(message, selfDisplayName));
  return [...line].slice(0, PREVIEW_CHARS).join('');
}
