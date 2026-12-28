import type { MemoryBookDto, MemorySpanDto } from '@eku-pi/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useState } from 'react';
import { apiFetch } from '../../api/client.js';
import { Avatar, accountAvatar } from '../../components/Avatar.js';
import { Button } from '../../components/ui/button.js';
import { Frame } from '../../components/ui/page.js';
import { InlineBanner, Meter, StatusDot } from '../../components/ui/status.js';
import { HelpTip } from '../../components/ui/tip.js';
import { formatShortDateTime } from '../format.js';
import {
  BOOK_PROBLEM_TEXT,
  bookProblems,
  latestRunAt,
  nextRunHint,
  type RunHint,
} from './memory-view.js';

/** How far one account's messages have been worked through. */
function SpanStatus({ span }: { span: MemorySpanDto }) {
  const started = span.extractedToSeq > span.startAfterSeq;
  const facts: Array<[string, ReactNode]> = [
    ['已整理到', started ? `m${span.extractedToSeq}` : '—'],
    ['待整理', `${span.pendingRows} 条`],
    ['上次整理', span.lastRunAt === null ? '—' : formatShortDateTime(span.lastRunAt)],
  ];
  if (span.nextAttemptAt !== null) {
    facts.push(['下次重试', formatShortDateTime(span.nextAttemptAt)]);
  }
  return (
    <li className="py-4 last:pb-0 space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="inline-flex items-center gap-2 min-w-0">
          <Avatar src={accountAvatar(span.accountId)} name={span.accountName} />
          <span className="text-[13px] font-medium truncate">{span.accountName}</span>
        </span>
        {!span.open && <StatusDot tone="neutral" label="已结束" />}
        {!span.hasEntity && <StatusDot tone="warning" label="没有对话接入" />}
      </div>
      <dl className="space-y-1 text-[13px]">
        {facts.map(([label, value]) => (
          <div key={label} className="flex justify-between gap-3">
            <dt className="text-[var(--color-graphite)]">{label}</dt>
            <dd className="tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      {span.lastError !== null && (
        <InlineBanner tone="destructive" title="上次整理出错" detail={span.lastError} />
      )}
    </li>
  );
}

export function BookStatus({
  book,
  onRequested,
}: {
  book: MemoryBookDto;
  /** Keeps the book list polling until `until`. */
  onRequested: (until: number) => void;
}) {
  const qc = useQueryClient();
  const [hint, setHint] = useState<RunHint | null>(null);
  const runMut = useMutation({
    // The variable is the book's latest run time at the press, which the hint compares against.
    mutationFn: (_lastRunAt: number | null) =>
      apiFetch<{ queued: true }>(
        `/api/memory/books/${encodeURIComponent(book.groupId)}/${encodeURIComponent(book.personaId)}/run`,
        { method: 'POST' },
      ),
    onSuccess: (_, lastRunAt) => {
      const until = Date.now() + POLL_AFTER_RUN_MS;
      setHint({ until, seenRunning: false, lastRunAt });
      onRequested(until);
      void qc.invalidateQueries({ queryKey: ['memory-books'] });
      void qc.invalidateQueries({ queryKey: ['memory-logs'] });
    },
    onError: () => setHint(null),
  });

  // Each refresh of the book moves the hint on. While no run has been seen, a timer closes it
  // when the poll window ends, since the list may not refresh again after that.
  useEffect(() => {
    if (hint === null) return;
    const next = nextRunHint(hint, book, Date.now());
    if (next !== hint) {
      setHint(next);
      return;
    }
    if (hint.seenRunning) return;
    const timer = setTimeout(
      () => setHint((h) => (h === hint ? null : h)),
      hint.until - Date.now(),
    );
    return () => clearTimeout(timer);
  }, [hint, book]);

  const counted = book.activeCount - book.keptCount;
  return (
    <Frame
      title="整理状态"
      help="立即整理会马上把还没整理的消息交给整理模型，不再等消息积压或上下文压缩。最近的一些消息会先留着不整理。"
      action={
        <>
          {book.running && <StatusDot tone="info" label="整理中" />}
          <Button
            size="sm"
            variant="outline"
            disabled={!book.memoryEnabled || !book.extractConfigured || runMut.isPending}
            onClick={() => runMut.mutate(latestRunAt(book))}
          >
            {runMut.isPending ? '提交中…' : '立即整理'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {bookProblems(book).map((problem) => (
          <InlineBanner key={problem} tone="warning" {...BOOK_PROBLEM_TEXT[problem]} />
        ))}
        {runMut.isError && <InlineBanner tone="destructive" title={runMut.error.message} />}
        {hint !== null && <InlineBanner tone="success" title="已交给整理模型，整理完会自动刷新" />}

        <div>
          <p className="flex justify-between gap-3 pb-2 text-[13px]">
            <span className="inline-flex items-center gap-1 font-medium">
              记忆条目
              <HelpTip content="上限是这个记忆本最多保留多少条，置顶的不算。超过后先合并相近的条目，还多就按最早遗忘的顺序删。可以在「角色设定」的「记忆」里改。" />
            </span>
            <span className="tabular-nums text-[var(--color-graphite)]">
              {counted} / {book.cap}
            </span>
          </p>
          <Meter share={book.cap > 0 ? counted / book.cap : 0} />
          <p className="flex justify-between gap-3 pt-3 text-[13px]">
            <span className="font-medium">置顶</span>
            <span className="tabular-nums text-[var(--color-graphite)]">{book.keptCount} 条</span>
          </p>
        </div>

        {book.spans.length === 0 ? (
          <p className="pt-4 border-t border-[var(--color-hairline)] text-[13px] text-[var(--color-graphite)]">
            {book.memoryEnabled ? '还没有整理过这个聊天' : '记忆已关闭，现在的聊天不会整理'}
          </p>
        ) : (
          <ul className="border-t border-[var(--color-hairline)] divide-y divide-[var(--color-hairline)]">
            {book.spans.map((s) => (
              <SpanStatus key={s.id} span={s} />
            ))}
          </ul>
        )}
      </div>
    </Frame>
  );
}

/** How long the book list keeps polling after 立即整理, so a run that starts late is seen. */
export const POLL_AFTER_RUN_MS = 30_000;
