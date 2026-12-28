import fs from 'node:fs';
import path from 'node:path';
import {
  type AppliedOp,
  MEMORY_CATEGORIES,
  MEMORY_CATEGORY_TOKENS,
  type MemoryCategory,
  type MemoryEndReason,
  type MemoryTuning,
  type ModelFallbackStep,
  memoryEndReasonSchema,
  modelGroupRolesSchema,
  type PersonaMemoryConfig,
  parsePersonaCapabilities,
  parsePersonaMemoryConfig,
  REJECT_REASON_TEXT,
  type RejectedLine,
} from '@eku-pi/shared';
import { and, asc, eq, gte, lte, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { AlertRepository } from '../db/alerts.js';
import { type DatabaseHandle, openDatabase, openExistingDatabase } from '../db/database.js';
import { EntityRepository } from '../db/entities.js';
import { MessageRepository, viewOf } from '../db/messages.js';
import * as schema from '../db/schema.js';
import { JudgmentInputBuilder } from '../judgment/input.js';
import { visualMatchConfig } from '../media/visual-match.js';
import { type BatchReport, MemoryExtractor, type RunReport } from '../memory/extractor.js';
import { seqBelowNewest } from '../memory/positions.js';
import { MemoryRepository, type MemorySpanRow } from '../memory/repository.js';
import { categoryOf, type MemoryBookKey, type MemoryEntryRow } from '../memory/types.js';
import { MessageViewBuilder } from '../messages/message-view.js';
import type { OneShotAttempt, OneShotLlm } from '../pi/one-shot.js';
import type { DecisionClient } from '../providers/decision/types.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { type Clock, RealClock } from '../util/clock.js';
import { copyRows, removeDatabaseFiles } from './clone.js';
import { DRYRUN_PLAN } from './dryrun-tables.js';

/** The model clients of a dry run. */
export interface DryrunModels {
  oneShot: OneShotLlm;
  /** null: no batch is gated. */
  decision: DecisionClient | null;
}

/**
 * Builds the model clients over the clone, so their usage rows and alerts never reach the
 * source, on the run's clock.
 */
export type DryrunModelFactory = (clone: DatabaseHandle, clock: Clock) => DryrunModels;

export interface DryrunOptions {
  /** The live database. Opened read-only and never written. */
  sourcePath: string;
  /** Where the clone is built; must not exist. Deleted afterwards unless keepDb. */
  clonePath: string;
  logger: Logger;
  groupId: string;
  personaId: string;
  /** Batches the run may send; null: settings.memory.maxBatchesPerRun, as in production. */
  maxBatches: number | null;
  /** Ask the decision model whether a batch is worth extracting, as production does. */
  gate: boolean;
  /** Compact the book after its batches even when it is within its cap. */
  compact: boolean;
  /** Replaces the memory_extract steps of every model group; null keeps them. */
  steps: readonly ModelFallbackStep[] | null;
  keepDb: boolean;
  /** Memory numbers of a test, over the persona's own. */
  memoryTuning?: MemoryTuning;
  /** The time the run reads; request timeouts run in real time. */
  now: () => number;
  models: DryrunModelFactory;
}

/** An applied line of an extraction answer, with the entry text it replaced. */
export type DryrunOp =
  | { op: 'add'; memoryId: string; after: string; ownerWordReplaced: boolean }
  | { op: 'rewrite'; memoryId: string; before: string; after: string; ownerWordReplaced: boolean }
  | {
      op: 'merge';
      memoryId: string;
      before: DryrunText[];
      after: string;
      ownerWordReplaced: boolean;
    }
  | { op: 'delete'; memoryId: string; before: string };

export interface DryrunText {
  memoryId: string;
  content: string;
}

export interface DryrunBatch {
  spanId: string;
  fromSeq: number;
  toSeq: number;
  status: BatchReport['status'];
  /** The gate's probability; null when the batch was not gated. */
  gate: number | null;
  answer: string | null;
  ops: DryrunOp[];
  rejected: RejectedLine[];
  attempts: OneShotAttempt[];
  error: string | null;
}

export interface DryrunCompaction {
  /** Active entries outside the kept ones when it started. */
  before: number;
  target: number;
  failed: boolean;
  answer: string | null;
  /** Each merge's parts; what they became is in the book diff. */
  merged: Array<{ memoryId: string; from: DryrunText[] }>;
  trimmed: DryrunText[];
  rejected: RejectedLine[];
  attempts: OneShotAttempt[];
}

/** After the run: active, or why the entry ended. */
export type DryrunEntryState = 'active' | MemoryEndReason;

export interface DryrunEntry {
  memoryId: string;
  category: MemoryCategory;
  content: string;
  state: DryrunEntryState;
}

/**
 * What the run did to the book, from its entries before and after. Every entry the run created
 * is added or merged, every entry it ended is deleted, forgotten, trimmed or a merge part, so an
 * entry can show in two lists (added, then trimmed).
 */
export interface DryrunDiff {
  added: DryrunEntry[];
  /** Entries active before the run whose text, category or about changed. */
  rewritten: Array<{
    memoryId: string;
    category: MemoryCategory;
    before: string;
    after: string;
    state: DryrunEntryState;
  }>;
  merged: Array<DryrunEntry & { from: DryrunText[] }>;
  deleted: DryrunEntry[];
  forgotten: DryrunEntry[];
  trimmed: DryrunEntry[];
}

export interface DryrunReport {
  book: MemoryBookKey & { personaName: string };
  stoppedBy: RunReport['stoppedBy'];
  batches: DryrunBatch[];
  compactions: DryrunCompaction[];
  idleSpans: RunReport['idleSpans'];
  diff: DryrunDiff;
  /** Alerts the run raised, in order. */
  alerts: Array<{ code: string; title: string }>;
}

/** Real timers, so request timeouts fire, with the time the run reads taken from `now`. */
class DryrunClock extends RealClock {
  constructor(private readonly read: () => number) {
    super();
  }

  override now(): number {
    return this.read();
  }
}

function validate(o: DryrunOptions): void {
  if (o.maxBatches !== null && (!Number.isSafeInteger(o.maxBatches) || o.maxBatches < 0)) {
    throw new Error(`maxBatches must be a non-negative integer, got ${o.maxBatches}`);
  }
  if (o.steps !== null && o.steps.length === 0) throw new Error('steps must not be empty');
  if (path.resolve(o.sourcePath) === path.resolve(o.clonePath)) {
    throw new Error('The clone path is the source database');
  }
  if (fs.existsSync(o.clonePath)) throw new Error(`The clone path ${o.clonePath} already exists`);
}

/**
 * The rows a run of the book reads: per span, the before-context of its next batch and every row
 * above it up to the span's end (the view's newest for the open span), plus the rows those quote,
 * which the message view renders inside the quoting row.
 */
function bookRowPks(
  source: DatabaseHandle,
  spans: readonly MemorySpanRow[],
  contextBefore: number,
): number[] {
  const messages = new MessageRepository(source);
  const m = schema.messages;
  const pks = new Set<number>();
  const quoted = new Set<string>();
  for (const span of spans) {
    const view = viewOf(span);
    const cursor = span.extractedToSeq;
    const below =
      contextBefore === 0 ? cursor + 1 : (messages.seqBefore(view, cursor + 1, contextBefore) ?? 0);
    const rows = source.db
      .select({ pk: m.pk, ref: m.refMessageId })
      .from(m)
      .where(
        and(
          eq(m.groupId, view.groupId),
          eq(m.accountId, view.accountId),
          gte(m.seq, Math.max(below, span.startAfterSeq + 1)),
          span.endSeq === null ? undefined : lte(m.seq, span.endSeq),
        ),
      )
      .all();
    for (const row of rows) {
      pks.add(row.pk);
      if (row.ref !== null) quoted.add(row.ref);
    }
  }
  if (quoted.size > 0) {
    const refs = JSON.stringify([...quoted]);
    for (const row of source.db
      .select({ pk: m.pk })
      .from(m)
      .where(sql`${m.id} IN (SELECT value FROM json_each(${refs}))`)
      .all()) {
      pks.add(row.pk);
    }
  }
  return [...pks].sort((a, b) => a - b);
}

/**
 * Copies the book into the clone (dryrun-tables.ts). Everything is read in one transaction, so a
 * live server writing meanwhile cannot leave the spans, entries and rows out of step.
 */
function prepareClone(source: DatabaseHandle, clone: DatabaseHandle, o: DryrunOptions) {
  return source.sqlite.transaction(() => {
    const persona = source.db
      .select()
      .from(schema.personas)
      .where(eq(schema.personas.id, o.personaId))
      .get();
    if (!persona) throw new Error(`Unknown persona ${o.personaId}`);
    const group = source.db
      .select({ id: schema.groups.id })
      .from(schema.groups)
      .where(eq(schema.groups.id, o.groupId))
      .get();
    if (!group) throw new Error(`Unknown group ${o.groupId}`);
    // The extractor ends a run of such a book at once, having read nothing.
    if (!parsePersonaCapabilities(persona.capabilitiesJson).memoryEnabled) {
      throw new Error(`Persona ${persona.name} has long-term memory off`);
    }
    const key: MemoryBookKey = { groupId: o.groupId, personaId: o.personaId };
    const spans = new MemoryRepository(source).listSpans(key);
    if (spans.length === 0) {
      throw new Error(`Persona ${persona.name} has no span in group ${o.groupId}: nothing to read`);
    }
    const cfg = parsePersonaMemoryConfig(persona.memoryConfigJson, o.memoryTuning);
    const rows = JSON.stringify(bookRowPks(source, spans, cfg.extractContextBefore));
    const book = {
      sql: '"group_id" = ? AND "persona_id" = ?',
      params: [key.groupId, key.personaId],
    };

    clone.sqlite.transaction(() => {
      // Checked when the copy commits, so the filtered tables need no particular order.
      clone.sqlite.pragma('defer_foreign_keys = ON');
      for (const table of DRYRUN_PLAN.whole) copyRows(source.sqlite, clone.sqlite, table, null);
      copyRows(source.sqlite, clone.sqlite, schema.memorySpans, book);
      copyRows(source.sqlite, clone.sqlite, schema.memories, book);
      copyRows(source.sqlite, clone.sqlite, schema.messages, {
        sql: '"pk" IN (SELECT value FROM json_each(?))',
        params: [rows],
      });
      copyRows(source.sqlite, clone.sqlite, schema.messageMedia, {
        sql: '"message_id" IN (SELECT "id" FROM "messages" WHERE "pk" IN (SELECT value FROM json_each(?)))',
        params: [rows],
      });
    })();
    return { key, personaName: persona.name, cfg };
  })();
}

/** Every model group's memory_extract steps become `steps`: extraction and merges use them. */
function replaceExtractSteps(
  clone: DatabaseHandle,
  steps: readonly ModelFallbackStep[],
  now: number,
): void {
  for (const group of clone.db.select().from(schema.modelGroups).all()) {
    const roles = modelGroupRolesSchema.parse(JSON.parse(group.rolesJson));
    clone.db
      .update(schema.modelGroups)
      .set({ rolesJson: JSON.stringify({ ...roles, memory_extract: [...steps] }), updatedAt: now })
      .where(eq(schema.modelGroups.id, group.id))
      .run();
  }
}

/**
 * Readies the book's spans in the clone. Every span's retry state is cleared, so the batch at each
 * cursor is sent now as a first attempt: the live server's failures neither hold it back until
 * their retry time nor count toward skipping it, which would keep a run with another model from
 * trying it. Every open span is released as 立即整理 does, below the newest rows of its view, which
 * can still be in the persona's context.
 */
function prepareSpans(
  clone: DatabaseHandle,
  key: MemoryBookKey,
  cfg: PersonaMemoryConfig,
  now: number,
): void {
  const repo = new MemoryRepository(clone);
  const messages = new MessageRepository(clone);
  const entities = new EntityRepository(clone);
  clone.db.transaction(
    (tx) => {
      for (const span of repo.listSpans(key)) {
        repo.setRunState(
          tx,
          span.id,
          { batchFailures: 0, failureStreak: 0, nextAttemptAt: null, lastError: null },
          now,
        );
        if (span.endSeq !== null) continue;
        const view = viewOf(span);
        const toSeq = seqBelowNewest(messages, view, cfg.keepRecentUnextracted);
        const raised = repo.raiseRelease(tx, span.id, toSeq, now);
        if (raised.releaseToSeq <= span.releaseToSeq) continue;
        repo.insertLog(tx, {
          key,
          entityId: entities.findByView(span.accountId, span.groupId)?.id ?? null,
          detail: {
            action: 'position',
            spanId: span.id,
            accountId: span.accountId,
            reason: 'manual',
            leftToSeq: messages.maxSeqInView(view),
            releaseToSeq: raised.releaseToSeq,
          },
          now,
        });
      }
    },
    { behavior: 'immediate' },
  );
}

/** Every entry of the book, whatever its status. */
function bookEntries(clone: DatabaseHandle, key: MemoryBookKey): MemoryEntryRow[] {
  return clone.db
    .select()
    .from(schema.memories)
    .where(
      and(eq(schema.memories.groupId, key.groupId), eq(schema.memories.personaId, key.personaId)),
    )
    .all();
}

/** Notebook order: category, then the newest source, then text. */
function inBookOrder(rows: readonly MemoryEntryRow[]): MemoryEntryRow[] {
  const rank = (row: MemoryEntryRow) => MEMORY_CATEGORIES.indexOf(categoryOf(row));
  return [...rows].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      a.sourceLastMsgAt - b.sourceLastMsgAt ||
      (a.content < b.content ? -1 : a.content > b.content ? 1 : 0) ||
      (a.id < b.id ? -1 : 1),
  );
}

