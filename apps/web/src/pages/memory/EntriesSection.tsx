import type {
  MemoryBookDto,
  MemoryCategory,
  MemoryEntryDetailDto,
  MemoryEntryDto,
  MemoryPersonDto,
  MemoryStatus,
} from '@eku-pi/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../../api/client.js';
import { RowMenu } from '../../components/RowMenu.js';
import { Button } from '../../components/ui/button.js';
import { Combobox } from '../../components/ui/combobox.js';
import { ConfirmDialog } from '../../components/ui/dialog.js';
import { SearchInput } from '../../components/ui/input.js';
import { Frame } from '../../components/ui/page.js';
import { FilterSelect, type SelectOption } from '../../components/ui/select.js';
import { EmptyState, InlineBanner, SkeletonRows } from '../../components/ui/status.js';
import { EntryBadges, EntryDetail, EntryMeta } from './EntryDetail.js';
import { EntryForm, withNamed } from './EntryForm.js';
import {
  ABOUT_ALL,
  aboutOf,
  CATEGORY_ORDER,
  CATEGORY_TEXT,
  draftOf,
  type EntryDraft,
  type EntryPatch,
  entryPatch,
  personLabel,
  resolveAboutFilter,
  STATUS_TEXT,
} from './memory-view.js';
import { groupLabelOf, invalidateMemory, LoadMore, type Page } from './parts.js';

const CATEGORY_FILTER_OPTIONS: SelectOption[] = [
  { value: 'all', label: '全部' },
  ...CATEGORY_ORDER.map((c) => ({ value: c, label: CATEGORY_TEXT[c] })),
];

const STATUS_OPTIONS: Array<SelectOption & { value: MemoryStatus }> = [
  { value: 'active', label: STATUS_TEXT.active },
  { value: 'forgotten', label: STATUS_TEXT.forgotten },
  { value: 'merged', label: STATUS_TEXT.merged },
  { value: 'deleted', label: STATUS_TEXT.deleted },
];

/**
 * An entry opened from a log. Each click makes a new object, so the page scrolls to the entry
 * again even when it is already open.
 */
export interface OpenedEntry {
  id: string;
}

function EntryRow({
  entry,
  book,
  people,
  groupLabel,
  expanded,
  editing,
  onToggle,
  onEdit,
  onEditDone,
}: {
  entry: MemoryEntryDto;
  book: MemoryBookDto;
  people: MemoryPersonDto[];
  groupLabel: string;
  expanded: boolean;
  editing: boolean;
  onToggle: () => void;
  onEdit: () => void;
  onEditDone: () => void;
}) {
  const qc = useQueryClient();
  const base = `/api/memory/entries/${encodeURIComponent(entry.id)}`;
  const editMut = useMutation({
    mutationFn: (patch: EntryPatch) =>
      apiFetch<MemoryEntryDto>(base, { method: 'PATCH', body: JSON.stringify(patch) }),
    onSuccess: () => invalidateMemory(qc),
  });
  const pinMut = useMutation({
    mutationFn: (pin: boolean) =>
      apiFetch<MemoryEntryDto>(`${base}/${pin ? 'pin' : 'unpin'}`, { method: 'POST' }),
    onSuccess: () => invalidateMemory(qc),
  });
  const deleteMut = useMutation({
    mutationFn: () => apiFetch<void>(base, { method: 'DELETE' }),
    onSuccess: () => invalidateMemory(qc),
    onSettled: () => setAsking(false),
  });
  const [asking, setAsking] = useState(false);
  const busy = editMut.isPending || pinMut.isPending || deleteMut.isPending;
  const active = entry.status === 'active';

  return (
    <li className="px-4 py-3">
      {editing ? (
        <EntryForm
          initial={draftOf(entry)}
          people={withNamed(people, entry)}
          groupLabel={groupLabel}
          submitLabel="保存"
          pending={editMut.isPending}
          error={editMut.isError ? editMut.error.message : null}
          isChanged={(d) => Object.keys(entryPatch(entry, d)).length > 0}
          onSubmit={(d) => editMut.mutate(entryPatch(entry, d), { onSuccess: onEditDone })}
          onCancel={() => {
            editMut.reset();
            onEditDone();
          }}
        />
      ) : (
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-[13px] leading-[21px] text-[var(--color-ink)] break-words">
              <EntryBadges entry={entry} />
              {entry.content}
            </p>
            <EntryMeta entry={entry} groupLabel={groupLabel} />
          </div>
          <RowMenu
            label="这条记忆"
            items={[
              { label: expanded ? '收起详情' : '详情', onSelect: onToggle },
              active && { label: '编辑', disabled: busy, onSelect: onEdit },
              active && {
                label: entry.isKept ? '取消置顶' : '置顶',
                disabled: busy,
                onSelect: () => pinMut.mutate(!entry.isKept),
              },
              active && { label: '删除…', disabled: busy, onSelect: () => setAsking(true) },
            ]}
          />
        </div>
      )}
      {pinMut.isError && (
        <div className="mt-2">
          <InlineBanner tone="destructive" title={pinMut.error.message} />
        </div>
      )}
      {deleteMut.isError && (
        <div className="mt-2">
          <InlineBanner tone="destructive" title={deleteMut.error.message} />
        </div>
      )}
      {expanded && <EntryDetail entry={entry} book={book} groupLabel={groupLabel} />}
      <ConfirmDialog
        open={asking}
        title="删除这条记忆？"
        description={entry.content}
        confirmLabel="删除"
        busy={deleteMut.isPending}
        onClose={() => setAsking(false)}
        onConfirm={() => deleteMut.mutate()}
      />
    </li>
  );
}

