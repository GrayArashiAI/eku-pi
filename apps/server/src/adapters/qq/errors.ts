import type { RecallRefusal, SendErrorCategory } from '../platform.js';

const PASSIVE_EXPIRED_CODES = new Set([40034005, 304103, 40034024, 40034025, 40034026, 40034128]);

const PERMANENT_REJECT_CODES = new Set([
  40034100, 40034101, 40034102, 40034105, 40034122, 40054002, 40054003, 40054010, 40054013,
  40064004, 304023, 304024,
]);

const RETRYABLE_CODES = new Set([11242, 11252, 11263, 11281, 40034004, 50055001, 50055002]);

export function classifyQqSendError(
  httpStatus: number,
  code?: number,
  message = '',
  usedMarkdown = false,
): SendErrorCategory {
  if (code === 40054005) return 'duplicate_success';
  if (code === 40034006) return 'content_rejected';
  if (code === 40054007) return 'too_long';
  if (code === 40034002) return 'unsupported_media_format';
  if (code === 850031 || code === 40093011 || httpStatus === 413) return 'media_too_large';

  if (code !== undefined && PASSIVE_EXPIRED_CODES.has(code)) {
    return 'passive_expired';
  }

  const lower = message.toLowerCase();
  if (usedMarkdown && (lower.includes('markdown') || code === 40054015 || code === 50056)) {
    return 'markdown_forbidden';
  }

  if (code !== undefined && PERMANENT_REJECT_CODES.has(code)) {
    return 'permanent_reject';
  }
  if (code !== undefined && RETRYABLE_CODES.has(code)) {
    return 'retryable';
  }
  if (httpStatus === 429 || httpStatus >= 500) {
    return 'retryable';
  }
  return 'permanent_reject';
}

/** What QQ's answer to a refused recall means. */
export function classifyQqRecallError(code: number | undefined): RecallRefusal {
  switch (code) {
    case 40064004:
      return 'too_late';
    case 40064009:
    case 40064010:
      return 'already_recalled';
    case 40062003:
      return 'no_permission';
    default:
      return 'failed';
  }
}

/**
 * QQ refused the message with HTTP 429 or a code it uses to ask for a retry, so it was not
 * accepted. A 5xx does not say this: a proxy can answer 5xx after the backend delivered.
 */
export function isQqRefusalToRetry(httpStatus: number, code: number | undefined): boolean {
  return httpStatus === 429 || (code !== undefined && RETRYABLE_CODES.has(code));
}

/**
 * QQ documents no code for an expired or unknown file_info, so only a rejection whose code has no
 * known meaning can be one. Network errors, rate limits, server errors and the classified codes
 * say nothing about the file_info, and a resend after them can repeat a delivered message.
 */
export function mayIndicateStaleFileInfo(
  category: SendErrorCategory | undefined,
  code: number | undefined,
): boolean {
  return (
    category === 'permanent_reject' &&
    code !== undefined &&
    code !== 0 &&
    !PERMANENT_REJECT_CODES.has(code)
  );
}

const PRE_SEND_ERROR_CODES: ReadonlySet<string> = new Set([
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * Returns true ONLY for network errors guaranteed to have occurred BEFORE the HTTP request
 * left the host (safe to retry even for active messages without risking duplicates).
 */
export function isPreSendNetworkError(err: unknown): boolean {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String(err.code)
      : typeof err === 'object' &&
          err !== null &&
          'cause' in err &&
          typeof err.cause === 'object' &&
          err.cause !== null &&
          'code' in err.cause
        ? String(err.cause.code)
        : '';
  return PRE_SEND_ERROR_CODES.has(code);
}

/** The error's text, with the cause fetch hides behind "fetch failed". */
export function connectionErrorText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause;
  const detail =
    typeof cause === 'object' && cause !== null && 'code' in cause
      ? String(cause.code)
      : cause instanceof Error
        ? cause.message
        : '';
  return detail === '' ? err.message : `${err.message} (${detail})`;
}

export type WsCloseAction = 'fatal_stop' | 'refresh_token_resume' | 'reidentify' | 'resume';

/**
 * QQ Official Bot API v2 Gateway close code classification.
 * - 4009 = routine connection/session expiration -> silently RESUME (Opcode 6), no alert needed.
 * - 4006 / 4007 / 4900..4913 = invalid session/seq or gateway internal error -> fresh IDENTIFY.
 * - 4004 / 4005 = token rejected/expired -> force refresh access token & RESUME.
 * - 4914 / 4915 / 4001..4003 / 4010..4014 = fatal config or banned/suspended bot -> stop.
 */
export function classifyQqWsCloseCode(code: number): WsCloseAction {
  if ([4001, 4002, 4003, 4010, 4011, 4012, 4013, 4014, 4914, 4915].includes(code)) {
    return 'fatal_stop';
  }
  if (code === 4004 || code === 4005) {
    return 'refresh_token_resume';
  }
  if (code === 4006 || code === 4007 || (code >= 4900 && code <= 4913)) {
    return 'reidentify';
  }
  // 4009 (routine connection timeout), 4008, 1006, 4000, etc. -> seamless RESUME
  return 'resume';
}
