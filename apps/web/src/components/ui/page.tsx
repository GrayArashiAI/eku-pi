import type { ReactNode } from 'react';
import { useInDetail, useInDetailSheet } from '../detail-sheet.js';
import { HelpTip } from './tip.js';

export function PageHeader({
  title,
  count,
  description,
  actions,
}: {
  title: string;
  /** How many items the page lists, in grey after the title. */
  count?: number | string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
      <div className="min-w-0 space-y-1">
        <h1 className="text-[15px] leading-5 font-medium text-[var(--color-ink)]">
          {title}
          <Count value={count} />
        </h1>
        {description && (
          <p className="text-[13px] leading-5 text-[var(--color-graphite)] max-w-[720px] text-pretty">
            {description}
          </p>
        )}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2 max-w-full">{actions}</div>}
    </header>
  );
}

export interface FrameHeadingProps {
  title?: string;
  /** How many items the section holds, in grey after the title. */
  count?: number | string;
  /** Before the title. */
  avatar?: ReactNode;
  description?: ReactNode;
  help?: string;
  action?: ReactNode;
}

export function FrameHeading({
  title,
  count,
  avatar,
  description,
  help,
  action,
}: FrameHeadingProps) {
  const inDetail = useInDetail();
  return (
    <>
      <div className="min-w-[min(100%,14rem)] flex-1">
        {title && (
          <div className="flex items-center gap-1.5">
            {avatar}
            <h2
              className={`${inDetail ? 'text-[13px]' : 'text-[15px]'} leading-5 font-medium text-[var(--color-ink)]`}
            >
              {title}
              <Count value={count} />
            </h2>
            {help && <HelpTip content={help} />}
          </div>
        )}
        {description && (
          <p
            className={`${inDetail ? 'text-[12px] leading-[18px]' : 'text-[13px] leading-5'} text-[var(--color-graphite)] [overflow-wrap:anywhere]`}
          >
            {description}
          </p>
        )}
      </div>
      {action && <div className="flex flex-wrap items-center gap-1.5 max-w-full">{action}</div>}
    </>
  );
}

/**
 * One titled section of a page. `body` picks the container: a grey card with padding, a raised
 * white block of rows that bring their own padding, a table with the `data-table` class, or nothing.
 * In a detail's sheet a line parts the sections, and only rows and tables have a container.
 */
export function Frame({
  title,
  count,
  avatar,
  description,
  help,
  action,
  children,
  toolbar,
  body = 'card',
  className = '',
}: FrameHeadingProps & {
  /** Filters and forms between the title and the container. */
  toolbar?: ReactNode;
  children: ReactNode;
  body?: 'card' | 'list' | 'table' | 'plain';
  className?: string;
}) {
  const inSheet = useInDetailSheet();
  return (
    <section
      className={`min-w-0 ${inSheet ? 'py-5 border-t border-[var(--color-hairline)] first:border-t-0' : ''} ${className}`}
    >
      {(title || action) && (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 min-h-6 pb-2.5">
          <FrameHeading {...{ title, count, avatar, description, help, action }} />
        </div>
      )}
      {toolbar && <div className="pb-3">{toolbar}</div>}
      {body === 'card' &&
        (inSheet ? (
          children
        ) : (
          <div className="rounded-[var(--radius-panel)] bg-[var(--color-layer)] border border-[var(--color-hairline)] p-4">
            {children}
          </div>
        ))}
      {body === 'list' && (
        <div className="rounded-[var(--radius-panel)] bg-[var(--color-paper)] shadow-raised overflow-hidden">
          {children}
        </div>
      )}
      {body === 'table' && <TableBox>{children}</TableBox>}
      {body === 'plain' && children}
    </section>
  );
}

/** A count after a heading or a disclosure label. */
export function Count({ value }: { value: number | string | undefined }) {
  if (value === undefined) return null;
  return <span className="ml-1.5 text-[var(--color-faint)] tabular-nums">{value}</span>;
}

/** Facts about one thing, a line each: the label on the left, the value on the right. */
export function Facts({ children }: { children: ReactNode }) {
  return <dl className="space-y-2 text-[13px] leading-5">{children}</dl>;
}

export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[7rem_minmax(0,1fr)] sm:grid-cols-[8.5rem_minmax(0,1fr)] gap-x-3">
      <dt className="text-[var(--color-graphite)]">{label}</dt>
      <dd className="min-w-0 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/** The grey container of a `data-table`, for a table that is not the body of a Frame. */
export function TableBox({
  children,
  className = 'overflow-x-auto',
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`rounded-[var(--radius-panel)] bg-[var(--color-layer)] border border-[var(--color-hairline)] p-0.5 ${className}`}
    >
      {children}
    </div>
  );
}

/** A group of settings: a heading over one card with a row per setting. */
export function SettingGroup({
  title,
  description,
  children,
}: {
  title?: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <Frame title={title} description={description}>
      <div className="divide-y divide-[var(--color-divider)] -my-4">{children}</div>
    </Frame>
  );
}

/** One setting: what it is and does on the left, its control on the right. */
export function SettingRow({
  label,
  description,
  error,
  compact = false,
  children,
}: {
  label: string;
  description?: ReactNode;
  error?: ReactNode;
  /** The control is small, so it stays beside the label on a phone too. */
  compact?: boolean;
  children: ReactNode;
}) {
  if (compact) {
    return (
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 sm:gap-x-8 py-4">
        <div className="self-center sm:self-end text-[13px] leading-5 font-medium text-[var(--color-ink)]">
          {label}
        </div>
        <div className="sm:row-span-2">{children}</div>
        <div className="col-span-2 sm:col-span-1 self-start max-w-[600px] text-[13px] leading-5 text-[var(--color-graphite)] text-pretty">
          {description}
          {error}
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-x-8 gap-y-2.5 py-4">
      <div className="min-w-0">
        <div className="text-[13px] leading-5 font-medium text-[var(--color-ink)]">{label}</div>
        {description && (
          <div className="text-[13px] leading-5 text-[var(--color-graphite)] max-w-[600px] text-pretty">
            {description}
          </div>
        )}
        {error}
      </div>
      <div className="shrink-0 max-w-full sm:max-w-[60%]">{children}</div>
    </div>
  );
}
