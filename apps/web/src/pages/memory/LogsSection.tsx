import type { MemoryBookDto, MemoryLogAction, MemoryLogDto } from '@eku-pi/shared';
import {
  type InfiniteData,
  type UseInfiniteQueryResult,
  useInfiniteQuery,
} from '@tanstack/react-query';
import { Fragment, useState } from 'react';
import { apiFetch } from '../../api/client.js';
import { RecordedModel } from '../../components/ModelName.js';
import { Frame, TableBox } from '../../components/ui/page.js';
import { FilterSelect, type SelectOption } from '../../components/ui/select.js';
import { Num, SkeletonRows, StatusDot } from '../../components/ui/status.js';
import { hashOf } from '../../nav.js';
import { formatDuration, formatShortDateTime } from '../format.js';
import { LogBody, LogEntry } from './LogBody.js';
import {
  hasLogDetail,
  LOG_ACTION_TEXT,
  LOG_STATUS_META,
  logSummary,
  logTitle,
} from './memory-view.js';
import { LoadMore, type Page } from './parts.js';

type LogsQuery = UseInfiniteQueryResult<InfiniteData<Page<MemoryLogDto>>, Error>;

const ACTION_OPTIONS: SelectOption[] = [
  { value: 'all', label: '全部' },
  ...(Object.keys(LOG_ACTION_TEXT) as MemoryLogAction[]).map((a) => ({
    value: a,
    label: LOG_ACTION_TEXT[a],
  })),
];

export function useMemoryLogs(
  book: MemoryBookDto,
  filter: { action: MemoryLogAction | null; memoryId: string | null; limit: number | null },
): LogsQuery {
  return useInfiniteQuery({
    queryKey: [
      'memory-logs',
      book.groupId,
      book.personaId,
      filter.action,
      filter.memoryId,
      filter.limit,
    ],
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ groupId: book.groupId, personaId: book.personaId });
      if (filter.action !== null) params.set('action', filter.action);
      if (filter.memoryId !== null) params.set('memoryId', filter.memoryId);
      if (filter.limit !== null) params.set('limit', String(filter.limit));
      if (pageParam !== null) params.set('before', pageParam);
      return apiFetch<Page<MemoryLogDto>>(`/api/memory/logs?${params.toString()}`);
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextBefore,
  });
}

