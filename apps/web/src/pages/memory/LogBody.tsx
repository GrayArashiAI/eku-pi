import {
  type AppliedOp,
  type MemoryLogDto,
  type OneShotAttemptRecord,
  REJECT_REASON_TEXT,
  type RejectedLine,
} from '@eku-pi/shared';
import { type ReactNode, useContext } from 'react';
import { ModelName } from '../../components/ModelName.js';
import { CodeValue, Num, StatusDot, Tag } from '../../components/ui/status.js';
import { formatDuration } from '../format.js';
import {
  ATTEMPT_STATUS_META,
  CATEGORY_TEXT,
  EXIT_REASON_TEXT,
  errorCategoryText,
  formatDateTime,
  formatHalfLife,
  LOG_ENTRY_CHARS,
  shortText,
} from './memory-view.js';
import { Block, OpenEntryContext, Stat } from './parts.js';

function Attempts({
  attempts,
  answer,
}: {
  attempts: OneShotAttemptRecord[];
  answer: string | null;
}) {
  if (attempts.length === 0) return null;
  return (
    <Block title="尝试">
      <ul className="divide-y divide-[var(--color-divider)]">
        {attempts.map((a, i) => {
          const meta = ATTEMPT_STATUS_META[a.status];
          return (
            <li
              // Attempts are a fixed list in order, and a step can repeat.
              key={i}
              className="py-1.5 space-y-1"
            >
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
                <ModelName providerId={a.providerId} modelId={a.modelId} />
                <span className="text-[var(--color-graphite)] tabular-nums">
                  {formatDuration(a.durationMs)}
                </span>
                <StatusDot tone={meta.tone} label={meta.label} />
                {a.category !== null && (
                  <span className="text-[var(--color-graphite)]">
                    {errorCategoryText(a.category)}
                  </span>
                )}
              </div>
              {a.error !== null && (
                <p className="text-[13px] text-[var(--color-destructive-fg)] break-words">
                  {a.error}
                </p>
              )}
              {a.answer !== null && a.answer !== answer && (
                <p className="text-[13px] whitespace-pre-wrap break-words">{a.answer}</p>
              )}
            </li>
          );
        })}
      </ul>
    </Block>
  );
}

function Rejected({ lines }: { lines: RejectedLine[] }) {
  if (lines.length === 0) return null;
  return (
    <Block title="未采用" count={lines.length}>
      <ul className="divide-y divide-[var(--color-divider)]">
        {lines.map((r, i) => (
          <li
            // Lines are the answer's own order, and a line can repeat.
            key={i}
            className="py-1.5 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1"
          >
            <span className="text-[13px] break-words min-w-0">{r.line}</span>
            <StatusDot tone="warning" label={REJECT_REASON_TEXT[r.reason]} />
          </li>
        ))}
      </ul>
    </Block>
  );
}

function Applied({ ops }: { ops: AppliedOp[] }) {
  if (ops.length === 0) return null;
  return (
    <Block title="写入" count={ops.length}>
      <ul className="divide-y divide-[var(--color-divider)]">
        {ops.map((op) => {
          const label =
            op.op === 'add'
              ? '新增'
              : op.op === 'rewrite'
                ? '改写'
                : op.op === 'merge'
                  ? `合并 ${op.fromIds.length} 条`
                  : '删除';
          const text = op.op === 'rewrite' ? op.after : op.content;
          return (
            <li key={`${op.op}-${op.memoryId}`} className="py-1.5 space-y-0.5">
              <p className="text-[13px] break-words">
                <span className="mr-1.5 align-[1px]">
                  <Tag>{label}</Tag>
                </span>
                <span className={op.op === 'delete' ? 'text-[var(--color-graphite)]' : ''}>
                  {text}
                </span>
              </p>
              {op.op === 'rewrite' && (
                <p className="text-[13px] text-[var(--color-graphite)] break-words">
                  原来：{op.before} · 半衰期 {formatHalfLife(op.halfLifeBefore)} →{' '}
                  {formatHalfLife(op.halfLifeAfter)} 天
                </p>
              )}
              {op.op !== 'delete' && op.ownerWordReplaced && (
                <p className="text-[13px] text-[var(--color-graphite)]">「主人」换成了名字</p>
              )}
            </li>
          );
        })}
      </ul>
    </Block>
  );
}

function TextBlock({ title, text }: { title: string; text: string }) {
  return (
    <Block title={title}>
      <p className="text-[13px] whitespace-pre-wrap break-words">{text}</p>
    </Block>
  );
}

function seqRange(fromSeq: number, toSeq: number): ReactNode {
  return (
    <Num>
      m{fromSeq}–m{toSeq}
    </Num>
  );
}

