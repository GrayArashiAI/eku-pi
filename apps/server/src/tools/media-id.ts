import type { EntityViewKey, MediaPrefixResolution, MessageRepository } from '../db/messages.js';
import type { OpenedMedia } from '../media/opened-media.js';

/** An attachment's #编号 as the model writes it: lowercase hex, the # optional. */
export const MEDIA_ID_RE = /^#?([0-9a-f]{8,64})$/;

/** The content id prefix a media_id names, or null when it is not one. */
export function parseMediaId(mediaId: string): string | null {
  return MEDIA_ID_RE.exec(mediaId)?.[1] ?? null;
}

/** Finds what a media_id names: an attachment of the chat, or media the entity opened. */
export class MediaIdResolver {
  constructor(
    private readonly opts: {
      messages: Pick<MessageRepository, 'resolveMediaPrefixInView'>;
      opened: Pick<OpenedMedia, 'resolve'>;
      entityId: string;
    },
  ) {}

  resolve(view: EntityViewKey, prefix: string): MediaPrefixResolution {
    const inChat = this.opts.messages.resolveMediaPrefixInView(view, prefix);
    return inChat.kind === 'not_found'
      ? this.opts.opened.resolve(this.opts.entityId, prefix)
      : inChat;
  }
}
