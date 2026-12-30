import type { MediaDetailDto, MediaListResponse, MediaSummaryDto } from '@eku-pi/shared';
import {
  type InfiniteData,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { type ReactNode, useEffect, useReducer, useState } from 'react';
import { apiFetch } from '../../api/client.js';
import { DetailPane, useDetailPager, useDetailPane } from '../../components/DetailPane.js';
import { neighbours } from '../../components/detail-pane.js';
import { Button, RefreshButton } from '../../components/ui/button.js';
import { SearchInput } from '../../components/ui/input.js';
import { Frame, PageHeader } from '../../components/ui/page.js';
import { FilterSelect, type SelectOption } from '../../components/ui/select.js';
import {
  EmptyState,
  InlineBanner,
  Meter,
  SkeletonRows,
  StatusDot,
} from '../../components/ui/status.js';
import { formatBytes } from '../format.js';
import { DetailView } from './MediaDetail.js';
import { ListRow } from './MediaList.js';
import {
  type CachedFilter,
  INITIAL_MEDIA_VIEW,
  type KindFilter,
  type MediaFilters,
  mediaListCount,
  mediaViewReducer,
  type StateFilter,
} from './media-view.js';

const KIND_OPTIONS: Array<SelectOption & { value: KindFilter }> = [
  { value: 'all', label: '全部' },
  { value: 'image', label: '图片' },
  { value: 'gif', label: '动图' },
  { value: 'video', label: '视频' },
];

const STATE_OPTIONS: Array<SelectOption & { value: StateFilter }> = [
  { value: 'all', label: '全部' },
  { value: 'manual', label: '描述' },
  { value: 'auto', label: 'AI 描述' },
  { value: 'pending', label: '还没描述' },
  { value: 'failed', label: '描述失败' },
];

const CACHED_OPTIONS: Array<SelectOption & { value: CachedFilter }> = [
  { value: 'all', label: '全部' },
  { value: 'yes', label: '文件还在' },
  { value: 'no', label: '文件已清理' },
];

function StatCard({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="h-full min-w-0 px-4 py-3 rounded-[var(--radius-panel)] bg-[var(--color-layer)] border border-[var(--color-hairline)]">
      <div className="text-[12px] text-[var(--color-graphite)]">{label}</div>
      {children}
    </div>
  );
}

function SummaryCards({ summary: s }: { summary: MediaSummaryDto }) {
  const figure = 'pt-0.5 text-[20px] leading-7 font-medium tracking-[-0.02em]';
  return (
    <div className="grid grid-cols-2 lg:grid-cols-[2fr_1fr_1fr_1fr] gap-3">
      <div className="max-lg:col-span-2">
        <StatCard label="缓存">
          <p className="flex flex-wrap items-baseline justify-between gap-x-3">
            <span className={figure}>{formatBytes(s.cacheBytes)}</span>
            <span className="text-[12px] text-[var(--color-graphite)] tabular-nums">
              上限 {formatBytes(s.cacheMaxBytes)}，正在使用 {formatBytes(s.pinnedBytes)}
            </span>
          </p>
          <div className="pt-1 pb-0.5">
            <Meter share={s.cacheMaxBytes > 0 ? s.cacheBytes / s.cacheMaxBytes : 0} />
          </div>
        </StatCard>
      </div>
      <StatCard label="今天 AI 描述的图片">
        <p className={figure}>{s.today.pictures}</p>
      </StatCard>
      <StatCard label="今天 AI 描述的视频">
        <p className={figure}>{s.today.videos}</p>
      </StatCard>
      <div className="max-lg:col-span-2">
        <StatCard label="视频处理（ffmpeg）">
          <p className="pt-1.5">
            {s.ffmpegAvailable ? (
              <StatusDot tone="success" label="可用" />
            ) : (
              <StatusDot tone="warning" label="没有安装" />
            )}
          </p>
        </StatCard>
      </div>
    </div>
  );
}

const detailQuery = (contentId: string) => ({
  queryKey: ['media', contentId],
  queryFn: () => apiFetch<MediaDetailDto>(`/api/media/${contentId}`),
});

/** `target`: the item to open with, from its address. */
export function MediaPage({ target }: { target?: string }) {
  const qc = useQueryClient();
  const [view, dispatch] = useReducer(mediaViewReducer, {
    ...INITIAL_MEDIA_VIEW,
    selectedId: target ?? null,
  });
  const { kind, state, cached, search } = view.filters;
  const [searchDraft, setSearchDraft] = useState('');
  const filter = (filters: Partial<MediaFilters>) => dispatch({ type: 'filter', filters });
  const pane = useDetailPane({ startsOpen: target !== undefined });
  const select = (contentId: string) => {
    dispatch({ type: 'select', contentId });
    pane.show();
  };

  // Typing a search waits for a pause, so each keystroke does not start a request.
  useEffect(() => {
    const timer = setTimeout(
      () => dispatch({ type: 'filter', filters: { search: searchDraft } }),
      300,
    );
    return () => clearTimeout(timer);
  }, [searchDraft]);

  const listKey = ['media-list', kind, state, cached, search];
  const listQ = useInfiniteQuery({
    queryKey: listKey,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams();
      if (kind !== 'all') params.set('kind', kind);
      if (state !== 'all') params.set('state', state);
      if (cached !== 'all') params.set('cached', cached);
      if (search !== '') params.set('q', search);
      if (pageParam !== null) params.set('cursor', pageParam);
      const query = params.toString();
      return apiFetch<MediaListResponse>(query === '' ? '/api/media' : `/api/media?${query}`);
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
  });
  const items = listQ.data?.pages.flatMap((p) => p.items) ?? [];
  const summary = listQ.data?.pages[0]?.summary;
  // Beside the list there is always an item to show; the sheet opens for a picked one only.
  const activeId = view.selectedId ?? (pane.isBeside ? (items[0]?.contentId ?? null) : null);
  /** The first item is open without having been picked, and another may come before it. */
  const keepOpen = () => {
    if (view.selectedId === null) dispatch({ type: 'select', contentId: activeId });
  };
  const filtered = kind !== 'all' || state !== 'all' || cached !== 'all' || search !== '';

  const detailQ = useQuery({ ...detailQuery(activeId ?? ''), enabled: activeId !== null });
  const pager = useDetailPager({
    pane,
    items,
    itemId: activeId,
    idOf: (item) => item.contentId,
    open: (item) => select(item.contentId),
    warm: (item) => void qc.prefetchQuery(detailQuery(item.contentId)),
    list: listQ,
  });

  /** The item after it opens in its place, so that several can be deleted in a row. */
  const leave = (contentId: string) => {
    const index = items.findIndex((item) => item.contentId === contentId);
    const { previous, next } = neighbours(items, index, -1);
    const instead = next ?? previous;
    if (instead !== null) {
      select(instead.contentId);
    } else {
      dispatch({ type: 'select', contentId: null });
      if (pane.isOpen) pane.close();
    }
    qc.setQueryData<InfiniteData<MediaListResponse>>(listKey, (list) =>
      list === undefined
        ? list
        : {
            ...list,
            pages: list.pages.map((page) => ({
              ...page,
              items: page.items.filter((item) => item.contentId !== contentId),
            })),
          },
    );
    qc.removeQueries({ queryKey: ['media', contentId] });
    void qc.invalidateQueries({ queryKey: ['media-list'] });
    // Near copies may have shown its description.
    void qc.invalidateQueries({ queryKey: ['media'] });
  };

  const unconfigured = summary ? summary.entities - summary.describeConfiguredEntities : 0;

  return (
    <div className="page-stack">
      <PageHeader
        title="媒体库"
        description="收到的图片、动图、视频和它们的描述。给模型看时依次用描述、表情包说明、AI 描述。"
        actions={
          <RefreshButton
            busy={listQ.isFetching}
            onClick={() => {
              void qc.invalidateQueries({ queryKey: ['media-list'] });
              void qc.invalidateQueries({ queryKey: ['media'] });
            }}
          />
        }
      />

      {listQ.isError && (
        <InlineBanner tone="destructive" title="媒体库加载失败" detail={listQ.error.message} />
      )}

      {summary && (
        <>
          {unconfigured > 0 && (
            <InlineBanner
              tone="warning"
              title={`有 ${unconfigured} 个对话接入用的模型组合里没有能看图的模型，这些对话里的图片不会有 AI 描述。`}
              detail="可以在模型组合的「看图理解」里选一个。主对话模型能看图时，也可以在「服务与密钥」里把它的「默认看图方式」改成「按需看原图」。"
            />
          )}
          <SummaryCards summary={summary} />
        </>
      )}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <SearchInput
          className="w-full sm:w-64"
          aria-label="搜索描述或图上文字"
          placeholder="搜索描述或图上文字"
          maxLength={100}
          value={searchDraft}
          onChange={(e) => setSearchDraft(e.target.value)}
        />
        <FilterSelect
          label="种类"
          className="w-24"
          value={kind}
          options={KIND_OPTIONS}
          onChange={(v) => filter({ kind: v as KindFilter })}
        />
        <FilterSelect
          label="描述"
          className="w-28"
          value={state}
          options={STATE_OPTIONS}
          onChange={(v) => filter({ state: v as StateFilter })}
        />
        <FilterSelect
          label="文件"
          className="w-24"
          value={cached}
          options={CACHED_OPTIONS}
          onChange={(v) => filter({ cached: v as CachedFilter })}
        />
      </div>

      {listQ.isLoading ? (
        <Frame>
          <SkeletonRows rows={5} />
        </Frame>
      ) : items.length === 0 ? (
        !listQ.isError && (
          <Frame>
            <EmptyState
              title={filtered ? '没有符合筛选的媒体' : '还没有收到图片或视频'}
              description={filtered ? '换个筛选条件试试。' : undefined}
            />
          </Frame>
        )
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          <Frame
            title="媒体"
            count={mediaListCount(items.length, listQ.hasNextPage)}
            className="lg:col-span-5 lg:sticky lg:top-6"
            body="list"
          >
            <div className="lg:max-h-[calc(100dvh-15rem)] lg:overflow-y-auto">
              <div className="divide-y divide-[var(--color-divider)]">
                {items.map((item) => (
                  <ListRow
                    key={item.contentId}
                    item={item}
                    selected={item.contentId === activeId}
                    onSelect={() => select(item.contentId)}
                  />
                ))}
              </div>
              {listQ.hasNextPage && (
                <div className="p-3 border-t border-[var(--color-hairline)]">
                  <Button
                    size="sm"
                    variant="ghost"
                    className="w-full"
                    disabled={listQ.isFetchingNextPage}
                    onClick={() => void listQ.fetchNextPage()}
                  >
                    {listQ.isFetchingNextPage ? '加载中…' : '加载更多'}
                  </Button>
                </div>
              )}
            </div>
          </Frame>

          <DetailPane pane={pane} pager={pager} className="lg:col-span-7 space-y-5">
            {detailQ.isError ? (
              <Frame>
                <InlineBanner
                  tone="destructive"
                  title="这项媒体加载失败"
                  detail={detailQ.error.message}
                />
              </Frame>
            ) : detailQ.data ? (
              <DetailView
                key={detailQ.data.contentId}
                detail={detailQ.data}
                onSelect={select}
                onEdit={keepOpen}
                onDeleted={leave}
              />
            ) : (
              <Frame>
                <SkeletonRows rows={4} />
              </Frame>
            )}
          </DetailPane>
        </div>
      )}
    </div>
  );
}
