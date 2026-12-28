import { Check, Copy, Info } from 'lucide-react';
import type { ReactNode } from 'react';
import { useCopied } from '../use-copied.js';

export type StatusTone = 'success' | 'warning' | 'destructive' | 'info' | 'neutral';

const DOT_COLOR: Record<StatusTone, string> = {
  success: 'bg-[var(--color-success)]',
  warning: 'bg-[var(--color-warning)]',
  destructive: 'bg-[var(--color-destructive)]',
  info: 'bg-[var(--color-info)]',
  neutral: 'bg-[#aeaeae]',
};

/** The dot alone, before text that already says what happened; `label` is for screen readers. */
export function Dot({ tone, label }: { tone: StatusTone; label: string }) {
  return (
    <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${DOT_COLOR[tone]}`}>
      <span className="sr-only">{label}</span>
    </span>
  );
}

export function StatusDot({
  tone,
  label,
  busy = false,
}: {
  tone: StatusTone;
  label: string;
  /** It is going on: the dot breathes. */
  busy?: boolean;
}) {
  const textColor: Record<StatusTone, string> = {
    success: 'text-[var(--color-success-fg)]',
    warning: 'text-[var(--color-warning-fg)]',
    destructive: 'text-[var(--color-destructive-fg)]',
    info: 'text-[var(--color-info-fg)]',
    neutral: 'text-[var(--color-graphite)]',
  };

  return (
    <span
      className={`inline-flex items-center gap-1.5 text-[13px] whitespace-nowrap ${textColor[tone]}`}
    >
      <span
        className={`w-1.5 h-1.5 rounded-full shrink-0 ${DOT_COLOR[tone]} ${busy ? 'animate-breathe' : ''}`}
      />
      <span className="self-baseline">{label}</span>
    </span>
  );
}

/** A kind or a plain fact about a row. States use StatusDot, so a tag never carries colour. */
export function Tag({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex items-center h-[18px] px-1.5 rounded-[3px] bg-[var(--color-inset)] text-[11px] font-medium text-[var(--color-graphite)] whitespace-nowrap shadow-[inset_0_0_0_0.5px_rgb(0_0_0/10%)]">
      {children}
    </span>
  );
}

/** A share of a whole: the part in colour, the rest of it as the track. */
export function Meter({ share }: { share: number }) {
  return (
    <span aria-hidden="true" className="flex gap-1 h-2">
      {share > 0 && (
        <span
          className="min-w-[3px] rounded-[2px] bg-[var(--color-accent)]"
          style={{ width: `${Math.min(1, share) * 100}%` }}
        />
      )}
      {share < 1 && <span className="flex-1 rounded-[2px] bg-[var(--color-track)]" />}
    </span>
  );
}

/** A figure among the facts of a row. */
export function Num({ children }: { children: ReactNode }) {
  return <span className="text-[13px] tabular-nums">{children}</span>;
}

export function CodeValue({
  children,
  className = '',
  copyable = false,
}: {
  children: ReactNode;
  className?: string;
  copyable?: boolean;
}) {
  const { copied, copy } = useCopied();

  if (!copyable || typeof children !== 'string') {
    return <code className={`font-sans ${className}`}>{children}</code>;
  }

  return (
    <button
      type="button"
      title={copied ? '已复制' : `复制 ${children}`}
      onClick={(e) => {
        e.stopPropagation();
        copy(children);
      }}
      className={`group inline-flex items-center gap-1 cursor-pointer rounded-[var(--radius-chip)] transition-colors ${className}`}
    >
      <span>{children}</span>
      {copied ? (
        <Check
          className="w-3 h-3 text-[var(--color-success-fg)] shrink-0"
          strokeWidth={1.75}
          aria-hidden="true"
        />
      ) : (
        <Copy
          className="w-3 h-3 text-[var(--color-graphite)] opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity shrink-0"
          strokeWidth={1.75}
          aria-hidden="true"
        />
      )}
    </button>
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="py-8 px-4 text-center">
      <Info
        className="w-4 h-4 mx-auto mb-2 text-[var(--color-graphite)]"
        strokeWidth={1.5}
        aria-hidden="true"
      />
      <p className="text-[13px] font-medium text-[var(--color-ink)]">{title}</p>
      {description && (
        <p className="mt-1 text-[13px] text-[var(--color-graphite)] max-w-[44ch] mx-auto">
          {description}
        </p>
      )}
      {action && <div className="mt-4 flex justify-center">{action}</div>}
    </div>
  );
}

export function SkeletonRows({ rows = 3 }: { rows?: number }) {
  return (
    <div className="space-y-2.5 animate-pulse" aria-busy="true">
      {Array.from({ length: rows }).map((_, i) => (
        <div
          key={`skel-${i}`}
          className="h-9 rounded-[var(--radius-chip)] bg-[var(--color-veil)]"
        />
      ))}
    </div>
  );
}

export function InlineBanner({
  tone,
  title,
  detail,
  action,
}: {
  tone: 'destructive' | 'warning' | 'info' | 'success';
  title: string;
  detail?: string;
  action?: ReactNode;
}) {
  const styles = {
    destructive:
      'bg-[var(--color-destructive-soft)] border-[var(--color-destructive-edge)] text-[var(--color-destructive-fg)]',
    warning:
      'bg-[var(--color-warning-soft)] border-[var(--color-warning-edge)] text-[var(--color-warning-fg)]',
    info: 'bg-[var(--color-info-soft)] border-[var(--color-info-edge)] text-[var(--color-info-fg)]',
    success:
      'bg-[var(--color-success-soft)] border-[var(--color-success-edge)] text-[var(--color-success-fg)]',
  }[tone];

  return (
    <div
      role="status"
      className={`rounded-[var(--radius-panel)] border px-3 py-2.5 flex flex-wrap items-center justify-between gap-3 ${styles}`}
    >
      <div className="min-w-0 text-[13px]">
        <p className="font-medium">{title}</p>
        {detail && <p className="mt-0.5 opacity-90">{detail}</p>}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}