export function LogBody({ log }: { log: MemoryLogDto }) {
  const d = log.detail;
  switch (d.action) {
    case 'position':
      return (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
          <Stat label="原因">{EXIT_REASON_TEXT[d.reason]}</Stat>
          <Stat label="账号">
            {log.accountName ?? (
              <>
                <CodeValue className="break-all">{d.accountId}</CodeValue>
                <span className="block text-[12px] text-[var(--color-graphite)]">账号已删除</span>
              </>
            )}
          </Stat>
          <Stat label="报告的位置">
            <Num>m{d.leftToSeq}</Num>
          </Stat>
          <Stat label="可整理到">
            <Num>m{d.releaseToSeq}</Num>
          </Stat>
        </div>
      );
    case 'gate':
      return (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
          <Stat label="消息">{seqRange(d.fromSeq, d.toSeq)}</Stat>
          <Stat label="值得记的可能">
            <Num>{d.probability === null ? '—' : d.probability.toFixed(2)}</Num>
          </Stat>
          <Stat label="门槛">
            <Num>{d.threshold.toFixed(2)}</Num>
          </Stat>
          <Stat label="结果">{d.passed ? '交给整理模型' : '没过门槛，跳过这一批'}</Stat>
        </div>
      );
    case 'extract':
      return (
        <div className="space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <Stat label="消息">{seqRange(d.fromSeq, d.toSeq)}</Stat>
            <Stat label="前文 / 后文">
              <Num>
                {d.beforeRows} / {d.afterRows}
              </Num>{' '}
              条
            </Stat>
            <Stat label="值得记的可能">
              <Num>{d.gate === null ? '—' : d.gate.toFixed(2)}</Num>
            </Stat>
          </div>
          <Applied ops={d.applied} />
          <Rejected lines={d.rejected} />
          <TextBlock title="回答原文" text={d.answer} />
          <Attempts attempts={d.attempts} answer={d.answer} />
        </div>
      );
    case 'extract_failed':
      return (
        <div className="space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <Stat label="消息">{seqRange(d.fromSeq, d.toSeq)}</Stat>
            <Stat label="原因">{d.kind === 'service' ? '服务出错' : '这一批的回答不可用'}</Stat>
            <Stat label={d.kind === 'service' ? '连续失败' : '这一批失败'}>
              <Num>{d.failures}</Num> 次
            </Stat>
            <Stat label="值得记的可能">
              <Num>{d.gate === null ? '—' : d.gate.toFixed(2)}</Num>
            </Stat>
          </div>
          <Attempts attempts={d.attempts} answer={null} />
        </div>
      );
    case 'batch_skipped':
      return (
        <p className="text-[13px]">
          {seqRange(d.fromSeq, d.toSeq)} 失败了 <Num>{d.failures}</Num> 次，跳过这一批。
        </p>
      );
    case 'age_skipped':
      return (
        <p className="text-[13px]">
          {seqRange(d.fromSeq, d.toSeq)} 里有 <Num>{d.rows}</Num> 条超过 <Num>{d.maxAgeDays}</Num>{' '}
          天，不整理。
        </p>
      );
    case 'compact':
      return (
        <div className="space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <Stat label="合并前">
              <Num>{d.before}</Num> 条
            </Stat>
            <Stat label="目标">
              <Num>{d.target}</Num> 条
            </Stat>
            <Stat label="合并">
              <Num>{d.merged.length}</Num> 组
            </Stat>
          </div>
          <Rejected lines={d.rejected} />
          {d.answer !== null && <TextBlock title="回答原文" text={d.answer} />}
          <Attempts attempts={d.attempts} answer={d.answer} />
        </div>
      );
    case 'trim':
      return (
        <p className="text-[13px]">
          {d.reason === 'merge_failed'
            ? '合并请求失败，按最早遗忘的顺序删到上限：'
            : '合并后仍超过目标，按最早遗忘的顺序删减：'}
          <Num>{d.removed.length}</Num> 条。
        </p>
      );
    case 'forget':
      return (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
          <Stat label="分类">{CATEGORY_TEXT[d.category]}</Stat>
          <Stat label="半衰期">
            <Num>{formatHalfLife(d.halfLifeDays)}</Num> 天
          </Stat>
          <Stat label="上次复习">
            <span className="tabular-nums">{formatDateTime(d.lastReviewedAt)}</span>
          </Stat>
          <Stat label="遗忘时间">
            <span className="tabular-nums">{formatDateTime(d.forgetAt)}</span>
          </Stat>
        </div>
      );
    case 'recall_tool':
      return (
        <div className="space-y-3">
          <TextBlock title="角色想回忆的" text={d.query} />
          <p className="text-[13px]">
            想起 <Num>{d.picked.length}</Num> 条
          </p>
          {d.answer !== null && <TextBlock title="回答原文" text={d.answer} />}
          <Attempts attempts={d.attempts} answer={d.answer} />
        </div>
      );
    case 'remember':
      return (
        <p className="text-[13px]">
          来源消息 <CodeValue>{d.sourceMessageId}</CodeValue>
        </p>
      );
    case 'owner_create':
    case 'owner_edit':
    case 'owner_pin':
    case 'owner_unpin':
    case 'owner_delete':
      return d.before === null && d.after === null ? null : (
        <div className="space-y-3">
          {d.before !== null && <TextBlock title="原来" text={d.before} />}
          {d.after !== null && <TextBlock title="改成" text={d.after} />}
        </div>
      );
  }
}

/** A log row's entry, by the start of its text; a click opens the whole entry above the list. */
export function LogEntry({
  entry,
  opens,
}: {
  entry: MemoryLogDto['entries'][number];
  opens: boolean;
}) {
  const openEntry = useContext(OpenEntryContext);
  const text = shortText(entry.content, LOG_ENTRY_CHARS);
  if (!opens || openEntry === null) {
    return <span className="text-[13px] text-[var(--color-graphite)] break-words">{text}</span>;
  }
  return (
    <button
      type="button"
      title={entry.content}
      onClick={() => openEntry(entry.id)}
      className="text-left text-[13px] text-[var(--color-graphite)] hover:text-[var(--color-ink)] underline underline-offset-2 decoration-[var(--color-input-edge)] cursor-pointer break-words transition-colors duration-150"
    >
      {text}
    </button>
  );
}
