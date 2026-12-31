import type { UseInfiniteQueryResult } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import {
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createPortal } from 'react-dom';
import { neighbours, outOfView } from './detail-pane.js';
import { DetailSheetContext, InDetailContext } from './detail-sheet.js';
import { Button } from './ui/button.js';
import { Frame, type FrameHeadingProps } from './ui/page.js';

/** From this width (Tailwind's `lg`) a list and the detail of its picked item stand side by side. */
const wide = window.matchMedia('(min-width: 1024px)');

function onWideChange(notify: () => void): () => void {
  wide.addEventListener('change', notify);
  return () => wide.removeEventListener('change', notify);
}

export interface DetailPaneState {
  /** Whether the detail stands on the page, next to its list. */
  isBeside: boolean;
  /** Whether the sheet is open; it means nothing beside the list. */
  isOpen: boolean;
  /** What scrolls to the detail's top: the pane on the page, or the inside of the sheet. */
  ref: RefObject<HTMLDivElement | null>;
  show: () => void;
  /**
   * A form that is saved calls it from the callback of `mutate`, not of `useMutation`: only the
   * former is dropped with the form, and by then the pane may show another one.
   */
  close: () => void;
}

/**
 * The detail of what is picked in a list. Where there is no room beside the list it opens in a
 * sheet over the page, so the list stays where it was; the browser's back closes the sheet like
 * its own button does.
 */
export function useDetailPane({
  beside = true,
  startsOpen = false,
  onClose,
}: {
  /** false: the page has no place for the detail at any width, so it always opens in the sheet. */
  beside?: boolean;
  startsOpen?: boolean;
  onClose?: () => void;
} = {}): DetailPaneState {
  const isWide = useSyncExternalStore(onWideChange, () => wide.matches);
  const [isOpen, setOpen] = useState(startsOpen);
  const ref = useRef<HTMLDivElement>(null);
  /** Whether the sheet added the history entry that back would leave. */
  const hasEntry = useRef(false);

  const finish = () => {
    hasEntry.current = false;
    setOpen(false);
    onClose?.();
  };
  const latestFinish = useRef(finish);
  useEffect(() => {
    latestFinish.current = finish;
  });
  useEffect(() => {
    if (!isOpen) return;
    const onBack = () => latestFinish.current();
    window.addEventListener('popstate', onBack);
    return () => {
      window.removeEventListener('popstate', onBack);
      window.history.scrollRestoration = 'auto';
    };
  }, [isOpen]);

  const show = () => {
    if (beside && wide.matches) {
      // Once the pick is drawn: a long detail read to its end has its top above the window.
      setTimeout(() => {
        const pane = ref.current;
        if (pane && outOfView(pane.getBoundingClientRect().top, window.innerHeight)) {
          pane.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }, 40);
    } else if (isOpen) {
      ref.current?.scrollTo(0, 0);
    } else {
      // Going back must not scroll the list to where it was: it goes to the item last shown.
      window.history.scrollRestoration = 'manual';
      window.history.pushState(null, '');
      hasEntry.current = true;
      setOpen(true);
    }
  };
  const close = () => {
    if (hasEntry.current) {
      // A second click before the browser has gone back must not go back once more.
      hasEntry.current = false;
      window.history.back();
    } else {
      finish();
    }
  };
  return { isBeside: beside && isWide, isOpen, ref, show, close };
}

export interface DetailPager {
  /** The id of the open item, which its row has as `data-detail-item`; null for one of no list. */
  itemId: string | null;
  previous: (() => void) | null;
  next: (() => void) | null;
}

/** How close to the end of what is loaded the next page is asked for. */
const FETCH_AHEAD = 3;

/** The way from the open item to the ones around it in the list, for the arrows of the sheet. */
export function useDetailPager<T>({
  pane,
  items,
  itemId,
  idOf,
  open,
  warm,
  list,
}: {
  pane: DetailPaneState;
  items: readonly T[];
  itemId: string | null;
  idOf: (item: T) => string;
  open: (item: T) => void;
  /** Fetches an item's detail before it is opened. */
  warm?: (item: T) => void;
  /** The query of a list that loads page by page. */
  list?: Pick<
    UseInfiniteQueryResult,
    'hasNextPage' | 'isFetching' | 'isFetchNextPageError' | 'fetchNextPage'
  >;
}): DetailPager {
  const index = items.findIndex((item) => idOf(item) === itemId);
  const [lastIndex, setLastIndex] = useState(-1);
  if (index >= 0 && index !== lastIndex) setLastIndex(index);
  const { previous, next } = neighbours(items, index, itemId === null ? -1 : lastIndex);
  const inSheet = pane.isOpen && !pane.isBeside;

  const wantsMore =
    inSheet &&
    index >= items.length - FETCH_AHEAD &&
    list?.hasNextPage === true &&
    !list.isFetching &&
    !list.isFetchNextPageError;
  const fetchNextPage = list?.fetchNextPage;
  useEffect(() => {
    if (wantsMore) void fetchNextPage?.();
  }, [wantsMore, fetchNextPage]);

  const latestWarm = useRef(() => {});
  useEffect(() => {
    latestWarm.current = () => {
      for (const item of [next, previous]) if (item !== null) warm?.(item);
    };
  });
  const around = [previous, next].map((item) => (item === null ? '' : idOf(item))).join(' ');
  useEffect(() => {
    if (inSheet && around !== '') latestWarm.current();
  }, [inSheet, around]);

  return {
    itemId,
    previous: previous === null ? null : () => open(previous),
    next: next === null ? null : () => open(next),
  };
}

function PagerButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: (() => void) | null;
  children: ReactNode;
}) {
  return (
    <Button
      size="icon"
      variant="ghost"
      className="text-[var(--color-graphite)]"
      aria-label={label}
      title={label}
      disabled={onClick === null}
      onClick={onClick ?? undefined}
    >
      {children}
    </Button>
  );
}