function stateOf(row: MemoryEntryRow): DryrunEntryState {
  return row.status === 'active' ? 'active' : memoryEndReasonSchema.parse(row.endReason);
}

function textChanged(before: MemoryEntryRow, after: MemoryEntryRow): boolean {
  return (
    before.content !== after.content ||
    before.category !== after.category ||
    before.aboutGroup !== after.aboutGroup ||
    before.aboutUserIdsJson !== after.aboutUserIdsJson
  );
}

function bookDiff(
  start: ReadonlyMap<string, MemoryEntryRow>,
  end: readonly MemoryEntryRow[],
): DryrunDiff {
  const parts = new Map<string, MemoryEntryRow[]>();
  for (const row of end) {
    if (row.mergedIntoId === null) continue;
    const list = parts.get(row.mergedIntoId);
    if (list) list.push(row);
    else parts.set(row.mergedIntoId, [row]);
  }
  const diff: DryrunDiff = {
    added: [],
    rewritten: [],
    merged: [],
    deleted: [],
    forgotten: [],
    trimmed: [],
  };
  for (const row of inBookOrder(end)) {
    const before = start.get(row.id);
    // Ended before the run: nothing changes an ended entry.
    if (before && before.status !== 'active') continue;
    const state = stateOf(row);
    const entry: DryrunEntry = {
      memoryId: row.id,
      category: categoryOf(row),
      content: row.content,
      state,
    };
    if (!before) {
      const from = parts.get(row.id);
      if (from) {
        diff.merged.push({
          ...entry,
          from: inBookOrder(from).map((p) => ({ memoryId: p.id, content: p.content })),
        });
      } else {
        diff.added.push(entry);
      }
    } else if (textChanged(before, row)) {
      diff.rewritten.push({
        memoryId: row.id,
        category: categoryOf(row),
        before: before.content,
        after: row.content,
        state,
      });
    }
    if (state === 'model_delete') diff.deleted.push(entry);
    else if (state === 'faded') diff.forgotten.push(entry);
    else if (state === 'trimmed') diff.trimmed.push(entry);
    else if (state === 'owner_delete') {
      throw new Error(`Entry ${row.id} was deleted by the owner during a dry run`);
    }
  }
  return diff;
}

