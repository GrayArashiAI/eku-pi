import { visualMatchConfig } from '../media/visual-match.js';
import type { MessageViewOptions } from '../messages/message-view.js';
import { DEFAULT_SETTINGS } from '../settings/runtime-settings.js';

/** View options of the default settings, for tests that render chat without a settings service. */
export const DEFAULT_VIEW_OPTIONS: MessageViewOptions = {
  visualMatch: () => visualMatchConfig(DEFAULT_SETTINGS.media),
};

export const DEFAULT_MAX_OCR_CHARS = DEFAULT_SETTINGS.media.maxOcrChars;
