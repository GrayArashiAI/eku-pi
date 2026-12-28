import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { renderMentionText } from '@eku-pi/shared';
import { Type } from 'typebox';
import type { DatabaseHandle } from '../db/database.js';
import { type EntityViewKey, MessageRepository } from '../db/messages.js';
import type { ForwardedMedia } from '../media/forwarded-media.js';
import type { OpenMediaResult } from '../media/opened-media.js';
import {
  type ForwardedFile,
  type ForwardedMessage,
  type ForwardedRecord,
  forwardedMessageLines,
  isOpenableFile,
} from '../messages/forwarded-record.js';
import { formatMessageId, parseMessageId } from '../messages/message-view.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import {
  beginSpan,
  TOOL_BUDGET_TEXT,
  type ToolTime,
  type ToolTimeSlot,
} from '../util/tool-budget.js';

export const OPEN_FORWARD_TOOL = 'open_forward';

const openForwardSchema = Type.Object({
  message_id: Type.String({ description: '合并转发消息的编号，例如 m12。' }),
  from: Type.Optional(
    Type.Integer({ minimum: 1, description: '从里面的第几条开始看，默认从头开始。' }),
  ),
});

export type OpenForwardDetails =
  | { ok: true; from: number; shown: number; total: number }
  | { ok: false; reason: 'arguments' | 'tool_budget' };

function result(text: string, details: OpenForwardDetails) {
  return {
    content: [{ type: 'text' as const, text }],
    details,
    ...(details.ok ? {} : { isError: true }),
  };
}

const refuse = (text: string) => result(text, { ok: false, reason: 'arguments' });

/** As many messages as fit from the start of `messages`, and at least one. */
function pageOf(
  messages: readonly ForwardedMessage[],
  limits: { files: number; chars: number },
): ForwardedMessage[] {
  const page: ForwardedMessage[] = [];
  let files = 0;
  let chars = 0;
  for (const message of messages) {
    files += message.files.filter(isOpenableFile).length;
    chars += message.sender.length + message.text.length + message.quote.length;
    if (page.length > 0 && (files > limits.files || chars > limits.chars)) break;
    page.push(message);
  }
  return page;
}

function openedText(file: ForwardedFile, opened: OpenMediaResult | null): string {
  if (opened === null) return `[${file.label}]`;
  if (opened.ok) return opened.line;
  switch (opened.reason) {
    // The address had expired before the file was downloaded.
    case 'http_status':
      return `[${file.label}，已经过期]`;
    case 'too_large':
      return `[${file.label}，太大]`;
    default:
      return `[${file.label}，没有打开]`;
  }
}

/**
 * open_forward: a chat record a member forwarded, message by message, with its pictures and
 * videos opened like those from the web. The chat history only says how many there are; they are
 * described when she wants to see them and not before.
 */
export function createOpenForwardTool(deps: {
  handle: DatabaseHandle;
  readRecord: (rawContent: string) => ForwardedRecord | null;
  opener: Pick<ForwardedMedia, 'open'>;
  entityId: string;
  view: EntityViewKey;
  selfDisplayName: string;
  settings: AppSettingsService;
  time: ToolTime;
}): ToolDefinition<typeof openForwardSchema, OpenForwardDetails> {
  const msgRepo = new MessageRepository(deps.handle);

  /** The text of each file; one that stands in the page twice is opened once. */
  async function openFiles(
    files: readonly ForwardedFile[],
    limit: number,
    slot: ToolTimeSlot,
  ): Promise<Map<ForwardedFile, string>> {
    const opening = new Map<string, Promise<OpenMediaResult>>();
    const open = (file: ForwardedFile) => {
      if (!isOpenableFile(file)) return null;
      const key = file.contentId ?? file.downloadUrl;
      const running = opening.get(key);
      if (running || opening.size >= limit) return running ?? null;
      const started = deps.opener.open(file, deps.entityId, slot);
      opening.set(key, started);
      return started;
    };
    const texts = await Promise.all(
      files.map(async (file) => [file, openedText(file, await open(file))] as const),
    );
    return new Map(texts);
  }

  return defineTool({
    name: OPEN_FORWARD_TOOL,
    label: '查看合并转发',
    description:
      '打开 [合并转发消息]，看里面的图片和视频。要回应里面有图片或视频的合并转发，先打开看了再说。',
    parameters: openForwardSchema,
    async execute(_toolCallId, params, signal) {
      const seq = parseMessageId(params.message_id.trim());
      if (seq === null) return refuse('message_id 必须是 m 加数字，例如 m12。');
      const id = formatMessageId(seq);
      const row = msgRepo.findInViewBySeq(deps.view, seq);
      if (!row) return refuse(`找不到消息 ${id}。`);
      const record = deps.readRecord(row.rawContent);
      if (record === null) return refuse(`${id} 不是合并转发消息。`);
      const total = record.messages.length;
      const from = params.from ?? 1;
      if (from > total) return refuse(`${id} 里面只有 ${total} 条。`);

      const { forwardFileCount, forwardPageChars } = deps.settings.get().qq;
      const page = pageOf(record.messages.slice(from - 1), {
        files: forwardFileCount,
        chars: forwardPageChars,
      });
      const span = beginSpan(deps.time, signal);
      if (!span) return result(TOOL_BUDGET_TEXT, { ok: false, reason: 'tool_budget' });
      let files: Map<ForwardedFile, string>;
      try {
        files = await openFiles(
          page.flatMap((m) => m.files),
          forwardFileCount,
          span,
        );
      } finally {
        span.end();
      }
      const plain = (text: string) => renderMentionText(text, [], deps.selfDisplayName);
      const next = from + page.length;
      const lines = [
        ...(record.title === null || from > 1 ? [] : [plain(record.title)]),
        ...page.flatMap((m) =>
          forwardedMessageLines(
            { ...m, sender: plain(m.sender), text: plain(m.text), quote: plain(m.quote) },
            m.files.map((file) => files.get(file)).join(''),
          ),
        ),
        ...(next <= total ? [`（后面还有 ${total - next + 1} 条，填 from=${next} 继续看。）`] : []),
      ];
      return result(lines.join('\n'), { ok: true, from, shown: page.length, total });
    },
  });
}