function buildReport(
  clone: DatabaseHandle,
  book: { key: MemoryBookKey; personaName: string },
  start: ReadonlyMap<string, MemoryEntryRow>,
  run: RunReport,
): DryrunReport {
  const repo = new MemoryRepository(clone);
  const text = (memoryId: string): DryrunText => {
    const row = repo.get(memoryId);
    if (!row) throw new Error(`Entry ${memoryId} of the run is missing`);
    return { memoryId, content: row.content };
  };
  const opOf = (op: AppliedOp): DryrunOp => {
    switch (op.op) {
      case 'add':
        return {
          op: 'add',
          memoryId: op.memoryId,
          after: op.content,
          ownerWordReplaced: op.ownerWordReplaced,
        };
      case 'rewrite':
        return {
          op: 'rewrite',
          memoryId: op.memoryId,
          before: op.before,
          after: op.after,
          ownerWordReplaced: op.ownerWordReplaced,
        };
      case 'merge':
        // Merged parts are never written again, so they still read as the model saw them.
        return {
          op: 'merge',
          memoryId: op.memoryId,
          before: op.fromIds.map(text),
          after: op.content,
          ownerWordReplaced: op.ownerWordReplaced,
        };
      case 'delete':
        return { op: 'delete', memoryId: op.memoryId, before: op.content };
    }
  };
  return {
    book: { ...book.key, personaName: book.personaName },
    stoppedBy: run.stoppedBy,
    batches: run.batches.map((b) => ({
      spanId: b.spanId,
      fromSeq: b.fromSeq,
      toSeq: b.toSeq,
      status: b.status,
      gate: b.gate,
      answer: b.answer,
      ops: b.applied.map(opOf),
      rejected: b.rejected,
      attempts: b.attempts,
      error: b.error,
    })),
    compactions: run.compactions.map((c) => ({
      before: c.before,
      target: c.target,
      failed: c.failed,
      answer: c.answer,
      merged: c.merged.map((m) => ({ memoryId: m.into, from: m.from.map(text) })),
      trimmed: c.trimmed.map(text),
      rejected: c.rejected,
      attempts: c.attempts,
    })),
    idleSpans: run.idleSpans,
    diff: bookDiff(start, bookEntries(clone, book.key)),
    alerts: clone.db
      .select({ code: schema.alerts.code, title: schema.alerts.title })
      .from(schema.alerts)
      .orderBy(asc(schema.alerts.createdAt))
      .all(),
  };
}