function LogsTable({ logs, shownEntryId }: { logs: MemoryLogDto[]; shownEntryId: string | null }) {
  const [open, setOpen] = useState<string | null>(null);
  const num = 'tabular-nums whitespace-nowrap align-top';
  return (
    <table className="data-table">
      <thead>
        <tr>
          <th>时间</th>
          <th>操作</th>
          <th>结果</th>
          <th>内容</th>
          <th>模型</th>
          <th>耗时</th>
        </tr>
      </thead>
      <tbody>
        {logs.map((log) => {
          const expandable = hasLogDetail(log);
          const expanded = expandable && open === log.id;
          const status = LOG_STATUS_META[log.status];
          return (
            <Fragment key={log.id}>
              <tr className={expanded ? '[&>td]:border-b-0' : undefined}>
                <td className="align-top">
                  {expandable ? (
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() => setOpen(expanded ? null : log.id)}
                      className="text-left cursor-pointer group"
                    >
                      <span className="block text-[13px] tabular-nums text-[var(--color-ink)] group-hover:underline underline-offset-2 decoration-[var(--color-input-edge)] whitespace-nowrap">
                        {formatShortDateTime(log.createdAt)}
                      </span>
                      <span className="block text-[12px] text-[var(--color-graphite)]">
                        {expanded ? '收起' : '展开'}
                      </span>
                    </button>
                  ) : (
                    <span className="block text-[13px] tabular-nums text-[var(--color-ink)] whitespace-nowrap">
                      {formatShortDateTime(log.createdAt)}
                    </span>
                  )}
                </td>
                <td className="whitespace-nowrap align-top">{logTitle(log)}</td>
                <td className="align-top">
                  <StatusDot tone={status.tone} label={status.label} />
                </td>
                <td className="align-top min-w-[180px]">
                  {logSummary(log)}
                  {log.entries.length > 0 && (
                    <ul className="mt-1 space-y-0.5">
                      {log.entries.map((e) => (
                        <li key={e.id}>
                          <LogEntry entry={e} opens={e.id !== shownEntryId} />
                        </li>
                      ))}
                    </ul>
                  )}
                </td>
                <td className={num}>
                  {log.modelUsed === null ? '—' : <RecordedModel step={log.modelUsed} />}
                </td>
                <td className={num}>
                  {log.modelUsed === null && log.durationMs === 0
                    ? '—'
                    : formatDuration(log.durationMs)}
                </td>
              </tr>
              {expanded && (
                <tr>
                  <td colSpan={6} className="pt-0">
                    <div className="rounded-[var(--radius-control)] border border-[var(--color-hairline)] bg-[var(--color-canvas)] p-3 space-y-3">
                      {(log.inputTokens > 0 || log.outputTokens > 0 || log.turnId !== null) && (
                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-[var(--color-graphite)]">
                          {(log.inputTokens > 0 || log.outputTokens > 0) && (
                            <span>
                              Token（入 / 出）{' '}
                              <Num>
                                {log.inputTokens} / {log.outputTokens}
                              </Num>
                            </span>
                          )}
                          {log.turnId !== null && (
                            <a
                              href={hashOf({ page: 'turns', target: log.turnId })}
                              className="text-[var(--color-ink)] underline underline-offset-2 decoration-[var(--color-input-edge)] hover:decoration-[var(--color-ink)]"
                            >
                              对话记录
                            </a>
                          )}
                        </div>
                      )}
                      {log.error !== null && (
                        <p className="text-[13px] text-[var(--color-destructive-fg)] break-words">
                          {log.error}
                        </p>
                      )}
                      <LogBody log={log} />
                    </div>
                  </td>
                </tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}

export function LogsList({
  query,
  emptyText,
  nested,
  shownEntryId,
}: {
  query: LogsQuery;
  emptyText: string;
  /** Inside an entry's detail, where the table needs its own container. */
  nested: boolean;
  /** The entry whose detail holds the list; its text in a row opens nothing. */
  shownEntryId: string | null;
}) {
  const logs = query.data?.pages.flatMap((p) => p.items) ?? [];
  if (query.isError) {
    return <p className="text-[13px] text-[var(--color-destructive-fg)]">{query.error.message}</p>;
  }
  if (query.isLoading) return <SkeletonRows rows={3} />;
  if (logs.length === 0) {
    return <p className="text-[13px] text-[var(--color-graphite)]">{emptyText}</p>;
  }
  return (
    <>
      {nested ? (
        <TableBox>
          <LogsTable logs={logs} shownEntryId={shownEntryId} />
        </TableBox>
      ) : (
        <LogsTable logs={logs} shownEntryId={shownEntryId} />
      )}
      <LoadMore
        hasNext={query.hasNextPage}
        fetching={query.isFetchingNextPage}
        onLoad={() => void query.fetchNextPage()}
      />
    </>
  );
}

export function LogsSection({ book }: { book: MemoryBookDto }) {
  const [action, setAction] = useState<MemoryLogAction | 'all'>('all');
  const logsQ = useMemoryLogs(book, {
    action: action === 'all' ? null : action,
    memoryId: null,
    limit: null,
  });
  return (
    <Frame
      title="整理记录"
      help="整理、合并、遗忘、回忆和管理员的修改都记在这里，最新的在前。"
      action={
        <FilterSelect
          label="类型"
          className="w-36"
          value={action}
          options={ACTION_OPTIONS}
          onChange={(v) => setAction(v as MemoryLogAction | 'all')}
        />
      }
      body={(logsQ.data?.pages[0]?.items.length ?? 0) > 0 ? 'table' : 'card'}
    >
      <LogsList
        query={logsQ}
        emptyText={action === 'all' ? '还没有记录' : '没有这类记录'}
        nested={false}
        shownEntryId={null}
      />
    </Frame>
  );
}
