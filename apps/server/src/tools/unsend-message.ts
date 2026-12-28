import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { ChatType } from '@eku-pi/shared';
import type { Logger } from 'pino';
import { Type } from 'typebox';
import type { PlatformAdapter, RecallRefusal } from '../adapters/platform.js';
import type { DatabaseHandle } from '../db/database.js';
import { type EntityViewKey, MessageRepository } from '../db/messages.js';
import { formatMessageId, parseMessageId } from '../messages/message-view.js';
import type { Clock } from '../util/clock.js';

export const UNSEND_MESSAGE_TOOL = 'unsend_message';

/** QQ takes a bot's message back only this long after it was sent. */
const RECALL_WINDOW_MS = 120_000;

const unsendMessageSchema = Type.Object({
  message_id: Type.String({ description: '要撤回的消息编号，例如 m12。' }),
});

export type UnsendMessageDetails =
  { ok: true; messageId: string } | { ok: false; reason: RecallRefusal | 'message_id' };

function result(text: string, details: UnsendMessageDetails) {
  return {
    content: [{ type: 'text' as const, text }],
    details,
    ...(details.ok ? {} : { isError: true }),
  };
}

function refusalText(id: string, reason: RecallRefusal): string {
  switch (reason) {
    case 'too_late':
      return `${id} 发出超过 2 分钟，撤不回来了。`;
    case 'already_recalled':
      return `${id} 已经撤回了。`;
    case 'no_permission':
      return `QQ 不让撤回 ${id}。`;
    case 'failed':
      return `${id} 没有撤回，QQ 那边出错了。`;
  }
}

/** unsend_message: takes back a message she sent in this chat; the chat history keeps it, marked. */
export function createUnsendMessageTool(deps: {
  handle: DatabaseHandle;
  adapter: Pick<PlatformAdapter, 'recallMessage'>;
  clock: Clock;
  logger: Logger;
  view: EntityViewKey;
  chatType: ChatType;
  platformTargetId: string;
}): ToolDefinition<typeof unsendMessageSchema, UnsendMessageDetails> {
  const msgRepo = new MessageRepository(deps.handle);
  return defineTool({
    name: UNSEND_MESSAGE_TOOL,
    label: '撤回消息',
    description: '撤回自己 2 分钟内发的一条消息。',
    parameters: unsendMessageSchema,
    // After the sends of the same reply, one of which it may take back.
    executionMode: 'sequential',
    async execute(_toolCallId, params) {
      const seq = parseMessageId(params.message_id.trim());
      if (seq === null) {
        return result('message_id 必须是 m 加数字，例如 m12。', {
          ok: false,
          reason: 'message_id',
        });
      }
      const id = formatMessageId(seq);
      const row = msgRepo.findInViewBySeq(deps.view, seq);
      if (!row) return result(`找不到消息 ${id}。`, { ok: false, reason: 'message_id' });
      if (row.direction !== 'out') {
        return result(`${id} 不是你发的，只能撤回自己的消息。`, {
          ok: false,
          reason: 'message_id',
        });
      }
      const refuse = (reason: RecallRefusal) =>
        result(refusalText(id, reason), { ok: false, reason });
      if (row.recalledAt !== null) return refuse('already_recalled');
      // QQ gave no id for the message, so it cannot be named to QQ.
      if (row.platformMsgId === null) return refuse('failed');
      if (deps.clock.now() - row.createdAt > RECALL_WINDOW_MS) return refuse('too_late');

      const res = await deps.adapter.recallMessage({
        chatType: deps.chatType,
        platformTargetId: deps.platformTargetId,
        platformMsgId: row.platformMsgId,
      });
      if (!res.ok) {
        deps.logger.warn(
          { messageId: row.id, reason: res.reason, code: res.code, error: res.error },
          'QQ refused to recall a message',
        );
        if (res.reason !== 'already_recalled') return refuse(res.reason);
      }
      msgRepo.markRecalled(row.id, deps.clock.now());
      return res.ok
        ? result(`已撤回 ${id}。`, { ok: true, messageId: row.id })
        : refuse('already_recalled');
    },
  });
}
