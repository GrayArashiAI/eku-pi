import type { MediaFiles } from '../media/media-files.js';

export interface JudgmentMediaSource {
  /** What the judgment model sees of a stored image or GIF; null when its file was evicted. */
  readImage(contentId: string): Promise<{ mimeType: string; data: Buffer } | null>;
}

export interface DescriptionWaiter {
  /** Resolves when every image of these messages has a description or the timeout passes. */
  waitForDescriptions(messageIds: readonly string[], timeoutMs: number): Promise<void>;
}

/**
 * Judged pictures as models see them: a JPEG view of a still picture, the contact sheet of a
 * GIF. Without `createRenditions` (the CLIs, which must not write the store) a sheet that was
 * never built reads as null, like an evicted picture.
 */
export class StoredMediaSource implements JudgmentMediaSource {
  constructor(
    private readonly files: MediaFiles,
    private readonly opts: { createRenditions: boolean },
  ) {}

  async readImage(contentId: string): Promise<{ mimeType: string; data: Buffer } | null> {
    const image = await this.files.readForModel(contentId, { create: this.opts.createRenditions });
    return image === null ? null : { mimeType: image.mimeType, data: image.data };
  }
}

/** Nothing to wait for: tests and replay, where no describer runs. */
export const NO_DESCRIBER: DescriptionWaiter = {
  waitForDescriptions: () => Promise.resolve(),
};
