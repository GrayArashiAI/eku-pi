import { HelpCircle } from 'lucide-react';
import {
  type PointerEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';

/**
 * A dark bubble next to a button, shown while the mouse is on it. It can't be reached with the
 * pointer, so whatever it holds has to be available in another way too when it may be long.
 */
export function useTip(
  content: string,
  { maxWidth = 260, roomAbove = 84 }: { maxWidth?: number; roomAbove?: number } = {},
) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; placeBelow: boolean } | null>(null);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const tipId = useId();

  const updatePos = useCallback(() => {
    const el = anchorRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const placeBelow = rect.top < roomAbove;
    const centerX = rect.left + rect.width / 2;
    const margin = Math.min(maxWidth / 2 + 10, window.innerWidth / 2);
    setPos({
      top: placeBelow ? rect.bottom + 8 : rect.top - 8,
      left: Math.max(margin, Math.min(window.innerWidth - margin, centerX)),
      placeBelow,
    });
  }, [maxWidth, roomAbove]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePos();
    window.addEventListener('scroll', updatePos, true);
    window.addEventListener('resize', updatePos);
    return () => {
      window.removeEventListener('scroll', updatePos, true);
      window.removeEventListener('resize', updatePos);
    };
  }, [open, updatePos]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onDown = (e: MouseEvent) => {
      if (anchorRef.current && !anchorRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [open]);

  return {
    open,
    setOpen,
    anchorProps: {
      ref: anchorRef,
      'aria-describedby': open ? tipId : undefined,
      // A tap also enters and leaves; what it does is up to the button's click.
      onPointerEnter: (e: PointerEvent) => {
        if (e.pointerType === 'mouse') setOpen(true);
      },
      onPointerLeave: (e: PointerEvent) => {
        if (e.pointerType === 'mouse') setOpen(false);
      },
    },
    tip:
      open &&
      pos &&
      createPortal(
        <div
          id={tipId}
          role="tooltip"
          style={{
            position: 'fixed',
            top: pos.top,
            left: pos.left,
            // Not `transform`, which the entrance animates.
            translate: pos.placeBelow ? '-50% 0' : '-50% -100%',
            width: 'max-content',
            maxWidth: `min(${maxWidth}px, calc(100vw - 20px))`,
            zIndex: 70,
          }}
          className="pointer-events-none rounded-[var(--radius-control)] bg-[var(--color-contrast)] text-[var(--color-ink-inverse)] px-2.5 py-1.5 text-[12px] leading-[17px] shadow-floating animate-popover-enter"
        >
          <div className="line-clamp-12 whitespace-pre-wrap [overflow-wrap:anywhere]">
            {content}
          </div>
        </div>,
        document.body,
      ),
  };
}

export function HelpTip({ content }: { content: string }) {
  const { setOpen, anchorProps, tip } = useTip(content);
  return (
    <>
      <button
        {...anchorProps}
        type="button"
        aria-label="查看说明"
        onFocus={(e) => {
          if (e.currentTarget.matches(':focus-visible')) setOpen(true);
        }}
        onBlur={() => setOpen(false)}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        className="inline-flex items-center justify-center w-4 h-4 rounded-full text-[var(--color-faint)] hover:text-[var(--color-ink)] transition-colors cursor-help align-middle shrink-0"
      >
        <HelpCircle className="w-3.5 h-3.5" strokeWidth={1.75} aria-hidden="true" />
      </button>
      {tip}
    </>
  );
}
