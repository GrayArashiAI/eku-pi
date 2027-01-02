import type {
  ExitReason,
  MemoryBookDto,
  MemoryCategory,
  MemoryEndReason,
  MemoryEntryDto,
  MemoryLogAction,
  MemoryLogDto,
  MemoryLogStatus,
  MemoryPersonDto,
  MemoryStatus,
} from '@eku-pi/shared';
import type { StatusTone } from '../../components/ui/status.js';

export const CATEGORY_TEXT: Readonly<Record<MemoryCategory, string>> = {
  personal: '个人',
  group_meme: '群梗',
  bot_directive: '关于自己',
  ephemeral_event: '临时',
  news: '新闻',
};

export const CATEGORY_ORDER: readonly MemoryCategory[] = [
  'personal',
  'group_meme',
  'bot_directive',
  'ephemeral_event',
  'news',
];

export const STATUS_TEXT: Readonly<Record<MemoryStatus, string>> = {
  active: '当前',
  forgotten: '已遗忘',
  merged: '已合并',
  deleted: '已删除',
};

/** Why an entry ended, where its status does not say it already. */
export const END_REASON_TEXT: Readonly<Partial<Record<MemoryEndReason, string>>> = {
  trimmed: '超出上限被删减',
  model_delete: '整理时删除',
  owner_delete: '管理员删除',
};

export const EXIT_REASON_TEXT: Readonly<Record<ExitReason, string>> = {
  compaction: '上下文压缩',
  reset: '清空上下文',
  prompt_change: '设定变化',
  persona_change: '切换角色',
  backlog: '消息积压',
  manual: '立即整理',
  account_switch: '更换账号',
  memory_off: '关闭记忆',
};

/** Filter labels; the table names an owner action 管理员修改 and says which in its summary. */
export const LOG_ACTION_TEXT: Readonly<Record<MemoryLogAction, string>> = {
  position: '整理位置',
  gate: '值得记的门槛',
  extract: '整理',
  extract_failed: '整理失败',
  batch_skipped: '跳过',
  age_skipped: '过期跳过',
  compact: '合并压缩',
  trim: '删减',
  forget: '遗忘',
  recall_tool: '回忆',
  remember: '主动记录',
  owner_create: '管理员添加',
  owner_edit: '管理员编辑',
  owner_pin: '管理员置顶',
  owner_unpin: '管理员取消置顶',
  owner_delete: '管理员删除',
};

const OWNER_ACTION_TEXT = {
  owner_create: '添加',
  owner_edit: '编辑',
  owner_pin: '置顶',
  owner_unpin: '取消置顶',
  owner_delete: '删除',
} as const;

export const LOG_STATUS_META: Readonly<
  Record<MemoryLogStatus, { label: string; tone: StatusTone }>
> = {
  ok: { label: '成功', tone: 'success' },
  failed: { label: '失败', tone: 'destructive' },
  skipped: { label: '跳过', tone: 'neutral' },
};

export const ATTEMPT_STATUS_META: Readonly<
  Record<'ok' | 'bad_answer' | 'error', { label: string; tone: StatusTone }>
> = {
  ok: { label: '成功', tone: 'success' },
  bad_answer: { label: '答案不可用', tone: 'warning' },
  error: { label: '出错', tone: 'destructive' },
};

/** Provider error categories of the server's key pool; an unknown one is shown as it is. */
const ERROR_CATEGORY_TEXT: Readonly<Record<string, string>> = {
  rate_limit: '限流',
  transient: '服务暂时出错',
  timeout: '超时',
  auth: '密钥无效',
  billing: '余额或额度不足',
  endpoint_not_found: '接口地址不对',
  model_deprecated: '模型已下线',
  invalid_request: '请求被拒绝',
  context_overflow: '超出上下文',
  content_filter: '内容被拦截',
  unknown: '未知错误',
};

export function errorCategoryText(category: string): string {
  return ERROR_CATEGORY_TEXT[category] ?? category;
}

/**
 * The 关于 filter's text: 全部人, the whole chat, or one member by the label the list shows, by uid
 * or by a unique name.
 */
export const ABOUT_ALL = '全部人';

export type AboutFilter = { kind: 'all' } | { kind: 'group' } | { kind: 'user'; userId: string };

/** A member as entry rows name them: the name with the uid. */
export function personLabel(person: Pick<MemoryPersonDto, 'name' | 'uid'>): string {
  return `${person.name}(${person.uid})`;
}

/** null: the typed text names nobody, so there is nothing to filter by yet. */
export function resolveAboutFilter(
  text: string,
  people: readonly MemoryPersonDto[],
  groupLabel: string,
): AboutFilter | null {
  if (text === '' || text === ABOUT_ALL) return { kind: 'all' };
  if (text === groupLabel) return { kind: 'group' };
  const picked = people.find((p) => personLabel(p) === text || p.uid === text);
  if (picked) return { kind: 'user', userId: picked.userId };
  const byName = people.filter((p) => p.name === text);
  const only = byName.length === 1 ? byName[0] : undefined;
  return only ? { kind: 'user', userId: only.userId } : null;
}