async function runOnClone(
  clone: DatabaseHandle,
  book: { key: MemoryBookKey; personaName: string; cfg: PersonaMemoryConfig },
  o: DryrunOptions,
): Promise<DryrunReport> {
  const clock = new DryrunClock(o.now);
  if (o.steps !== null) replaceExtractSteps(clone, o.steps, clock.now());
  prepareSpans(clone, book.key, book.cfg, clock.now());
  const settings = new AppSettingsService(clone, clock);
  const models = o.models(clone, clock);
  const repo = new MemoryRepository(clone);
  const entities = new EntityRepository(clone);
  const configured = repo.listSpans(book.key).some((span) => {
    const entity = entities.findByView(span.accountId, span.groupId);
    return (
      entity !== undefined && models.oneShot.isConfigured(entity.modelGroupId, 'memory_extract')
    );
  });
  if (!configured) throw new Error('No chat of the book has a usable memory_extract step');

  const start = new Map(bookEntries(clone, book.key).map((e) => [e.id, e]));
  const viewBuilder = new MessageViewBuilder(clone, {
    visualMatch: () => visualMatchConfig(settings.get().media),
  });
  const extractor = new MemoryExtractor({
    handle: clone,
    settings,
    clock,
    logger: o.logger,
    alerts: new AlertRepository(clone),
    oneShot: models.oneShot,
    decision: models.decision,
    inputBuilder: new JudgmentInputBuilder(viewBuilder),
    viewBuilder,
    memoryTuning: o.memoryTuning,
    repo,
  });
  const run = await extractor.run(
    book.key,
    {
      maxBatches: o.maxBatches ?? settings.get().memory.maxBatchesPerRun,
      gate: o.gate,
      forceCompact: o.compact,
    },
    new AbortController().signal,
  );
  return buildReport(clone, book, start, run);
}

