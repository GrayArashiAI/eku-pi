import type { VisionMode } from '@eku-pi/shared';
import type { Logger } from 'pino';
import type { MediaFiles, ModelImage } from '../media/media-files.js';
import type { VisibleMediaRef } from '../media/turn-media.js';
import { formatMessageId } from '../messages/message-view.js';
import { INSPECT_MEDIA_TOOL, type InspectTurnPort } from '../tools/inspect-media.js';
import type { Block } from './turn-images.js';
import {
  type EntityRuntime,
  type ToolImage,
  type TurnState,
  type TurnSteer,
  turnVisionMode,
} from './turn-state.js';

/** The label before a picture's image: which message, which picture, and how a sheet reads. */
export function pictureLabel(ref: VisibleMediaRef, image: ModelImage): string {
  const id = `#${ref.contentId.slice(0, 8)}`;
  const where = `${formatMessageId(ref.seq)} 的第 ${ref.index} 张图片`;
  return image.frames === null
    ? `${where}（${id}）：`
    : `${where}（${id}，动图，${image.frames} 帧按时间从左到右、从上到下拼成一张）：`;
}

function imageBlock(image: ModelImage): Block {
  return { type: 'image', data: image.data.toString('base64'), mimeType: image.mimeType };
}

/** The pictures a turn's models get, read once per turn. */
export class TurnPictures {
  constructor(private readonly opts: { files: MediaFiles; logger: Logger }) {}

  /**
   * The image blocks of one request copy. A step that sees the turn's pictures gets the visible
   * pictures after the user message that carries them: the batch, each delivered steer, and the
   * prompt a timeout retry folded them into. Every step gets inspect_media's images after their
   * tool results (injectTurnImages replaces them with a note when the step cannot see images),
   * except that a step seeing the turn's pictures does not get a picture again that its user
   * message already carries.
   */
  async turnImageBlocks(
    turn: TurnState,
    mode: VisionMode,
  ): Promise<{ userBlocks: Map<string, Block[]>; toolBlocks: Map<string, Block[]> }> {
    const userBlocks = new Map<string, Block[]>();
    if (mode === 'auto_current_turn') {
      const batch = await this.pictureBlocks(turn, turn.input.visibleMedia);
      userBlocks.set(turn.input.userMessage, batch);
      const bySteer = new Map<TurnSteer, Block[]>();
      for (const steer of turn.steers.filter((s) => s.delivered)) {
        const blocks = await this.pictureBlocks(turn, steer.visibleMedia);
        bySteer.set(steer, blocks);
        userBlocks.set(steer.text, blocks);
      }
      if (turn.folded) {
        userBlocks.set(turn.folded.text, [
          ...batch,
          ...turn.folded.steers.flatMap((s) => bySteer.get(s) ?? []),
        ]);
      }
    }
    const toolBlocks = new Map<string, Block[]>();
    for (const [toolCallId, attached] of turn.toolImages) {
      toolBlocks.set(
        toolCallId,
        attached
          .filter((a) => !(a.shown && mode === 'auto_current_turn'))
          .map((a) => imageBlock(a.image)),
      );
    }
    return { userBlocks, toolBlocks };
  }

  /**
   * The note left out the undescribed-attachment line because the turn's undescribed pictures
   * were to go with it as images, and this request does not carry one of them: its step does
   * not see the turn's pictures (a fallback, or a cooldown that changed the starting step), or
   * the image could not be read. The model then needs inspect_media for it.
   */
  missesUndescribedPicture(runtime: EntityRuntime, turn: TurnState, mode: VisionMode): boolean {
    if (!runtime.toolNames.has(INSPECT_MEDIA_TOOL)) return false;
    return this.turnVisible(turn).some(
      (r) => r.undescribed && (mode !== 'auto_current_turn' || !turn.imageCache.get(r.contentId)),
    );
  }

  inspectPort(runtime: EntityRuntime, turn: TurnState): InspectTurnPort {
    const attach = (toolCallId: string, entry: ToolImage) => {
      const attached = turn.toolImages.get(toolCallId) ?? [];
      attached.push(entry);
      turn.toolImages.set(toolCallId, attached);
    };
    return {
      entityId: runtime.entityId,
      view: turn.sendCtx.view,
      visionMode: () => turnVisionMode(turn, runtime.activeStep),
      attachShownImage: (toolCallId, contentId) => {
        if (!this.autoAttached(runtime, turn).has(contentId)) return false;
        const image = turn.imageCache.get(contentId);
        if (!image) throw new Error(`Picture ${contentId} goes with the turn but was not read`);
        // The tool result says the image is in the user message; a later step that does not
        // get the user messages' images gets it with the result, so that stays true.
        attach(toolCallId, { image, shown: true });
        return true;
      },
      attachToolImage: (toolCallId, image) => {
        attach(toolCallId, { image, shown: false });
      },
    };
  }

  /** Each readable picture as its label and its image; a picture that cannot be read is left out. */
  private async pictureBlocks(turn: TurnState, refs: readonly VisibleMediaRef[]): Promise<Block[]> {
    const blocks: Block[] = [];
    for (const ref of refs) {
      const image = await this.turnImage(turn, ref.contentId);
      if (image) blocks.push({ type: 'text', text: pictureLabel(ref, image) }, imageBlock(image));
    }
    return blocks;
  }

  /** A visible picture as the turn's models see it, read once per turn and marked as seen. */
  private async turnImage(turn: TurnState, contentId: string): Promise<ModelImage | null> {
    const cached = turn.imageCache.get(contentId);
    if (cached !== undefined) return cached;
    let image: ModelImage | null = null;
    try {
      image = await this.opts.files.readForModel(contentId, { create: true });
      if (image !== null) this.opts.files.touch(contentId);
    } catch (err) {
      this.opts.logger.warn({ err, contentId }, 'Cannot read a picture for the turn');
    }
    turn.imageCache.set(contentId, image);
    return image;
  }

  /** The visible pictures of the batch and of the delivered steers. */
  private turnVisible(turn: TurnState): VisibleMediaRef[] {
    return [
      ...turn.input.visibleMedia,
      ...turn.steers.filter((s) => s.delivered).flatMap((s) => s.visibleMedia),
    ];
  }

  /** Content ids whose images go with the turn's user messages for the active step. */
  private autoAttached(runtime: EntityRuntime, turn: TurnState): ReadonlySet<string> {
    if (turnVisionMode(turn, runtime.activeStep) !== 'auto_current_turn') return new Set();
    return new Set(
      this.turnVisible(turn)
        .filter((r) => turn.imageCache.get(r.contentId))
        .map((r) => r.contentId),
    );
  }
}