/**
 * An entry opened from a log row, whatever the filters, shown above them with its detail open:
 * the entry a log names may be forgotten, merged or deleted, or on a page not loaded yet.
 */
function OpenedEntryPanel({
  entryId,
  book,
  people,
  groupLabel,
  onClose,
}: {
  entryId: string;
  book: MemoryBookDto;
  people: MemoryPersonDto[];
  groupLabel: string;
  onClose: () => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const [editing, setEditing] = useState(false);
  const entryQ = useQuery({
    queryKey: ['memory-entry', entryId],
    queryFn: () =>
      apiFetch<MemoryEntryDetailDto>(`/api/memory/entries/${encodeURIComponent(entryId)}`),
  });

  return (
    <div className="rounded-[var(--radius-panel)] border border-[var(--color-hairline)] p-4 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <span className="text-[12px] font-medium text-[var(--color-graphite)]">从记录打开</span>
        <Button size="sm" variant="ghost" onClick={onClose}>
          关闭
        </Button>
      </div>
      {entryQ.isError ? (
        <InlineBanner tone="destructive" title="这条记忆加载失败" detail={entryQ.error.message} />
      ) : !entryQ.data ? (
        <SkeletonRows rows={1} />
      ) : (
        <ul>
          <EntryRow
            entry={entryQ.data}
            book={book}
            people={people}
            groupLabel={groupLabel}
            expanded={expanded}
            editing={editing}
            onToggle={() => setExpanded((v) => !v)}
            onEdit={() => setEditing(true)}
            onEditDone={() => setEditing(false)}
          />
        </ul>
      )}
    </div>
  );
}

export function EntriesSection({
  book,
  opened,
  onCloseOpened,
}: {
  book: MemoryBookDto;
  opened: OpenedEntry | null;
  onCloseOpened: () => void;
}) {
  const qc = useQueryClient();
  const groupLabel = groupLabelOf(book);
  const [status, setStatus] = useState<MemoryStatus>('active');
  const [category, setCategory] = useState<MemoryCategory | 'all'>('all');
  const [aboutText, setAboutText] = useState(ABOUT_ALL);
  const [searchDraft, setSearchDraft] = useState('');
  const [search, setSearch] = useState('');
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const openedRef = useRef<HTMLDivElement>(null);

  // Typing a search waits for a pause, so each keystroke does not start a request.
  useEffect(() => {
    const timer = setTimeout(() => setSearch(searchDraft), 300);
    return () => clearTimeout(timer);
  }, [searchDraft]);

  // The log row that asked for the entry is usually far below it.
  useEffect(() => {
    if (opened === null) return;
    openedRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [opened]);

  const peopleQ = useQuery({
    queryKey: ['memory-people', book.groupId],
    queryFn: () =>
      apiFetch<{ people: MemoryPersonDto[] }>(
        `/api/memory/people?groupId=${encodeURIComponent(book.groupId)}`,
      ),
  });
  const people = peopleQ.data?.people ?? [];

  const about = resolveAboutFilter(aboutText, people, groupLabel);
  const aboutKey = about === null ? null : about.kind === 'user' ? about.userId : about.kind;
  const aboutOptions = [ABOUT_ALL, groupLabel, ...people.map(personLabel)];

  const entriesQ = useInfiniteQuery({
    queryKey: ['memory-entries', book.groupId, book.personaId, status, category, aboutKey, search],
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({
        groupId: book.groupId,
        personaId: book.personaId,
        status,
      });
      if (category !== 'all') params.set('category', category);
      if (about?.kind === 'group') params.set('aboutGroup', 'true');
      if (about?.kind === 'user') params.set('aboutUserId', about.userId);
      if (search !== '') params.set('q', search);
      if (pageParam !== null) params.set('before', pageParam);
      return apiFetch<Page<MemoryEntryDto>>(`/api/memory/entries?${params.toString()}`);
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextBefore,
    enabled: about !== null,
  });
  const items = entriesQ.data?.pages.flatMap((p) => p.items) ?? [];
  const filtered = status !== 'active' || category !== 'all' || aboutKey !== 'all' || search !== '';

  const createMut = useMutation({
    mutationFn: (draft: EntryDraft) =>
      apiFetch<MemoryEntryDto>('/api/memory/entries', {
        method: 'POST',
        body: JSON.stringify({
          groupId: book.groupId,
          personaId: book.personaId,
          category: draft.category,
          content: draft.content,
          about: aboutOf(draft),
        }),
      }),
    onSuccess: () => invalidateMemory(qc),
  });

  // A new entry starts from the filters in use, which is usually what the owner is looking at.
  const newDraft: EntryDraft = {
    content: '',
    category: category === 'all' ? 'personal' : category,
    aboutGroup: about?.kind !== 'user',
    userIds: about?.kind === 'user' ? [about.userId] : [],
  };

  return (
    <Frame
      title="记忆条目"
      action={
        !adding && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              createMut.reset();
              setEditingId(null);
              setAdding(true);
            }}
          >
            <Plus className="w-3.5 h-3.5" strokeWidth={1.75} />
            添加条目
          </Button>
        )
      }
      toolbar={
        <div className="space-y-4">
          {opened !== null && (
            <div ref={openedRef}>
              <OpenedEntryPanel
                key={opened.id}
                entryId={opened.id}
                book={book}
                people={people}
                groupLabel={groupLabel}
                onClose={onCloseOpened}
              />
            </div>
          )}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <SearchInput
              className="w-full sm:w-52"
              aria-label="搜索内容"
              placeholder="搜索内容"
              maxLength={100}
              value={searchDraft}
              onChange={(e) => setSearchDraft(e.target.value)}
            />
            <FilterSelect
              label="分类"
              className="w-24"
              value={category}
              options={CATEGORY_FILTER_OPTIONS}
              onChange={(v) => setCategory(v as MemoryCategory | 'all')}
            />
            <FilterSelect
              label="状态"
              className="w-24"
              value={status}
              options={STATUS_OPTIONS}
              onChange={(v) => setStatus(v as MemoryStatus)}
            />
            <div className="flex items-center gap-2">
              <span className="text-[13px] text-[var(--color-graphite)] whitespace-nowrap">
                关于
              </span>
              <Combobox
                className="w-44"
                ariaLabel="关于"
                value={aboutText}
                options={aboutOptions}
                placeholder={ABOUT_ALL}
                emptyText="没有匹配的群友"
                toggleLabel="展开群友列表"
                onChange={setAboutText}
              />
            </div>
          </div>

          {adding && (
            <EntryForm
              initial={newDraft}
              people={people}
              groupLabel={groupLabel}
              submitLabel="添加"
              pending={createMut.isPending}
              error={createMut.isError ? createMut.error.message : null}
              isChanged={() => true}
              onSubmit={(d) => createMut.mutate(d, { onSuccess: () => setAdding(false) })}
              onCancel={() => setAdding(false)}
            />
          )}
        </div>
      }
      body={about !== null && items.length > 0 ? 'list' : 'card'}
    >
      {about === null ? (
        <EmptyState
          title="没有找到这个人"
          description={`从列表里选一位群友，或者选「${ABOUT_ALL}」。`}
        />
      ) : entriesQ.isError ? (
        <InlineBanner tone="destructive" title="记忆条目加载失败" detail={entriesQ.error.message} />
      ) : entriesQ.isLoading ? (
        <SkeletonRows rows={4} />
      ) : items.length === 0 ? (
        <EmptyState
          title={filtered ? '没有符合筛选的记忆' : '这个聊天还没有记忆'}
          description={
            filtered
              ? '换个筛选条件试试。'
              : '整理模型从聊天里记下的事会出现在这里，也可以手动添加。'
          }
        />
      ) : (
        <>
          <ul className="divide-y divide-[var(--color-divider)]">
            {items.map((entry) => (
              <EntryRow
                key={entry.id}
                entry={entry}
                book={book}
                people={people}
                groupLabel={groupLabel}
                expanded={openId === entry.id}
                editing={editingId === entry.id}
                onToggle={() => setOpenId(openId === entry.id ? null : entry.id)}
                onEdit={() => {
                  setAdding(false);
                  setEditingId(entry.id);
                }}
                onEditDone={() => setEditingId((id) => (id === entry.id ? null : id))}
              />
            ))}
          </ul>
          <LoadMore
            hasNext={entriesQ.hasNextPage}
            fetching={entriesQ.isFetchingNextPage}
            onLoad={() => void entriesQ.fetchNextPage()}
          />
        </>
      )}
    </Frame>
  );
}