/**
 * Runs the production extractor over one book on a clone of the source database, with every open
 * span released as 立即整理 does and no span's retry state carried over, and reports each batch and
 * what the book would become. The source is never written; the model requests are real.
 */
export async function runMemoryDryrun(o: DryrunOptions): Promise<DryrunReport> {
  validate(o);
  // A second connection rather than ATTACH: better-sqlite3 takes no URI filename there, so the
  // source could not be attached read-only.
  const source = openExistingDatabase(o.sourcePath, { readonly: true });
  let clone: DatabaseHandle | null = null;
  try {
    clone = openDatabase(o.clonePath);
    const book = prepareClone(source, clone, o);
    return await runOnClone(clone, book, o);
  } finally {
    clone?.close();
    source.close();
    if (!o.keepDb) removeDatabaseFiles(o.clonePath);
  }
}

const BATCH_STATUS_TEXT: Readonly<Record<BatchReport['status'], string>> = {
  applied: '已整理',
  nothing: '没有要记的',
  gated_out: '没过值得记的门槛',
  batch_failed: '这批失败了，稍后重试',
  skipped: '这批多次失败，跳过了',
  failed: '模型服务出错，整理停止',
  age_skipped: '太旧，跳过了',
};

const STOPPED_TEXT: Readonly<Record<RunReport['stoppedBy'], string>> = {
  done: '能整理的都整理完了',
  waiting: '剩下的在等重试，或者暂时没法整理',
  limit: '到了批数上限，还有没整理的',
  failed: '模型服务出错，整理停止了',
  aborted: '整理中止了',
  disabled: '记忆已关闭',
};

