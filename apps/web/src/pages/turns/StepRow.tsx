import { Check, ChevronRight, Copy, type LucideIcon } from 'lucide-react';
import { type ReactNode, useId, useState } from 'react';
import { Fold } from '../../components/fold.js';
import { useCopied } from '../../components/use-copied.js';
import type { Reveal } from './jump.js';
import { useFold } from './live.js';

/** The icon of a step; what opens shows an arrow instead while its `group` is pointed at or open. */
function StepGlyph({
  icon: Icon,
  open,
  className,
}: {
  icon: LucideIcon;
  /** undefined for a step that does not open. */
  open: boolean | undefined;
  className: string;
}) {
  const place = `col-start-1 row-start-1 w-3.5 h-3.5 ${className}`;
  if (open === undefined) return <Icon className={place} strokeWidth={1.5} aria-hidden="true" />;
  return (
    <span className="grid shrink-0" aria-hidden="true">
      <Icon
        className={`${place} group-hover:opacity-0 group-focus-visible:opacity-0 ${open ? 'opacity-0' : ''}`}
        strokeWidth={1.5}
      />
      <ChevronRight
        className={`${place} transition-[rotate] motion-reduce:transition-none duration-100 ${
          open ? 'rotate-90' : 'opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100'
        }`}
        strokeWidth={1.5}
      />
    </span>
  );
}

/** More than fits in a line. */
const PREVIEW_CHARS = 400;

/**
 * One line of a turn: icon, title, a preview, then how long it took. With children it opens in
 * place below its line; pointing at it turns the icon into the arrow that says so. The newest one
 * stands open until something follows it.
 */
export function StepRow({
  icon: Icon,
  title,
  summary,
  aside,
  failed,
  newest = false,
  reveal,
  children,
}: {
  icon: LucideIcon;
  title: ReactNode;
  /** Hidden while the line is open, where the whole text shows. */
  summary?: string;
  aside?: ReactNode;
  /** `step` for one the turn went on after, `turn` for what ended the turn: all of it is red. */
  failed?: 'step' | 'turn';
  newest?: boolean;
  /** A jump to a message inside. */
  reveal?: Reveal | null;
  children?: ReactNode;
}) {
  const [open, toggle] = useFold(newest, reveal);
  const bodyId = useId();
  const colors = failed
    ? { icon: 'text-[var(--color-destructive)]', title: 'text-[var(--color-destructive-fg)]' }
    : { icon: 'text-[var(--color-faint)]', title: 'text-[var(--color-graphite)]' };
  const preview =
    failed === 'turn' ? 'text-[var(--color-destructive-fg)]' : 'text-[var(--color-faint)]';
  const line = (
    <>
      <StepGlyph icon={Icon} open={children ? open : undefined} className={colors.icon} />
      <span className={`shrink-0 ${colors.title}`}>{title}</span>
      <span
        aria-hidden={open}
        className={`flex-1 min-w-0 truncate transition-[opacity,visibility] duration-[120ms] ${preview} ${open ? 'invisible opacity-0' : ''}`}
      >
        {summary?.slice(0, PREVIEW_CHARS)}
      </span>
      {aside && (
        <span className="shrink-0 text-[12px] tabular-nums text-[var(--color-faint)]">{aside}</span>
      )}
    </>
  );
  const row = 'flex items-center gap-2 h-7 text-[13px]';
  if (!children) return <div className={row}>{line}</div>;
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        onClick={toggle}
        className={`group ${row} pointer-coarse:h-9 w-[calc(100%+16px)] px-2 -mx-2 rounded-[var(--radius-control)] text-left hover:bg-[var(--color-veil)] transition-colors cursor-pointer`}
      >
        {line}
      </button>
      <Fold open={open} id={bodyId} className="pl-[22px] pt-0.5 pb-2">
        {children}
      </Fold>
    </div>
  );
}

/**
 * One line that says what several steps did; it opens to the steps, along a thin line. A single
 * step stands without the line, in the same place, so it stays as it is when more come in.
 */
