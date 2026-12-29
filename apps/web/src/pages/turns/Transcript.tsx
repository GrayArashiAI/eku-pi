import type {
  OwnerMessage,
  TranscriptLive,
  TranscriptMessagePlace,
  TranscriptPage,
} from '@eku-pi/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { ArrowDown } from 'lucide-react';
import {
  Fragment,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ApiError, apiFetch } from '../../api/client.js';
import { FOLD_MS, mark, prefersStill } from '../../components/fold.js';
import { Button } from '../../components/ui/button.js';
import { EmptyState, InlineBanner, SkeletonRows } from '../../components/ui/status.js';
import { formatDay } from '../format.js';
import { parseBatch } from './chat-batch.js';
import { GLIDE_MS, glide, placesOf } from './glide.js';
import { QueuedInput } from './InputBlock.js';
import { JumpContext, type Jumps, placeOf, QUEUE, type Reveal } from './jump.js';
import {
  type Arrivals,
  ArrivalsContext,
  type ChatEnd,
  ChatEndContext,
  joinLive,
  newestSteps,
} from './live.js';
import { MediaContext } from './media.js';
import { PendingOwnerMessage } from './OwnerMessages.js';
import { JudgmentsContext } from './ReasonLine.js';
import { SendApprovalBlock } from './SendApproval.js';
import { TurnBlock } from './TurnBlock.js';

/** This close to the end, the view follows what comes in. */
const FOLLOW_PX = 48;
/** The end itself, for a view that measures in fractions of a pixel. */
const AT_END_PX = 2;
/** Older and newer turns load this far ahead of the edge. */
const LOAD_AHEAD_PX = 1200;
/** What came in while the page was hidden is all drawn this long after it shows again. */
const CATCH_UP_MS = 300;

const COLUMN = 'w-full max-w-[1080px] mx-auto';

/** A chat from its newest turn back, or the part of it around one turn. */
export type TranscriptTarget = { entityId: string } | { turnId: string };

export function useTranscript(target: TranscriptTarget | undefined) {
  return useInfiniteQuery({
    queryKey: ['transcript', target],
    enabled: target !== undefined,
    staleTime: 0,
    // A chat or a turn that is gone stays gone.
    retry: (count, error) => count < 3 && !(error instanceof ApiError && error.status === 404),
    initialPageParam: { ...target } as Record<string, string>,
    queryFn: ({ pageParam }) =>
      apiFetch<TranscriptPage>(`/api/transcript?${new URLSearchParams(pageParam)}`),
    getPreviousPageParam: (first) =>
      first.olderCursor === null
        ? undefined
        : { entityId: first.entityId, before: first.olderCursor },
    getNextPageParam: (last) =>
      last.newerCursor === null ? undefined : { entityId: last.entityId, after: last.newerCursor },
  });
}

/** Where a part of the content is to stand in the view, whatever moves it for now. */
function topOf(item: HTMLElement, box: HTMLElement): number {
  return item.offsetTop - box.scrollTop;
}

function fromEnd(el: HTMLElement): number {
  return el.scrollHeight - el.clientHeight - el.scrollTop;
}

/**
 * Shows a message that was jumped to, and marks it for a moment. The focus goes along, unless it
 * is on something beside the transcript that is still in view, such as a list of found messages.
 */
function land(message: HTMLElement, box: HTMLElement): void {
  message.scrollIntoView({
    block: message.offsetHeight < box.clientHeight ? 'center' : 'start',
  });
  const focused = document.activeElement;
  const beside = focused instanceof HTMLButtonElement && !box.contains(focused);
  if (!beside || focused.offsetParent === null) {
    message.tabIndex = -1;
    message.focus({ preventScroll: true });
  }
  mark(message);
}

function Divider({ label }: { label: string }) {
  return (
    <div className="mb-5 flex items-center gap-3 text-[12px] text-[var(--color-faint)]">
      <span className="flex-1 h-px bg-[var(--color-hairline)]" />
      {label}
      <span className="flex-1 h-px bg-[var(--color-hairline)]" />
    </div>
  );
}