/** Log rows name an entry by the start of its text; the whole text is one click away. */
export const LOG_ENTRY_CHARS = 30;

/** The first `max` characters, counted as the reader sees them, with … when cut. */
export function shortText(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max).join('')}…`;
}

/** What keeps a book from being extracted or recalled, as the status frame reports it. */
export type BookProblem = 'memory_off' | 'no_entity' | 'no_extract_model' | 'no_recall_model';

export const BOOK_PROBLEM_TEXT: Readonly<Record<BookProblem, { title: string; detail: string }>> = {
  memory_off: {
    title: '记忆已关闭',
    detail: '这个角色现在不整理、不回忆，已有的记忆保留。可以在「角色设定」里打开。',
  },
  no_entity: {
    title: '没有对话接入',
    detail:
      '这个聊天里没有对话接入用到这个记忆本的账号或角色，现在不整理新消息，角色也用不了回忆工具。已有的记忆保留。如果是移除了接入，重新接入后会补上中间的消息，最多补接入前 30 天的。',
  },
  no_extract_model: {
    title: '没有可用的整理模型',
    detail: '对话接入的模型组合里「记忆整理」和「主对话」都没有可用的模型，新的聊天不会被整理。',
  },
  no_recall_model: {
    title: '没有可用的记忆检索模型',
    detail: '对话接入的模型组合里「记忆检索」和「主对话」都没有可用的模型，角色用不了回忆工具。',
  },
};

/**
 * A missing model is only worth naming when a chat is connected: without one, no model group is
 * asked at all, and the switch being off overrides both.
 */
export function bookProblems(book: MemoryBookDto): BookProblem[] {
  if (!book.memoryEnabled) return ['memory_off'];
  if (!book.hasEntity) return ['no_entity'];
  const problems: BookProblem[] = [];
  if (!book.extractConfigured) problems.push('no_extract_model');
  if (!book.recallConfigured) problems.push('no_recall_model');
  return problems;
}

/** What the server would refuse in an owner text, checked while typing. */
export function contentDraftError(text: string, maxChars: number): string | null {
  if (/[\r\n]/.test(text)) return '只能写一行';
  if (text.trim() !== text) return '首尾不能有空白';
  if (/\s{2}|[^\S ]/.test(text)) return '中间只能用单个半角空格隔开';
  if (text.length > maxChars) return `最多 ${maxChars} 字`;
  return null;
}

export interface EntryDraft {
  content: string;
  category: MemoryCategory;
  aboutGroup: boolean;
  /** users.id, in the order they were picked. */
  userIds: string[];
}

export type AboutInput = { group: true } | { userIds: string[] };

export interface EntryPatch {
  content?: string;
  category?: MemoryCategory;
  about?: AboutInput;
}

export function draftOf(entry: MemoryEntryDto): EntryDraft {
  return {
    content: entry.content,
    category: entry.category,
    aboutGroup: entry.about.group,
    userIds: entry.about.users.map((u) => u.userId),
  };
}

export function aboutOf(draft: EntryDraft): AboutInput {
  return draft.aboutGroup ? { group: true } : { userIds: draft.userIds };
}

/** Only what the edit changed; an empty patch means there is nothing to save. */
export function entryPatch(entry: MemoryEntryDto, draft: EntryDraft): EntryPatch {
  const patch: EntryPatch = {};
  if (draft.content !== entry.content) patch.content = draft.content;
  if (draft.category !== entry.category) patch.category = draft.category;
  const before = new Set(entry.about.users.map((u) => u.userId));
  const sameUsers =
    draft.userIds.length === before.size && draft.userIds.every((id) => before.has(id));
  if (draft.aboutGroup !== entry.about.group || (!draft.aboutGroup && !sameUsers)) {
    patch.about = aboutOf(draft);
  }
  return patch;
}

/** A form that cannot be sent yet, with the reason. */
export function draftProblem(
  draft: EntryDraft,
  maxChars: number,
  groupLabel: string,
): string | null {
  if (draft.content === '') return '写下要记住的内容';
  const content = contentDraftError(draft.content, maxChars);
  if (content !== null) return content;
  if (!draft.aboutGroup && draft.userIds.length === 0) {
    return `至少选一个人，或者打开「${groupLabel}」`;
  }
  if (!draft.aboutGroup && draft.userIds.length > 20) return '最多选 20 个人';
  return null;
}

/**
 * The hint shown after 立即整理. It promises a refresh when the run is done, so it lasts only
 * while the page polls for that run: until the run is seen running and then seen finished, or a
 * run time newer than the one at the request shows a run that started and ended between two
 * polls, or until the poll window ends with no run seen.
 */
export interface RunHint {
  /** When the poll window ends. */
  until: number;
  seenRunning: boolean;
  /** The book's latest run time when 立即整理 was pressed. */
  lastRunAt: number | null;
}

/**
 * The book the page opens on: the one with the most entries, so an empty chat never hides that
 * others have memories. A book whose persona turned memory off is no longer kept up to date and
 * comes after every other. Ties keep the server's order.
 */
export function defaultBook(books: readonly MemoryBookDto[]): MemoryBookDto | undefined {
  return [...books].sort(
    (a, b) => Number(b.memoryEnabled) - Number(a.memoryEnabled) || b.activeCount - a.activeCount,
  )[0];
}

/** The newest run time among the book's spans; a run sets it on each span it works on. */
export function latestRunAt(book: MemoryBookDto): number | null {
  let latest: number | null = null;
  for (const span of book.spans) {
    if (span.lastRunAt !== null && (latest === null || span.lastRunAt > latest)) {
      latest = span.lastRunAt;
    }
  }
  return latest;
}

/** The hint after the book's latest refresh; the same object when nothing changed. */
export function nextRunHint(
  hint: RunHint | null,
  book: MemoryBookDto,
  now: number,
): RunHint | null {
  if (hint === null) return null;
  if (book.running) return hint.seenRunning ? hint : { ...hint, seenRunning: true };
  const ran = hint.seenRunning || latestRunAt(book) !== hint.lastRunAt;
  return ran || now >= hint.until ? null : hint;
}

function pad2(n: number): string {
  return n.toString().padStart(2, '0');
}

export function formatDate(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function formatDateTime(ts: number): string {
  const d = new Date(ts);
  return `${formatDate(ts)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** Both ends are rows of the batch. */
function range(fromSeq: number, toSeq: number): string {
  return fromSeq === toSeq ? `m${fromSeq}` : `m${fromSeq}–m${toSeq}`;
}

/** The action column of a log row. */
export function logTitle(log: MemoryLogDto): string {
  const d = log.detail;
  switch (d.action) {
    case 'position':
      return EXIT_REASON_TEXT[d.reason];
    case 'extract':
      return `整理 ${range(d.fromSeq, d.toSeq)}`;
    case 'owner_create':
    case 'owner_edit':
    case 'owner_pin':
    case 'owner_unpin':
    case 'owner_delete':
      return '管理员修改';
    default:
      return LOG_ACTION_TEXT[d.action];
  }
}

/** Whether expanding a log row would show anything; a pin or unpin records no text. */
export function hasLogDetail(log: MemoryLogDto): boolean {
  if (log.inputTokens > 0 || log.outputTokens > 0 || log.turnId !== null || log.error !== null) {
    return true;
  }
  const d = log.detail;
  switch (d.action) {
    case 'owner_create':
    case 'owner_edit':
    case 'owner_pin':
    case 'owner_unpin':
    case 'owner_delete':
      return d.before !== null || d.after !== null;
    default:
      return true;
  }
}

/** The counts column of a log row. */
export function logSummary(log: MemoryLogDto): string {
  const d = log.detail;
  switch (d.action) {
    case 'position':
      return `可整理到 m${d.releaseToSeq}`;
    case 'gate': {
      const value = d.probability === null ? '没有结果' : d.probability.toFixed(2);
      return `${range(d.fromSeq, d.toSeq)} · ${value}（门槛 ${d.threshold.toFixed(2)}）${d.passed ? '通过' : '没过'}`;
    }
    case 'extract': {
      const counts = { add: 0, rewrite: 0, merge: 0, delete: 0 };
      for (const op of d.applied) counts[op.op] += 1;
      const parts = [
        counts.add > 0 ? `新增 ${counts.add}` : null,
        counts.rewrite > 0 ? `改写 ${counts.rewrite}` : null,
        counts.merge > 0 ? `合并 ${counts.merge}` : null,
        counts.delete > 0 ? `删除 ${counts.delete}` : null,
        d.rejected.length > 0 ? `未采用 ${d.rejected.length}` : null,
      ].filter((p): p is string => p !== null);
      return parts.length > 0 ? parts.join(' · ') : '没有新记忆';
    }
    case 'extract_failed':
      return d.kind === 'service'
        ? `${range(d.fromSeq, d.toSeq)} · 服务出错`
        : `${range(d.fromSeq, d.toSeq)} · 第 ${d.failures} 次失败`;
    case 'batch_skipped':
      return `${range(d.fromSeq, d.toSeq)} · 失败 ${d.failures} 次`;
    case 'age_skipped':
      return `${d.rows} 条超过 ${d.maxAgeDays} 天`;
    case 'compact':
      return `${d.before} 条，目标 ${d.target} · 合并 ${d.merged.length} 组`;
    case 'trim':
      return d.reason === 'merge_failed'
        ? `合并失败，删到上限 · ${d.removed.length} 条`
        : `删减 ${d.removed.length} 条`;
    case 'forget':
      return `${CATEGORY_TEXT[d.category]} · 半衰期 ${formatHalfLife(d.halfLifeDays)} 天`;
    case 'recall_tool':
      return `想起 ${d.picked.length} 条`;
    case 'remember':
      return '记下 1 条';
    case 'owner_create':
    case 'owner_edit':
    case 'owner_pin':
    case 'owner_unpin':
    case 'owner_delete':
      return OWNER_ACTION_TEXT[d.action];
  }
}

export function formatHalfLife(days: number): string {
  return Number.isInteger(days) ? String(days) : days.toFixed(1);
}