const IDLE_TEXT: Readonly<Record<RunReport['idleSpans'][number]['reason'], string>> = {
  no_entity: '没有对话接入',
  unconfigured: '没有可用的记忆整理模型',
};

const ATTEMPT_TEXT: Readonly<Record<OneShotAttempt['status'], string>> = {
  ok: '成功',
  bad_answer: '答案不可用',
  error: '出错',
};

const LATER_TEXT: Readonly<Record<DryrunEntryState, string>> = {
  active: '',
  merged: '（之后被合并）',
  faded: '（之后遗忘了）',
  trimmed: '（之后被删减）',
  model_delete: '（之后被删除）',
  owner_delete: '（之后被主人删除）',
};

function indented(text: string, prefix: string): string[] {
  return text.split('\n').map((line) => `${prefix}${line}`);
}

function answerLines(answer: string | null): string[] {
  return answer === null ? [] : ['  回答：', ...indented(answer, '    ')];
}

function rejectedLines(rejected: readonly RejectedLine[]): string[] {
  return rejected.map((r) => `  未收（${REJECT_REASON_TEXT[r.reason]}）：${r.line}`);
}

/** Attempts that did not answer, with the rejected answers. */
function attemptLines(attempts: readonly OneShotAttempt[]): string[] {
  return attempts.flatMap((a) => {
    if (a.status === 'ok') return [];
    const head = `  ${a.providerId}/${a.modelId} ${ATTEMPT_TEXT[a.status]}${a.category === null ? '' : `（${a.category}）`}${a.error === null ? '' : `：${a.error}`}`;
    return a.answer === null ? [head] : [head, ...indented(a.answer, '    ')];
  });
}

