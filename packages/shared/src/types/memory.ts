import type { ChatType } from './domain.js';

export type MemoryCategory =
  'personal' | 'group_meme' | 'bot_directive' | 'ephemeral_event' | 'news';

/** Every category, in the order notebooks list them. */
export const MEMORY_CATEGORIES: readonly MemoryCategory[] = [
  'personal',
  'group_meme',
  'bot_directive',
  'ephemeral_event',
  'news',
];

/** The token models read and write. */
export const MEMORY_CATEGORY_TOKENS: Readonly<Record<MemoryCategory, string>> = {
  personal: '个人',
  group_meme: '群梗',
  bot_directive: '对我',
  ephemeral_event: '一时',
  news: '新闻',
};

/** Who wrote an entry: the extraction model, her remember tool, or the owner. */
export type MemoryOrigin = 'extracted' | 'remember_tool' | 'owner';
export type MemoryStatus = 'active' | 'forgotten' | 'merged' | 'deleted';
export type MemoryEndReason = 'faded' | 'trimmed' | 'merged' | 'model_delete' | 'owner_delete';
/** Why rows of a span were released for extraction. */
export type ExitReason =
  | 'compaction'
  | 'reset'
  | 'prompt_change'
  | 'persona_change'
  | 'backlog'
  | 'manual'
  | 'account_switch'
  | 'memory_off';

/** One model attempt of a one-shot request, as logged. `category` is the server's ProviderErrorCategory. */
export interface OneShotAttemptRecord {
  providerId: string;
  modelId: string;
  durationMs: number;
  status: 'ok' | 'bad_answer' | 'error';
  category: string | null;
  error: string | null;
  /** The raw text for 'ok' and 'bad_answer'. */
  answer: string | null;
}

export type RejectReason =
  | 'unknown_op'
  | 'field_count'
  | 'bad_category'
  | 'bad_about'
  | 'unknown_uid'
  | 'self_about'
  | 'bad_source'
  | 'source_outside_batch'
  | 'unknown_entry'
  | 'entry_reused'
  | 'merge_needs_two'
  | 'empty_content'
  | 'too_long'
  | 'example_copied'
  | 'owner_word'
  | 'already_forgotten'
  | 'mixed_category'
  | 'mixed_about'
  | 'entry_changed';

/** For the owner: why a line was not applied. */
export const REJECT_REASON_TEXT: Readonly<Record<RejectReason, string>> = {
  unknown_op: '不认识的操作',
  field_count: '字段数不对',
  bad_category: '分类不在列表里',
  bad_about: '关于的写法不对',
  unknown_uid: '没有这个人',
  self_about: '关于不能写自己',
  bad_source: '来源写法不对',
  source_outside_batch: '来源不在本批',
  unknown_entry: '没有这个条目',
  entry_reused: '同一条目用了两次',
  merge_needs_two: '合并至少两条',
  empty_content: '内容为空',
  too_long: '内容太长',
  example_copied: '照抄了示例',
  owner_word: '写了别人的「主人」',
  already_forgotten: '一记下就到了遗忘线',
  mixed_category: '分类不同不能合并',
  mixed_about: '关于的人不同不能合并',
  entry_changed: '条目已被改动',
};

/** A line of a model answer that was not applied, and why. */
export interface RejectedLine {
  line: string;
  reason: RejectReason;
}

/** What an applied line did to the book. */
export type AppliedOp =
  | { op: 'add'; memoryId: string; content: string; ownerWordReplaced: boolean }
  | {
      op: 'rewrite';
      memoryId: string;
      before: string;
      after: string;
      halfLifeBefore: number;
      halfLifeAfter: number;
      ownerWordReplaced: boolean;
    }
  | {
      op: 'merge';
      memoryId: string;
      fromIds: string[];
      content: string;
      halfLifeAfter: number;
      ownerWordReplaced: boolean;
    }
  | { op: 'delete'; memoryId: string; content: string };

export type MemoryLogAction =
  | 'position'
  | 'gate'
  | 'extract'
  | 'extract_failed'
  | 'batch_skipped'
  | 'age_skipped'
  | 'compact'
  | 'trim'
  | 'forget'
  | 'recall_tool'
  | 'remember'
  | 'owner_create'
  | 'owner_edit'
  | 'owner_pin'
  | 'owner_unpin'
  | 'owner_delete';

export type MemoryLogStatus = 'ok' | 'failed' | 'skipped';

