import type { TranscriptHit, TranscriptHitPlace, TranscriptSearchPage } from '@eku-pi/shared';
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { type ChangeEvent, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../../api/client.js';
import { Avatar } from '../../components/Avatar.js';
import { Button } from '../../components/ui/button.js';
import { Select } from '../../components/ui/select.js';
import { EmptyState, InlineBanner, SkeletonRows } from '../../components/ui/status.js';
import { formatListTime } from '../format.js';
import type { Conversation } from './ConversationList.js';
import { excerptOf } from './text.js';

const TYPING_PAUSE_MS = 250;

/** `text` follows the field when the typing pauses, and leaves out what an input method is at. */
export function useSearchText() {
  const [draft, setDraft] = useState('');
  const [composing, setComposing] = useState(false);
  const [text, setText] = useState('');
  useEffect(() => {
    if (composing) return;
    const typed = draft.trim();
    // Without anything to look for, the list is back at once.
    const timer = setTimeout(() => setText(typed), typed === '' ? 0 : TYPING_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [draft, composing]);
  return {
    text,
    inputProps: {
      value: draft,
      onChange: (event: ChangeEvent<HTMLInputElement>) => setDraft(event.target.value),
      onCompositionStart: () => setComposing(true),
      onCompositionEnd: () => setComposing(false),
    },
  };
}

/** The found message that was opened last. */
interface Picked {
  id: string;
  /** What the page shows for it, in the form that `onOpen` takes; null until that is known. */
  target: string | null;
  problem: string;
}

/** The messages that say `text`, newest first, in the place of the list of chats. */
export function SearchResults({
  text,
  conversations,
  opened,
  onOpen,
}: {
  text: string;
  conversations: readonly Conversation[];
  /** What the page shows. */
  opened: string | undefined;
  onOpen: (target: string) => void;
}) {
  const [chat, setChat] = useState('');
  const resultsQ = useInfiniteQuery({
    queryKey: ['transcript-search', text, chat],
    queryFn: async ({ pageParam }) => {
      const params = new URLSearchParams({ q: text });
      if (chat !== '') params.set('entityId', chat);
      if (pageParam !== null) params.set('before', String(pageParam));
      const page = await apiFetch<TranscriptSearchPage>(`/api/transcript/search?${params}`);
      return { ...page, text, chat };
    },
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.cursor,
    placeholderData: keepPreviousData,
  });
  const hits = resultsQ.data?.pages.flatMap((p) => p.hits) ?? [];
  // Until the new results are in, the ones before stand there as they were.
  const shown = resultsQ.data?.pages[0] ?? { text, chat };

  const [picked, setPicked] = useState<Picked | null>(null);
  /** The last one asked for; an answer for another one comes too late. */
  const asked = useRef<string>(undefined);
  useEffect(
    () => () => {
      asked.current = undefined;
    },
    [],
  );
  const open = async (hit: TranscriptHit) => {
    asked.current = hit.id;
    setPicked({ id: hit.id, target: null, problem: '' });
    try {
      const place = await apiFetch<TranscriptHitPlace>(
        `/api/transcript/search/${encodeURIComponent(hit.id)}`,
      );
      if (asked.current !== hit.id) return;
      const { turnId, messageId } = place;
      const target =
        turnId === null ? hit.entityId : messageId === null ? turnId : `${turnId}/${messageId}`;
      const isMissing = turnId !== null && messageId === null;
      setPicked({
        id: hit.id,
        target,
        problem: isMissing ? '对话记录里没有这条消息，打开的是它之后的一轮' : '',
      });
      onOpen(target);
    } catch (err) {
      if (asked.current !== hit.id) return;
      setPicked({
        id: hit.id,
        target: null,
        problem: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const now = Date.now();
  return (
    <>
      {conversations.length > 1 && (
        <div className="shrink-0 px-3 pt-1 pb-1">
          <Select
            size="sm"
            ariaLabel="搜索范围"
            value={chat}
            options={[
              { value: '', label: '全部对话' },
              ...conversations.map((c) => ({ value: c.entityId, label: c.name })),
            ]}
            onChange={setChat}
          />
        </div>
      )}
      <div
        // Other results start at their top.
        key={`${shown.chat} ${shown.text}`}
        className={`flex-1 min-h-0 overflow-y-auto p-2 transition-opacity duration-100 ${
          resultsQ.isPlaceholderData ? 'opacity-60' : ''
        }`}
      >
        {resultsQ.isPending ? (
          <SkeletonRows rows={5} />
        ) : hits.length === 0 ? (
          !resultsQ.isError && <EmptyState title="没有找到相关的消息" />
        ) : (
          <ul className="space-y-px">
            {hits.map((hit) => {
              const conversation = conversations.find((c) => c.entityId === hit.entityId);
              const own = picked?.id === hit.id ? picked : null;
              return (
                conversation && (
                  <li key={hit.id}>
                    <Hit
                      hit={hit}
                      text={shown.text}
                      conversation={conversation}
                      now={now}
                      isOpened={own !== null && (own.target === null || own.target === opened)}
                      problem={own?.problem ?? ''}
                      onOpen={() => void open(hit)}
                    />
                  </li>
                )
              );
            })}
          </ul>
        )}
        {resultsQ.isError ? (
          <InlineBanner
            tone="destructive"
            title="搜索失败"
            detail={resultsQ.error.message}
            action={
              <Button
                onClick={() =>
                  void (resultsQ.isFetchNextPageError
                    ? resultsQ.fetchNextPage()
                    : resultsQ.refetch())
                }
              >
                重试
              </Button>
            }
          />
        ) : (
          resultsQ.hasNextPage && (
            <Button
              size="sm"
              variant="ghost"
              className="w-full mt-1"
              disabled={resultsQ.isFetchingNextPage}
              onClick={() => void resultsQ.fetchNextPage()}
            >
              {resultsQ.isFetchingNextPage ? '加载中…' : '加载更多'}
            </Button>
          )
        )}
      </div>
    </>
  );
}

function Hit({
  hit,
  text,
  conversation,
  now,
  isOpened,
  problem,
  onOpen,
}: {
  hit: TranscriptHit;
  /** What it was found by. */
  text: string;
  conversation: Conversation;
  now: number;
  isOpened: boolean;
  problem: string;
  onOpen: () => void;
}) {
  const { before, match, after } = excerptOf(hit.text, text);
  return (
    <button
      type="button"
      aria-current={isOpened ? 'true' : undefined}
      onClick={onOpen}
      className={`w-full flex items-start gap-2.5 px-2.5 py-2 rounded-[var(--radius-control)] text-left transition-colors duration-100 cursor-pointer ${
        isOpened ? 'bg-[var(--color-veil-hover)]' : 'hover:bg-[var(--color-veil)]'
      }`}
    >
      <Avatar src={conversation.avatar} name={conversation.name} size={32} />
      <span className="flex-1 min-w-0">
        <span className="flex items-center gap-1.5">
          <span className="min-w-0 truncate font-medium">{conversation.name}</span>
          <span className="ml-auto shrink-0 text-[12px] tabular-nums text-[var(--color-faint)]">
            {formatListTime(hit.at, now)}
          </span>
        </span>
        <span className="line-clamp-2 break-words text-[12px] leading-5 text-[var(--color-graphite)]">
          <span className="inline-block max-w-[8em] truncate align-bottom">
            {hit.authorName ?? conversation.botName}
          </span>
          ：{before}
          <mark className="bg-transparent font-medium text-[var(--color-ink)]">{match}</mark>
          {after}
        </span>
        <span role="status" className="block text-[12px] text-[var(--color-faint)]">
          {problem}
        </span>
      </span>
    </button>
  );
}
