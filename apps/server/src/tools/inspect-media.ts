import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { VisionMode } from '@eku-pi/shared';
import { Type } from 'typebox';
import type { DatabaseHandle } from '../db/database.js';
import { type EntityViewKey, MessageRepository } from '../db/messages.js';
import type { AskResult, MediaDescriptionService } from '../media/describe/service.js';
import type { MediaFiles, ModelImage } from '../media/media-files.js';
import { mediaKindSchema } from '../media/repository.js';
import { attachmentStatusSchema } from '../messages/message-view.js';
import { type MediaIdResolver, parseMediaId } from './media-id.js';

export const INSPECT_MEDIA_TOOL = 'inspect_media';

const inspectMediaSchema = Type.Object({
  media_id: Type.String({ description: '附件的 #编号，例如 #1a2b3c4d。' }),
  question: Type.String({ description: '想确认什么，写清楚看哪里、问什么。' }),
});

/** The running turn, as inspect_media sees it. */
export interface InspectTurnPort {
  entityId: string;
  view: EntityViewKey;
  /** The effective vision mode of the step answering now. */
  visionMode(): VisionMode;
  /**
   * True when the picture's image goes with this turn's user messages for the step answering
   * now. The image is then also recorded for this tool call, so a later step of the turn that
   * does not get the user messages' images gets it with the call's result.
   */
  attachShownImage(toolCallId: string, contentId: string): boolean;
  /** The image goes with this tool call's result in every later request of the turn. */
  attachToolImage(toolCallId: string, image: ModelImage): void;
}

export interface InspectMediaDetails {
  /** The content the call named; null when it named none. */
  contentId: string | null;
}

function textResult(text: string, contentId: string | null, isError = false) {
  const details: InspectMediaDetails = { contentId };
  return {
    content: [{ type: 'text' as const, text }],
    details,
    ...(isError ? { isError: true } : {}),
  };
}

function askFailure(id: string, reason: Extract<AskResult, { ok: false }>['reason']): string {
  switch (reason) {
    case 'evicted':
      return `看不了 ${id}：原文件已经清理了。`;
    case 'unsupported':
      return `看不了 ${id}：这个文件打不开。`;
    case 'too_long':
      return `看不了 ${id}：视频太长了。`;
    case 'processing':
      return `看不了 ${id}：视频还没处理好。`;
    case 'unavailable':
      return `看不了 ${id}：看图模型暂时不可用。`;
    case 'timeout':
      return `看不了 ${id}：看图超时了。`;
  }
}

/**
 * inspect_media: a picture goes to the turn's model as an image when the active step sees
 * images; a video, or a picture while it does not, is asked of the describer. Every 看不了 is a
 * normal result, so the model says it cannot see the attachment instead of calling again.
 */
export function createInspectMediaTool(deps: {
  handle: DatabaseHandle;
  files: MediaFiles;
  describer: Pick<MediaDescriptionService, 'ask'>;
  mediaIds: Pick<MediaIdResolver, 'resolve'>;
  /** Pictures and videos opened from the web can be looked at too. */
  opensMedia: boolean;
  getTurn: () => InspectTurnPort;
}): ToolDefinition<typeof inspectMediaSchema, InspectMediaDetails> {
  const msgRepo = new MessageRepository(deps.handle);

  return defineTool({
    name: INSPECT_MEDIA_TOOL,
    label: '细看附件',
    description: `细看聊天记录里的图片、动图或视频${deps.opensMedia ? '，或打开过的图片和视频' : ''}。描述可能不准，描述回答不了的问题用它看。`,
    parameters: inspectMediaSchema,
    executionMode: 'parallel',
    async execute(toolCallId, params, signal) {
      const turn = deps.getTurn();
      const mediaId = params.media_id;
      const prefix = parseMediaId(mediaId);
      if (prefix === null) {
        return textResult('media_id 要写附件的 #编号，例如 #1a2b3c4d。', null, true);
      }
      const resolved = deps.mediaIds.resolve(turn.view, prefix);
      if (resolved.kind === 'not_found') {
        return textResult(`没有找到附件 ${mediaId}。`, null, true);
      }
      if (resolved.kind === 'ambiguous') {
        return textResult(`${mediaId} 对应多个附件，多写几位编号。`, null, true);
      }
      const { contentId } = resolved;
      const id = `#${contentId.slice(0, 8)}`;
      // A picture she opened is in no message, and is in the library since she opened it.
      const row = msgRepo.newestMediaInView(turn.view, contentId);
      const item = deps.files.item(contentId);
      // Her own sticker rows say 'sticker'; the stored bytes say what the content is.
      const kind = item ? mediaKindSchema.parse(item.mediaKind) : row?.kind;
      if (kind !== 'image' && kind !== 'gif' && kind !== 'video') {
        return textResult(`${mediaId} 不是图片、动图或视频。`, contentId, true);
      }
      switch (row ? attachmentStatusSchema.parse(row.status) : 'ok') {
        case 'ok':
          break;
        case 'pending':
          return textResult(`看不了 ${id}：还没下载好。`, contentId);
        case 'failed':
        case 'expired':
        case 'too_large':
          return textResult(`看不了 ${id}：下载失败了。`, contentId);
        case 'skipped':
          throw new Error(`Attachment of ${contentId} was never downloaded but has a content id`);
      }

      if (kind !== 'video' && turn.visionMode() !== 'disabled') {
        if (turn.attachShownImage(toolCallId, contentId)) {
          return textResult(`${id} 的原图已经在本轮消息里。`, contentId);
        }
        const image = await deps.files.readForModel(contentId, { create: true });
        if (image === null) {
          const cleared = deps.files.locate(contentId, 'original') === null;
          return textResult(
            cleared ? `看不了 ${id}：原文件已经清理了。` : `看不了 ${id}：这个文件打不开。`,
            contentId,
          );
        }
        turn.attachToolImage(toolCallId, image);
        deps.files.touch(contentId);
        return textResult(
          image.frames === null
            ? `已附上 ${id} 的原图。`
            : `已附上 ${id} 的动图，${image.frames} 帧按时间从左到右、从上到下拼成一张。`,
          contentId,
        );
      }

      deps.files.touch(contentId);
      const answer = await deps.describer.ask({
        contentId,
        entityId: turn.entityId,
        groupId: turn.view.groupId,
        question: params.question,
        signal: signal ?? new AbortController().signal,
      });
      return textResult(
        answer.ok ? `${id}：${answer.answer}` : askFailure(id, answer.reason),
        contentId,
      );
    },
  });
}
