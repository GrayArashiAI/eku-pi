import type { ContentfulStatusCode } from 'hono/utils/http-status';

/** A client error with a fixed status; the app's onError turns it into `{ error }`. */
export class HttpError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/** Typed text is stored as sent, so surrounding whitespace is refused instead of trimmed. */
export function requireNoSurroundingSpace(value: string, label: string): void {
  if (value !== value.trim()) throw new HttpError(400, `${label}首尾不能有空白`);
}

/** A nullable text field is cleared with null; an empty string would store a blank value. */
export function requireClearableText(value: string | null, label: string): void {
  if (value === null) return;
  if (value === '') throw new HttpError(400, `${label}不能为空字符串，清除请传 null`);
  requireNoSurroundingSpace(value, label);
}