function opLine(op: DryrunOp): string {
  const replaced = op.op !== 'delete' && op.ownerWordReplaced ? '（「主人」换成了名字）' : '';
  switch (op.op) {
    case 'add':
      return `  新增 ${op.after}${replaced}`;
    case 'rewrite':
      return `  改写 ${op.before} → ${op.after}${replaced}`;
    case 'merge':
      return `  合并 ${op.before.map((p) => p.content).join(' ＋ ')} → ${op.after}${replaced}`;
    case 'delete':
      return `  删除 ${op.before}`;
  }
}

function batchLines(b: DryrunBatch, n: number): string[] {
  const gate = b.gate === null ? '' : `，值得记 ${b.gate.toFixed(2)}`;
  return [
    `第 ${n} 批 m${b.fromSeq}–m${b.toSeq}：${BATCH_STATUS_TEXT[b.status]}${gate}`,
    ...answerLines(b.answer),
    ...b.ops.map(opLine),
    ...rejectedLines(b.rejected),
    ...attemptLines(b.attempts),
    ...(b.error === null ? [] : [`  出错：${b.error}`]),
  ];
}

function compactionLines(c: DryrunCompaction): string[] {
  const result = c.failed
    ? `合并请求失败，只删到了上限，删减 ${c.trimmed.length} 条`
    : `合并 ${c.merged.length} 组，删减 ${c.trimmed.length} 条`;
  return [
    `合并压缩：${c.before} 条，目标 ${c.target} 条；${result}`,
    ...answerLines(c.answer),
    ...rejectedLines(c.rejected),
    ...attemptLines(c.attempts),
  ];
}

function entryText(e: { category: MemoryCategory; content: string }): string {
  return `[${MEMORY_CATEGORY_TOKENS[e.category]}] ${e.content}`;
}

function diffLines(d: DryrunDiff): string[] {
  return [
    `记忆本变化：新增 ${d.added.length} 条，改写 ${d.rewritten.length} 条，合并成 ${d.merged.length} 条，删除 ${d.deleted.length} 条，遗忘 ${d.forgotten.length} 条，删减 ${d.trimmed.length} 条`,
    ...d.added.map((e) => `  新增 ${entryText(e)}${LATER_TEXT[e.state]}`),
    ...d.rewritten.map(
      (e) =>
        `  改写 [${MEMORY_CATEGORY_TOKENS[e.category]}] ${e.before} → ${e.after}${LATER_TEXT[e.state]}`,
    ),
    ...d.merged.map(
      (e) =>
        `  合并 ${entryText(e)}${LATER_TEXT[e.state]} ← ${e.from.map((p) => p.content).join(' ＋ ')}`,
    ),
    ...d.deleted.map((e) => `  删除 ${entryText(e)}`),
    ...d.forgotten.map((e) => `  遗忘 ${entryText(e)}`),
    ...d.trimmed.map((e) => `  删减 ${entryText(e)}`),
  ];
}

/** The report for the terminal. */
export function formatDryrunReport(report: DryrunReport): string {
  const { book } = report;
  return [
    `${book.personaName}在群 ${book.groupId} 的记忆本（试跑）`,
    ...report.batches.flatMap((b, i) => batchLines(b, i + 1)),
    ...report.compactions.flatMap(compactionLines),
    ...diffLines(report.diff),
    ...report.idleSpans.map((s) => `没有整理的段 ${s.spanId}：${IDLE_TEXT[s.reason]}`),
    ...report.alerts.map((a) => `告警 ${a.code}：${a.title}`),
    `结束：${STOPPED_TEXT[report.stoppedBy]}`,
  ].join('\n');
}

/** The report as JSON lines: each batch, each compaction, then the book. */
export function dryrunJsonLines(report: DryrunReport): string[] {
  return [
    ...report.batches.map((b, i) => JSON.stringify({ kind: 'batch', batch: i + 1, ...b })),
    ...report.compactions.map((c, i) =>
      JSON.stringify({ kind: 'compaction', compaction: i + 1, ...c }),
    ),
    JSON.stringify({
      kind: 'book',
      book: report.book,
      stoppedBy: report.stoppedBy,
      idleSpans: report.idleSpans,
      alerts: report.alerts,
      diff: report.diff,
    }),
  ];
}
