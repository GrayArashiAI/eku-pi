import type { MemoryBookDto } from '@eku-pi/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../../api/client.js';
import { RefreshButton } from '../../components/ui/button.js';
import { Frame, PageHeader } from '../../components/ui/page.js';
import { FilterSelect, type SelectOption } from '../../components/ui/select.js';
import { EmptyState, InlineBanner, SkeletonRows } from '../../components/ui/status.js';
import { BookStatus } from './BookStatus.js';
import { EntriesSection, type OpenedEntry } from './EntriesSection.js';
import { LogsSection } from './LogsSection.js';
import { defaultBook } from './memory-view.js';
import { invalidateMemory, OpenEntryContext } from './parts.js';

function bookKey(b: MemoryBookDto): string {
  return `${b.groupId}|${b.personaId}`;
}

/** Changes whenever a run, a forget sweep or an edit moved the book. */
function progressOf(b: MemoryBookDto): string {
  const spans = b.spans.map((s) => `${s.id}:${s.extractedToSeq}:${s.releaseToSeq}`).join(',');
  return `${b.running}|${b.activeCount}|${b.keptCount}|${spans}`;
}
const POLL_INTERVAL_MS = 3_000;

/** One book's sections; an entry opened from a log belongs to the book it was opened in. */
function BookView({
  book,
  onRequested,
}: {
  book: MemoryBookDto;
  onRequested: (until: number) => void;
}) {
  const [opened, setOpened] = useState<OpenedEntry | null>(null);
  const openEntry = useCallback((id: string) => setOpened({ id }), []);
  return (
    <OpenEntryContext.Provider value={openEntry}>
      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_304px] gap-x-10 gap-y-11 items-start">
        <div className="min-w-0 xl:col-start-2 xl:row-start-1">
          <BookStatus book={book} onRequested={onRequested} />
        </div>
        <div className="min-w-0 space-y-11 xl:row-start-1">
          <EntriesSection book={book} opened={opened} onCloseOpened={() => setOpened(null)} />
          <LogsSection book={book} />
        </div>
      </div>
    </OpenEntryContext.Provider>
  );
}

export function MemoryPage() {
  const qc = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);
  const pollUntil = useRef(0);

  const booksQ = useQuery({
    queryKey: ['memory-books'],
    queryFn: () => apiFetch<{ books: MemoryBookDto[] }>('/api/memory/books'),
    refetchInterval: (query) =>
      query.state.data?.books.some((b) => b.running) || Date.now() < pollUntil.current
        ? POLL_INTERVAL_MS
        : false,
  });
  const books = booksQ.data?.books ?? [];
  const book = books.find((b) => bookKey(b) === selected) ?? defaultBook(books);

  const key = book ? bookKey(book) : null;
  // The default is chosen by entry count, which changes while the page is open; the book on
  // screen stays until the owner picks another.
  useEffect(() => {
    if (key !== null) setSelected(key);
  }, [key]);

  // The lists follow the book: a run, a forget sweep or an edit elsewhere changes its progress.
  const progress = book ? progressOf(book) : null;
  const seen = useRef<{ key: string; progress: string } | null>(null);
  useEffect(() => {
    const previous = seen.current;
    seen.current = key === null || progress === null ? null : { key, progress };
    if (previous !== null && previous.key === key && previous.progress !== progress) {
      void qc.invalidateQueries({ queryKey: ['memory-entries'] });
      void qc.invalidateQueries({ queryKey: ['memory-entry'] });
      void qc.invalidateQueries({ queryKey: ['memory-logs'] });
    }
  }, [key, progress, qc]);

  const bookOptions: SelectOption[] = books.map((b) => ({
    value: bookKey(b),
    label: `${b.groupName} · ${b.personaName}`,
    hint: b.activeCount > 0 ? `${b.activeCount} 条记忆` : '还没有记忆',
  }));

  return (
    <div className="page-stack">
      <PageHeader
        title="记忆"
        description="角色从聊天里整理出来的记忆。手动添加或置顶的条目不会遗忘，也不会被整理模型改动。"
        actions={
          <>
            {book && (
              <FilterSelect
                label="记忆本"
                className="w-64"
                value={bookKey(book)}
                options={bookOptions}
                onChange={setSelected}
              />
            )}
            <RefreshButton
              busy={booksQ.isFetching}
              onClick={() => {
                invalidateMemory(qc);
                void qc.invalidateQueries({ queryKey: ['memory-people'] });
              }}
            />
          </>
        }
      />

      {booksQ.isError && (
        <InlineBanner tone="destructive" title="记忆本加载失败" detail={booksQ.error.message} />
      )}

      {booksQ.isLoading ? (
        <SkeletonRows rows={4} />
      ) : !book ? (
        !booksQ.isError && (
          <Frame>
            <EmptyState
              title="还没有记忆本"
              description="对话接入绑定角色后，每个聊天和角色会有一本自己的记忆本。"
            />
          </Frame>
        )
      ) : (
        <BookView
          key={key}
          book={book}
          onRequested={(until) => {
            pollUntil.current = until;
          }}
        />
      )}
    </div>
  );
}