function Sheet({
  pane,
  pager,
  children,
}: {
  pane: DetailPaneState;
  pager: DetailPager | undefined;
  children: ReactNode;
}) {
  const [statusSlot, setStatusSlot] = useState<HTMLElement | null>(null);
  const [held, hold] = useState(false);
  const sheetRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const sheet = useMemo(() => ({ statusSlot, titleId, hold }), [statusSlot, titleId]);
  const { close } = pane;
  const pagedId = pager?.itemId ?? null;
  const itemId = useRef(pagedId);
  useEffect(() => {
    if (pagedId !== null) itemId.current = pagedId;
  }, [pagedId]);

  useEffect(() => {
    const root = document.getElementById('root');
    const page = document.documentElement;
    const before = document.activeElement;
    const overflow = page.style.overflow;
    root?.setAttribute('inert', '');
    page.style.overflow = 'hidden';
    sheetRef.current?.focus();
    return () => {
      root?.removeAttribute('inert');
      page.style.overflow = overflow;
      // The arrows may have gone far from the row that opened the sheet.
      const row = document.querySelector<HTMLElement>(
        `[data-detail-item="${CSS.escape(itemId.current ?? '')}"]`,
      );
      row?.scrollIntoView({ block: 'nearest' });
      const target = row ?? before;
      if (target instanceof HTMLElement) target.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A menu, a question or a window on top of the sheet takes the key first.
      const isCovered =
        document.querySelector('[role="alertdialog"], [role="listbox"], dialog[open]') !== null;
      if (e.key === 'Escape' && !e.defaultPrevented && !isCovered) close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close]);

  return createPortal(
    <div className="fixed inset-0 z-50">
      <div
        className="absolute inset-0 bg-black/40 touch-none animate-scrim-enter"
        // A click beside the sheet must not drop what was typed.
        onClick={held ? undefined : close}
        aria-hidden="true"
      />
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-label="详情"
        tabIndex={-1}
        className="absolute inset-0 sm:inset-2 sm:left-auto sm:w-[560px] sm:max-w-[calc(100vw-16px)] flex flex-col overflow-hidden sm:rounded-[var(--radius-panel)] bg-[var(--color-layer)] shadow-overlay outline-none animate-sheet-enter"
      >
        <div className="shrink-0 flex items-center gap-3 pl-4 pr-2 py-2 border-b border-[var(--color-hairline)]">
          <div
            ref={setStatusSlot}
            className="min-w-0 flex-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]"
          />
          <div className="shrink-0 flex items-center gap-0.5">
            {pager && pagedId !== null && (
              <>
                <PagerButton label="上一个" onClick={held ? null : pager.previous}>
                  <ChevronLeft className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
                </PagerButton>
                <PagerButton label="下一个" onClick={held ? null : pager.next}>
                  <ChevronRight className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
                </PagerButton>
              </>
            )}
            <PagerButton label="关闭" onClick={close}>
              <X className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
            </PagerButton>
          </div>
        </div>
        <div
          ref={pane.ref}
          className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 sm:px-5 pb-8"
        >
          <InDetailContext value={true}>
            <DetailSheetContext value={sheet}>{children}</DetailSheetContext>
          </InDetailContext>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Where the detail stands: on the page where it has room, else in a sheet while it is open. */
export function DetailPane({
  pane,
  pager,
  className = '',
  children,
}: {
  pane: DetailPaneState;
  /** For the detail of an item in a list; a form has none. */
  pager?: DetailPager;
  /** For the pane on the page. */
  className?: string;
  children: ReactNode;
}) {
  if (pane.isBeside) {
    return (
      <div ref={pane.ref} className={`min-w-0 ${className}`}>
        <InDetailContext value={true}>{children}</InDetailContext>
      </div>
    );
  }
  return pane.isOpen ? (
    <Sheet pane={pane} pager={pager}>
      {children}
    </Sheet>
  ) : null;
}

/**
 * The first section of a detail: a `Frame` on the page. In the sheet its heading is the sheet's
 * own, and `status` stands in the bar.
 */
export function DetailFrame({
  status,
  children,
  ...heading
}: Omit<FrameHeadingProps, 'count' | 'help'> & {
  title: string;
  /** What kind of item is open, or how it is doing. */
  status?: ReactNode;
  children: ReactNode;
}) {
  const sheet = useContext(DetailSheetContext);
  const { title, avatar, description, action } = heading;
  if (sheet === null) {
    return (
      <Frame
        {...heading}
        action={
          (status || action) && (
            <>
              {status}
              {action}
            </>
          )
        }
      >
        {children}
      </Frame>
    );
  }
  return (
    <>
      {sheet.statusSlot && status && createPortal(status, sheet.statusSlot)}
      <header className="py-5 flex items-center gap-3">
        {avatar}
        <div className="min-w-0 flex-1 space-y-1">
          <h2
            id={sheet.titleId}
            className="text-[15px] leading-5 font-medium text-[var(--color-ink)] [overflow-wrap:anywhere]"
          >
            {title}
          </h2>
          {description && (
            <p className="text-[13px] leading-[18px] text-[var(--color-graphite)] tabular-nums [overflow-wrap:anywhere]">
              {description}
            </p>
          )}
        </div>
        {action}
      </header>
      <section className="py-5 border-t border-[var(--color-hairline)]">{children}</section>
    </>
  );
}