export type MemoryLogDetail =
  | {
      action: 'position';
      spanId: string;
      accountId: string;
      reason: ExitReason;
      leftToSeq: number;
      releaseToSeq: number;
    }
  | {
      action: 'gate';
      spanId: string;
      fromSeq: number;
      toSeq: number;
      probability: number | null;
      threshold: number;
      passed: boolean;
    }
  | {
      action: 'extract';
      spanId: string;
      fromSeq: number;
      toSeq: number;
      beforeRows: number;
      afterRows: number;
      gate: number | null;
      answer: string;
      applied: AppliedOp[];
      rejected: RejectedLine[];
      attempts: OneShotAttemptRecord[];
    }
  | {
      action: 'extract_failed';
      spanId: string;
      fromSeq: number;
      toSeq: number;
      gate: number | null;
      kind: 'batch' | 'service';
      failures: number;
      attempts: OneShotAttemptRecord[];
    }
  | { action: 'batch_skipped'; spanId: string; fromSeq: number; toSeq: number; failures: number }
  | {
      action: 'age_skipped';
      spanId: string;
      fromSeq: number;
      toSeq: number;
      rows: number;
      maxAgeDays: number;
    }
  | {
      action: 'compact';
      before: number;
      target: number;
      answer: string | null;
      merged: Array<{ into: string; from: string[] }>;
      rejected: RejectedLine[];
      attempts: OneShotAttemptRecord[];
    }
  | { action: 'trim'; removed: string[]; reason: 'over_target' | 'merge_failed' }
  | {
      action: 'forget';
      memoryId: string;
      category: MemoryCategory;
      halfLifeDays: number;
      lastReviewedAt: number;
      forgetAt: number;
    }
  | {
      action: 'recall_tool';
      query: string;
      picked: string[];
      answer: string | null;
      attempts: OneShotAttemptRecord[];
    }
  | { action: 'remember'; memoryId: string; sourceMessageId: string }
  | {
      action: 'owner_create' | 'owner_edit' | 'owner_pin' | 'owner_unpin' | 'owner_delete';
      memoryId: string;
      before: string | null;
      after: string | null;
    };

/** Every memory id a log detail names, once each; feeds memory_log_entries. */
export function memoryIdsOf(detail: MemoryLogDetail): string[] {
  const ids: string[] = [];
  switch (detail.action) {
    case 'position':
    case 'gate':
    case 'extract_failed':
    case 'batch_skipped':
    case 'age_skipped':
      break;
    case 'extract':
      for (const op of detail.applied) {
        ids.push(op.memoryId);
        if (op.op === 'merge') ids.push(...op.fromIds);
      }
      break;
    case 'compact':
      for (const m of detail.merged) ids.push(m.into, ...m.from);
      break;
    case 'trim':
      ids.push(...detail.removed);
      break;
    case 'recall_tool':
      ids.push(...detail.picked);
      break;
    case 'forget':
    case 'remember':
    case 'owner_create':
    case 'owner_edit':
    case 'owner_pin':
    case 'owner_unpin':
    case 'owner_delete':
      ids.push(detail.memoryId);
      break;
  }
  return [...new Set(ids)];
}

// === API DTOs ===

export interface MemorySpanDto {
  id: string;
  accountId: string;
  accountName: string;
  open: boolean;
  /** The span's view has an entity, so its rows can be extracted. */
  hasEntity: boolean;
  startAfterSeq: number;
  extractedToSeq: number;
  releaseToSeq: number;
  /** Rows of the span above the cursor. */
  pendingRows: number;
  lastRunAt: number | null;
  nextAttemptAt: number | null;
  lastError: string | null;
}

export interface MemoryBookDto {
  groupId: string;
  groupName: string;
  personaId: string;
  personaName: string;
  chatType: ChatType;
  memoryEnabled: boolean;
  /**
   * An entity reads or extracts the book: one of the group's entities uses the persona, or a
   * listed span's view has one. False: no chat is connected, so nothing is extracted or recalled.
   */
  hasEntity: boolean;
  /**
   * The bot whose messages the book is made of: that of an entity of the group that uses the
   * persona, else of the newest listed span. null when there is neither.
   */
  account: { id: string; name: string } | null;
  /**
   * A usable memory_extract or main step on an entity that extracts the book: the group's entities that
   * use the persona and the entity of each listed span's view, which extracts a closed span
   * whatever persona it uses now. False when there is none.
   */
  extractConfigured: boolean;
  /** A usable memory_recall or main step on an entity of the group that uses the persona. */
  recallConfigured: boolean;
  /** Open spans and closed spans with rows left; finished closed spans are omitted. */
  spans: MemorySpanDto[];
  activeCount: number;
  keptCount: number;
  cap: number;
  running: boolean;
}

export interface MemoryEntryDto {
  id: string;
  category: MemoryCategory;
  content: string;
  about: {
    group: boolean;
    users: Array<{ userId: string; uid: string; name: string; nameAtWrite: string | null }>;
  };
  origin: MemoryOrigin;
  isKept: boolean;
  status: MemoryStatus;
  endReason: MemoryEndReason | null;
  /** null for kept entries. */
  clarity: number | null;
  /** null for kept entries. */
  forgetAt: number | null;
  halfLifeDays: number;
  lastReviewedAt: number;
  sourceLastMsgAt: number;
  reviewCount: number;
  sourceCount: number;
  endedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface MemoryEntryDetailDto extends MemoryEntryDto {
  /**
   * Oldest first, each rendered with the main-session serializer; xml is null for a message
   * whose account was deleted, which no chat view shows any more.
   */
  sources: Array<{ messageId: string; seq: number; xml: string | null }>;
  mergedFrom: MemoryEntryDto[];
}

export interface MemoryLogDto {
  id: string;
  status: MemoryLogStatus;
  createdAt: number;
  turnId: string | null;
  modelUsed: string | null;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  error: string | null;
  detail: MemoryLogDetail;
  /**
   * The entries a forget, recall, remember or owner log is about, with their current text, in
   * the detail's order; empty for the other actions.
   */
  entries: Array<{ id: string; content: string }>;
  /** The name of the account a position log names; null for other actions and a deleted account. */
  accountName: string | null;
}

export interface MemoryPersonDto {
  userId: string;
  uid: string;
  name: string;
}
