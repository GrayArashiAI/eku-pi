import type { MemoryBookDto } from '@eku-pi/shared';
import type { QueryClient } from '@tanstack/react-query';
import { createContext, Fragment, type ReactNode } from 'react';
import type { ChatPeople } from '../../components/Avatar.js';
import { Button } from '../../components/ui/button.js';
import { Count } from '../../components/ui/page.js';

export interface Page<T> {
  items: T[];
  nextBefore: string | null;
}

/** Opens an entry above the entries list, from a log row anywhere in the book's sections. */
export const OpenEntryContext = createContext<((entryId: string) => void) | null>(null);

export function peopleOf(b: MemoryBookDto): ChatPeople {
  return { groupId: b.groupId, account: b.account ?? undefined };
}

export function groupLabelOf(b: MemoryBookDto): string {
  return b.chatType === 'dm' ? '这段私聊' : '整个群';
}

export function invalidateMemory(qc: QueryClient): void {
  for (const key of ['memory-books', 'memory-entries', 'memory-entry', 'memory-logs']) {
    void qc.invalidateQueries({ queryKey: [key] });
  }
}

export function Stat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="text-[12px] text-[var(--color-graphite)]">{label}</div>
      <div className="mt-0.5 text-[13px] text-[var(--color-ink)]">{children}</div>
    </div>
  );
}

export function Block({
  title,
  count,
  children,
}: {
  title: string;
  count?: number;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1">
      <div className="text-[12px] font-medium text-[var(--color-graphite)]">
        {title}
        <Count value={count} />
      </div>
      {children}
    </div>
  );
}

export function Dotted({ items }: { items: ReactNode[] }) {
  return (
    <>
      {items.map((item, i) => (
        // The parts are a fixed sequence built for this render.
        <Fragment key={i}>
          {i > 0 && <span aria-hidden="true">·</span>}
          {item}
        </Fragment>
      ))}
    </>
  );
}

export function LoadMore({
  hasNext,
  fetching,
  onLoad,
}: {
  hasNext: boolean;
  fetching: boolean;
  onLoad: () => void;
}) {
  if (!hasNext) return null;
  return (
    <div className="pt-3 mt-3 border-t border-[var(--color-hairline)]">
      <Button size="sm" variant="ghost" className="w-full" disabled={fetching} onClick={onLoad}>
        {fetching ? '加载中…' : '加载更早'}
      </Button>
    </div>
  );
}