export function StepGroup({
  line,
  single,
  newest,
  arrived,
  children,
}: {
  line: ReactNode;
  single: boolean;
  newest: boolean;
  /** Its first step came in while the owner looked, so that more may follow. */
  arrived: boolean;
  children: ReactNode;
}) {
  const [open, toggle] = useFold(newest);
  const [began] = useState({ single });
  const bodyId = useId();
  return (
    <div>
      {!single && (
        <Fold appear={began.single}>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={open ? bodyId : undefined}
            onClick={toggle}
            className="flex items-center gap-1 min-h-7 pointer-coarse:min-h-9 max-w-[calc(100%+16px)] px-2 -mx-2 py-1 rounded-[var(--radius-control)] text-left text-[13px] leading-5 tabular-nums text-[var(--color-graphite)] hover:bg-[var(--color-veil)] transition-colors cursor-pointer"
          >
            <span className="min-w-0">{line}</span>
            <ChevronRight
              className={`w-3.5 h-3.5 shrink-0 text-[var(--color-faint)] transition-[rotate] motion-reduce:transition-none duration-100 ${open ? 'rotate-90' : ''}`}
              strokeWidth={1.5}
              aria-hidden="true"
            />
          </button>
        </Fold>
      )}
      <div className={began.single && !single ? 'animate-indent' : ''}>
        <Fold open={open || single} id={bodyId} className={single ? '' : 'pt-1'}>
          <div
            // As wide as in a group, so that its text does not break anew when it becomes one.
            className={
              single
                ? arrived
                  ? 'pr-5'
                  : ''
                : 'ml-[3px] pl-4 border-l border-[var(--color-hairline)]'
            }
          >
            {children}
          </div>
        </Fold>
      </div>
    </div>
  );
}

/** Copies a text; shows while its `group` is pointed at, and always on a touch screen. */
export function CopyButton({ text }: { text: string }) {
  const { copied, copy } = useCopied();
  const Icon = copied ? Check : Copy;
  return (
    <button
      type="button"
      aria-label={copied ? '已复制' : '复制'}
      title={copied ? '已复制' : '复制'}
      onClick={() => copy(text)}
      className="absolute top-1.5 right-1.5 grid place-items-center size-6 rounded-[var(--radius-control)] bg-[var(--color-paper)] text-[var(--color-graphite)] shadow-control opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100 transition-opacity cursor-pointer"
    >
      <Icon className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden="true" />
    </button>
  );
}

const MONO = 'font-mono text-[12px] leading-[19px]';

/** A prompt, JSON or XML in full; a long one scrolls inside. */
export function CodeWell({ text, failed = false }: { text: string; failed?: boolean }) {
  const colors = failed
    ? 'bg-[var(--color-destructive-soft)] border-[var(--color-destructive-edge)] text-[var(--color-destructive-fg)]'
    : 'bg-[var(--color-layer)] border-[var(--color-hairline)]';
  return (
    <div className="group relative">
      <div
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling area has to be reachable by keyboard
        tabIndex={0}
        className={`max-h-[60vh] overflow-y-auto rounded-[var(--radius-panel)] border px-3 py-2 whitespace-pre-wrap [overflow-wrap:anywhere] ${colors} ${MONO}`}
      >
        {text}
      </div>
      <CopyButton text={text} />
    </div>
  );
}

/** What went into a call and what came back, in one box. */
export function CallPanel({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-[var(--radius-panel)] bg-[var(--color-layer)] border border-[var(--color-hairline)] divide-y divide-[var(--color-hairline)]">
      {children}
    </div>
  );
}

export function CallPart({
  label,
  text,
  mono = false,
  arrived = false,
  children,
}: {
  label: string;
  /** What the copy button copies. */
  text: string;
  mono?: boolean;
  /** It came in while the call was open. */
  arrived?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`group relative flex gap-3 px-3 py-2 ${arrived ? 'animate-arrive' : ''}`}>
      <span className="shrink-0 text-[12px] leading-5 text-[var(--color-faint)]">{label}</span>
      <div
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling area has to be reachable by keyboard
        tabIndex={0}
        className={`flex-1 min-w-0 max-h-80 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere] ${
          mono ? MONO : 'text-[13px] leading-5'
        }`}
      >
        {children}
      </div>
      <CopyButton text={text} />
    </div>
  );
}
