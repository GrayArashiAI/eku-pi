/** Fixed numbers both the server and the WebUI use. */

/** Her last messages the habit lines of the turn note are read from. */
export const HABIT_WINDOW = 8;

/** Longest text of one memory entry, after sanitizing, in characters. */
export const MEMORY_ENTRY_MAX_CHARS = 200;

/**
 * A file QQ takes in one request. Larger pictures and voice messages cannot be sent; larger
 * videos and files go in parts.
 */
export const INLINE_UPLOAD_MAX_BYTES = 10_000_000;
