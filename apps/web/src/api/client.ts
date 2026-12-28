/** One validation problem reported by the server, already worded for display. */
export interface ApiIssue {
  path: string[];
  message: string;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly issues: readonly ApiIssue[],
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundText(raw: Record<string, unknown>, bound: unknown, side: 'min' | 'max'): string {
  const n = typeof bound === 'number' || typeof bound === 'bigint' ? String(bound) : '?';
  if (raw.origin === 'string') return side === 'min' ? `至少 ${n} 个字符` : `最多 ${n} 个字符`;
  if (raw.origin === 'array' || raw.origin === 'set') {
    return side === 'min' ? `至少 ${n} 项` : `最多 ${n} 项`;
  }
  const inclusive = raw.inclusive !== false;
  if (side === 'min') return inclusive ? `不能小于 ${n}` : `必须大于 ${n}`;
  return inclusive ? `不能大于 ${n}` : `必须小于 ${n}`;
}

const EXPECTED_TYPE_TEXT: Record<string, string> = {
  int: '必须是整数',
  number: '必须是数字',
  string: '必须是文字',
  boolean: '必须是开关值',
  array: '必须是列表',
  object: '必须是对象',
};

// zod's built-in messages are English; the codes are stable, so they are reworded here.
// Custom refinements already carry Chinese messages and pass through unchanged.
function describeIssue(raw: Record<string, unknown>): string {
  const fallback = typeof raw.message === 'string' ? raw.message : '无效';
  switch (raw.code) {
    case 'unrecognized_keys':
      return Array.isArray(raw.keys) ? `未知字段 ${raw.keys.map(String).join('、')}` : fallback;
    case 'too_small':
      return boundText(raw, raw.minimum, 'min');
    case 'too_big':
      return boundText(raw, raw.maximum, 'max');
    case 'invalid_type':
      return (typeof raw.expected === 'string' && EXPECTED_TYPE_TEXT[raw.expected]) || '类型不对';
    case 'invalid_value':
      return '取值无效';
    case 'invalid_format':
      return '格式不对';
    default:
      return fallback;
  }
}

function parseIssues(value: unknown): ApiIssue[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((raw) => ({
    path: Array.isArray(raw.path) ? raw.path.map(String) : [],
    message: describeIssue(raw),
  }));
}

/** "a.b：message", joined for a single-line banner. */
export function formatIssues(issues: readonly ApiIssue[]): string {
  return issues
    .map((i) => (i.path.length > 0 ? `${i.path.join('.')}：${i.message}` : i.message))
    .join('；');
}

/** The ApiError a failed response stands for, worded from its JSON body when it has one. */
export function readError(status: number, body: string): ApiError {
  // The server says itself what is too large; a proxy in front of it answers with a page.
  let message =
    status === 413
      ? '请求太大，被反向代理拒绝了 (413)，请调大它的请求大小上限'
      : `请求失败 (${status})`;
  let issues: ApiIssue[] = [];
  try {
    const data: unknown = JSON.parse(body);
    if (isRecord(data)) {
      if (typeof data.error === 'string') message = data.error;
      issues = parseIssues(data.issues);
    }
  } catch {
    // A non-JSON error body (proxy page, empty body) keeps the status message.
  }
  if (issues.length > 0) message = `${message}：${formatIssues(issues)}`;
  return new ApiError(status, message, issues);
}

async function responseError(res: Response): Promise<ApiError> {
  return readError(res.status, await res.text().catch(() => ''));
}

/** The status and the JSON body of an answer, for a caller that tells successes apart. */
export async function apiSend(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, {
    credentials: 'include',
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });

  if (!res.ok) throw await responseError(res);

  return { status: res.status, body: res.status === 204 ? undefined : await res.json() };
}

export async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  return (await apiSend(url, init)).body as T;
}

/**
 * The file name of an attachment response: the UTF-8 `filename*` value the server writes, or
 * `fallback` when the header carries none.
 */
export function attachmentName(header: string | null, fallback: string): string {
  const match = header?.match(/filename\*=UTF-8''([^;]+)/);
  if (!match?.[1]) return fallback;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return fallback;
  }
}

/**
 * Saves an attachment the server builds (an export). Fetched rather than linked, so a refusal
 * shows as an ApiError on the page instead of a downloaded error body.
 */
export async function downloadFile(url: string, fallbackName: string): Promise<void> {
  const res = await fetch(url, { credentials: 'include' });
  if (!res.ok) throw await responseError(res);
  const blob = await res.blob();
  const href = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = href;
    a.download = attachmentName(res.headers.get('content-disposition'), fallbackName);
    document.body.append(a);
    a.click();
    a.remove();
  } finally {
    // The click has handed the blob to the download already.
    setTimeout(() => URL.revokeObjectURL(href), 0);
  }
}