/** What stands at the end until a request takes it in. */
function Waiting({
  id,
  appear,
  children,
}: {
  id: string;
  /** It comes in while the owner looks. */
  appear: boolean;
  children: ReactNode;
}) {
  const [arrived] = useState(appear);
  return (
    <div
      data-waiting={id}
      data-item={id === QUEUE ? QUEUE : undefined}
      className={`relative ${arrived ? 'animate-arrive' : ''}`}
    >
      {children}
    </div>
  );
}

const NO_MESSAGES: readonly OwnerMessage[] = [];

/** What the page shows of what may come in. */
interface Drawn {
  /** The steps the live connection told of; null without one. */
  steps: ReadonlySet<string> | null;
  /** The ids of what waits. */
  waiting: ReadonlySet<string>;
}

/** Oldest at the top; it opens at the end, or at the turn the address names. */
export function Transcript({
  query,
  live,
  running,
  personaId,
  markedTurn,
  markedMessage,
  sent,
  onLatest,
  onOpenMessage,
}: {
  query: ReturnType<typeof useTranscript>;
  /** The end of the chat as it goes on; null without a connection. */
  live: TranscriptLive | null;
  running: boolean;
  /** The character of the chat; null while it is not known. */
  personaId: string | null;
  markedTurn: string | undefined;
  /** A message of that turn, such as `m58`. */
  markedMessage: string | undefined;
  /** Counts what the owner sent; each one brings the end into view. */
  sent: number;
  /** Leaves the part around a turn for the newest one. */
  onLatest: () => void;
  /** Goes to a message of a turn that is not loaded. */
  onOpenMessage: (turnId: string, messageId: string) => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const follow = useRef(markedTurn === undefined);
  const placed = useRef(false);
  /** The topmost visible item and where it was, to hold it there when others load above. */
  const anchor = useRef<{ key: string; top: number } | null>(null);
  /** Where the page last knew the view; anything else is the reader's doing. */
  const lastTop = useRef(0);
  const settling = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [atEnd, setAtEnd] = useState(true);
  const [reveal, setReveal] = useState<Reveal | null>(null);

  const { data, isFetching, isError, hasPreviousPage, hasNextPage } = query;
  const last = data?.pages.at(-1);
  // Only the last page reaches the end, where a chat goes on.
  const end = data && !hasNextPage ? live : null;
  const items = useMemo(() => {
    const loaded = data?.pages.flatMap((p) => p.items) ?? [];
    return end ? joinLive(loaded, end) : loaded;
  }, [data, end?.items, end?.writing]);
  const pending = end?.ownerMessages ?? last?.ownerMessages ?? NO_MESSAGES;
  const queued = end?.queued ?? null;
  const approval = running && !hasNextPage ? ((end ?? last)?.approval ?? null) : null;
  const media = useMemo(
    () => Object.assign({}, ...(data?.pages.map((p) => p.media) ?? []), end?.media),
    [data, end?.media],
  );
  const judged = useMemo(
    () => ({
      judgments: Object.assign({}, ...(data?.pages.map((p) => p.judgments) ?? []), end?.judgments),
      personaId,
    }),
    [data, end?.judgments, personaId],
  );
  const empty = items.length === 0 && pending.length === 0 && queued === null;
  const newest = useMemo(() => newestSteps(items), [items]);
  const input = queued !== null || pending.length > 0 ? null : newest.input;
  const writing = end?.writing.at(-1)?.id ?? null;
  const chatEnd = useMemo(
    (): ChatEnd => ({
      ...(hasNextPage
        ? { input: null, output: null }
        : // The message that waits shows what its call says.
          { input, output: approval ? null : newest.output }),
      writing,
      asking: approval !== null,
      following: atEnd,
    }),
    [hasNextPage, input, newest.output, writing, approval, atEnd],
  );

  const liveSteps = useMemo(
    () =>
      end
        ? new Set([
            ...[...end.items.flatMap((i) => i.steps), ...end.writing].map((s) => s.id),
            ...(end.approval ? [end.approval.id] : []),
          ])
        : null,
    [end?.items, end?.writing, end?.approval],
  );
  const waiting = useMemo(
    () =>
      new Set([
        ...(queued === null ? [] : parseBatch(queued).messages.map((m) => m.id)),
        ...pending.map((m) => m.id),
      ]),
    [queued, pending],
  );
  /** For the update being drawn to compare with. */
  const drawn = useRef<Drawn>({ steps: null, waiting });
  const drawing = useRef(drawn.current);
  drawing.current = { steps: liveSteps, waiting };
  /** Until then the running turn takes its height at once. */
  const easesFrom = useRef(0);
  /** Until then messages may be on their way to their turn. */
  const clipsFrom = useRef(0);
  const arrivals = useMemo((): Arrivals => {
    const takesIn = () => [...drawn.current.waiting].some((id) => !drawing.current.waiting.has(id));
    return {
      isNew: (id) =>
        drawn.current.steps !== null &&
        !drawn.current.steps.has(id) &&
        drawing.current.steps?.has(id) === true,
      takesIn,
      eases: () =>
        follow.current &&
        !takesIn() &&
        boxRef.current?.dataset.still === undefined &&
        performance.now() > easesFrom.current,
      clips: () => performance.now() > clipsFrom.current,
    };
  }, []);
  useEffect(() => {
    const onChange = () => {
      if (!document.hidden) easesFrom.current = performance.now() + CATCH_UP_MS;
    };
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);

  /** Measured for each update, while the page still stands as the last one left it. */
  const places = useMemo(
    () => contentRef.current && placesOf(contentRef.current),
    [items, queued, pending, running],
  );

  // The turn that takes the queue shows the message from then on: its folds open, the view stays.
  const moved = useRef<Reveal | null>(null);
  if (reveal?.itemKey === QUEUE && queued === null) {
    moved.current = placeOf(items, reveal.messageId);
    setReveal(moved.current);
  }

  const jump = useRef<Jumps['jump']>(null);
  jump.current = async (messageId, from) => {
    const box = boxRef.current;
    if (!box || !last) return false;
    const shown = [
      ...box.querySelectorAll<HTMLElement>(`[data-message="${CSS.escape(messageId)}"]`),
    ].findLast((el) => el.compareDocumentPosition(from) & Node.DOCUMENT_POSITION_FOLLOWING);
    if (shown) {
      land(shown, box);
      readPosition(true);
      return true;
    }
    // Whatever quotes it came later, so only what stands above can be the message.
    const key = from.closest<HTMLElement>('[data-item]')?.dataset.item;
    const at = items.findIndex((i) => i.key === key);
    const place =
      key === QUEUE && queued?.includes(`<msg id="${messageId}"`)
        ? { itemKey: QUEUE, stepId: QUEUE, messageId }
        : placeOf(at === -1 ? items : items.slice(0, at + 1), messageId);
    if (place) {
      setReveal(place);
      return true;
    }
    const query = new URLSearchParams({ entityId: last.entityId, messageId });
    const { turnId } = await apiFetch<TranscriptMessagePlace>(`/api/transcript/message?${query}`);
    // The reader may have left this chat meanwhile.
    if (turnId !== null && boxRef.current === box) onOpenMessage(turnId, messageId);
    return turnId !== null;
  };
  const jumps = useMemo(
    (): Jumps => ({
      reveal,
      jump: async (messageId, from) => (await jump.current?.(messageId, from)) ?? false,
    }),
    [reveal],
  );

  const loadNear = () => {
    const box = boxRef.current;
    if (!box || isFetching || isError) return;
    if (hasPreviousPage && box.scrollTop < LOAD_AHEAD_PX) void query.fetchPreviousPage();
    else if (hasNextPage && fromEnd(box) < LOAD_AHEAD_PX) void query.fetchNextPage();
  };

  const scrollTo = (box: HTMLElement, top: number) => {
    box.scrollTop = top;
    lastTop.current = box.scrollTop;
  };
  const toEnd = (box: HTMLElement) => scrollTo(box, box.scrollHeight);

  /** What the reader looks at keeps its place, unless the view follows the end. */
  const keepPlace = (box: HTMLElement) => {
    if (follow.current) {
      toEnd(box);
    } else if (anchor.current) {
      const held = box.querySelector<HTMLElement>(
        `[data-item="${CSS.escape(anchor.current.key)}"]`,
      );
      const by = held ? topOf(held, box) - anchor.current.top : 0;
      if (by !== 0) scrollTo(box, box.scrollTop + by);
    }
  };

  const setFollow = (box: HTMLElement, on: boolean) => {
    follow.current = on;
    box.toggleAttribute('data-away', !on);
  };

  /**
   * `decide` also settles whether the view keeps to the end when the reader did not scroll, which
   * it does from `within` of it.
   */
  const readPosition = (decide = false, within = FOLLOW_PX) => {
    const box = boxRef.current;
    if (!box) return;
    const first = [...box.querySelectorAll<HTMLElement>('[data-item]')].find(
      (el) => topOf(el, box) + el.offsetHeight > 0,
    );
    anchor.current = first ? { key: first.dataset.item ?? '', top: topOf(first, box) } : null;
    const moved = box.scrollTop - lastTop.current;
    lastTop.current = box.scrollTop;
    if (decide || Math.abs(moved) >= 1) {
      // Someone on the way up is not to be held at the end, which moves with every new line.
      const near = fromEnd(box) < (moved < 0 ? AT_END_PX : within);
      // Only now, as it may change the heights that the anchor was measured with.
      setFollow(box, near && !hasNextPage);
    }
    setAtEnd(follow.current);
  };

  useLayoutEffect(() => {
    const box = boxRef.current;
    const content = contentRef.current;
    if (!box || !content) return;
    const held = follow.current ? undefined : anchor.current?.key;
    if (!placed.current && markedTurn !== undefined) {
      box.querySelector(`[data-turn="${CSS.escape(markedTurn)}"]`)?.scrollIntoView();
      const marked = items.filter((i) => i.turn?.id === markedTurn);
      if (markedMessage !== undefined) setReveal(placeOf(marked, markedMessage));
    } else {
      keepPlace(box);
    }
    readPosition(!placed.current);
    placed.current = true;

    // What came in while nobody could see it, or without a connection, stands there at once.
    const connected = drawn.current.steps !== null && drawing.current.steps !== null;
    if (!places || !connected || document.hidden || prefersStill()) return;
    const takesIn = arrivals.takesIn();
    // Away from the end, only what waited and is gone can move what the reader looks at.
    if (!follow.current && !takesIn) return;
    glide(content, places, { room: box.clientHeight, held, isNewInput: arrivals.isNew });
    if (takesIn) clipsFrom.current = performance.now() + GLIDE_MS;
  }, [items, places]);

  useLayoutEffect(() => {
    drawn.current = drawing.current;
  });

  // By now the folds over the message are open.
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box || !reveal || reveal === moved.current) return;
    const item = `[data-item="${CSS.escape(reveal.itemKey)}"]`;
    const message = `[data-message="${CSS.escape(reveal.messageId)}"]`;
    const shown = box.querySelector<HTMLElement>(`${item} ${message}`);
    // They take their full height at once, so that the message has its place.
    box.dataset.still = '';
    if (shown) land(shown, box);
    readPosition(true);
    const settle = () => delete box.dataset.still;
    // The heights in `Eased` hear of it only after the next frame has begun.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(settle);
    });
    return () => {
      cancelAnimationFrame(frame);
      settle();
    };
  }, [reveal]);

  useEffect(loadNear, [items, isFetching]);

  // The resize observer below then keeps the end in view while the message comes in.
  const seen = useRef(sent);
  useEffect(() => {
    const box = boxRef.current;
    if (sent === seen.current || !box) return;
    seen.current = sent;
    setFollow(box, true);
    toEnd(box);
  }, [sent]);

  // Text and pictures grow the content after it is placed, and the window may change its size.
  useEffect(() => {
    const box = boxRef.current;
    const frame = frameRef.current;
    if (!box || !frame) return;
    const observer = new ResizeObserver(() => keepPlace(box));
    observer.observe(box);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [empty]);

  if (isError && items.length === 0) {
    return (
      <div className="flex-1 grid place-items-center">
        <EmptyState
          title={query.error.message}
          action={<Button onClick={onLatest}>查看最新的对话</Button>}
        />
      </div>
    );
  }
  if (data === undefined) {
    return (
      <div className={`flex-1 p-5 ${COLUMN}`}>
        <SkeletonRows rows={6} />
      </div>
    );
  }
  if (empty) {
    return (
      <div className="flex-1 grid place-items-center">
        <EmptyState
          title="还没有对话记录"
          description="角色在这个聊天里回复之后，过程会显示在这里。"
        />
      </div>
    );
  }

  return (
    <div className="relative flex-1 min-h-0">
      <div
        ref={boxRef}
        onScroll={() => {
          readPosition();
          loadNear();
        }}
        // Opening a step at the end must not scroll its line away.
        onClickCapture={(event) => {
          const button = (event.target as Element).closest('button');
          if (!button) return;
          const expanded = button.getAttribute('aria-expanded');
          if (expanded !== 'true') setFollow(event.currentTarget, false);
          clearTimeout(settling.current);
          // A raw record comes in only later, and then takes much more room than its button.
          const opensRecord = button.getAttribute('aria-pressed') === 'false';
          const decide = () => readPosition(true, opensRecord ? AT_END_PX : FOLLOW_PX);
          settling.current = setTimeout(decide, expanded === null ? 0 : FOLD_MS + 40);
        }}
        className="relative h-full overflow-y-auto [overflow-anchor:none] [scrollbar-gutter:stable]"
      >
        {/* What glides sticks out of the content for a moment, which must not make it longer. */}
        <div ref={frameRef} className={`overflow-y-clip px-5 md:px-8 pt-5 pb-10 ${COLUMN}`}>
          <div ref={contentRef} className="relative space-y-8">
            {isFetching && hasPreviousPage && query.isFetchingPreviousPage && (
              <p className="absolute inset-x-0 -top-5 text-center text-[12px] text-[var(--color-faint)]">
                正在读取更早的记录
              </p>
            )}
            <MediaContext value={media}>
              <JudgmentsContext value={judged}>
                <ChatEndContext value={chatEnd}>
                  <ArrivalsContext value={arrivals}>
                    <JumpContext value={jumps}>
                      {items.map((item, i) => {
                        const before = items[i - 1];
                        const goesOn =
                          running && item.turn === null && i === items.length - 1 && !hasNextPage;
                        const newDay = !before || formatDay(before.at) !== formatDay(item.at);
                        const label = [
                          ...(newDay ? [formatDay(item.at)] : []),
                          ...(item.sessionStart ? ['新会话'] : []),
                        ].join(' · ');
                        return (
                          <Fragment key={item.key}>
                            {label && <Divider label={label} />}
                            <div
                              data-item={item.key}
                              // Entries before a turn, such as a model switch, stay close to it.
                              className={item.turn === null && i < items.length - 1 ? 'mb-3' : ''}
                            >
                              <TurnBlock item={item} running={goesOn}>
                                {goesOn && approval && last && (
                                  <SendApprovalBlock
                                    key={approval.id}
                                    entityId={last.entityId}
                                    approval={approval}
                                    live={end !== null}
                                  />
                                )}
                              </TurnBlock>
                            </div>
                          </Fragment>
                        );
                      })}
                      {queued !== null && (
                        <Waiting id={QUEUE} appear={drawn.current.steps !== null}>
                          <QueuedInput xml={queued} waitingFor={end?.waitingFor ?? null} />
                        </Waiting>
                      )}
                    </JumpContext>
                  </ArrivalsContext>
                </ChatEndContext>
              </JudgmentsContext>
            </MediaContext>
            {last &&
              pending.map((m) => (
                <Waiting key={m.id} id={m.id} appear={drawn.current.steps !== null}>
                  <PendingOwnerMessage entityId={last.entityId} message={m} live={end !== null} />
                </Waiting>
              ))}
            {isError && (
              <InlineBanner
                tone="destructive"
                title="新的记录加载失败"
                detail={query.error.message}
                action={<Button onClick={() => void query.refetch()}>重试</Button>}
              />
            )}
          </div>
        </div>
      </div>
      {!atEnd && (
        <Button
          size="icon"
          aria-label="回到最新"
          title="回到最新"
          className="absolute bottom-4 left-1/2 -translate-x-1/2 !rounded-full !shadow-floating"
          onClick={() => {
            const box = boxRef.current;
            if (markedTurn !== undefined || !box) onLatest();
            else box.scrollTop = box.scrollHeight;
          }}
        >
          <ArrowDown className="w-4 h-4" strokeWidth={1.5} aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}
