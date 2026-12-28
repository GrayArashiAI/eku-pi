import { MoreHorizontal } from 'lucide-react';
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { Button } from './ui/button.js';

export interface MenuItem {
  /** Ends with … when a question follows. */
  label: string;
  onSelect: () => void;
  disabled?: boolean;
}

const ITEM_HEIGHT = 28;

/** What can be done with one row, behind a button at its end. */
export function RowMenu({
  label,
  itemId,
  items,
}: {
  /** Whose actions they are, for screen readers. */
  label: string;
  /** Marks the row for the detail sheet, which comes back to it. */
  itemId?: string;
  items: ReadonlyArray<MenuItem | false>;
}) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ top: number; right: number; openUp: boolean } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const shown = items.filter((item) => item !== false);
  const count = shown.length;

  const updatePlace = useCallback(() => {
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;
    const height = count * ITEM_HEIGHT + 16;
    const openUp = window.innerHeight - rect.bottom < height && rect.top > height;
    setPlace({
      top: openUp ? rect.top - 4 : rect.bottom + 4,
      // The window's width without its scrollbar, which `right` is measured from.
      right: Math.max(8, document.documentElement.clientWidth - rect.right),
      openUp,
    });
  }, [count]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePlace();
    window.addEventListener('scroll', updatePlace, true);
    window.addEventListener('resize', updatePlace);
    return () => {
      window.removeEventListener('scroll', updatePlace, true);
      window.removeEventListener('resize', updatePlace);
    };
  }, [open, updatePlace]);

  const placed = open && place !== null;
  useEffect(() => {
    if (placed) menuRef.current?.focus({ preventScroll: true });
  }, [placed]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const at = e.target as Node;
      if (buttonRef.current?.contains(at) || menuRef.current?.contains(at)) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const close = () => {
    setOpen(false);
    buttonRef.current?.focus({ preventScroll: true });
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault();
      close();
      return;
    }
    const choices = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:enabled') ?? [],
    );
    const at = choices.indexOf(document.activeElement as HTMLButtonElement);
    const next: Record<string, number> = {
      ArrowDown: (at + 1) % choices.length,
      ArrowUp: (at <= 0 ? choices.length : at) - 1,
      Home: 0,
      End: choices.length - 1,
    };
    const to = next[e.key];
    if (to === undefined) return;
    e.preventDefault();
    choices[to]?.focus();
  };

  return (
    <>
      <Button
        ref={buttonRef}
        size="icon"
        variant="ghost"
        aria-label={`${label}的操作`}
        data-detail-item={itemId}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        className={`-my-1 ${open ? 'bg-[var(--color-veil-hover)] text-[var(--color-ink)]' : ''}`}
        onClick={() => setOpen(!open)}
      >
        <MoreHorizontal className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
      </Button>
      {placed &&
        createPortal(
          <div
            ref={menuRef}
            id={menuId}
            role="menu"
            tabIndex={-1}
            aria-label={`${label}的操作`}
            onKeyDown={onKeyDown}
            style={{
              position: 'fixed',
              top: place.top,
              right: place.right,
              translate: place.openUp ? '0 -100%' : undefined,
              zIndex: 60,
            }}
            className="min-w-[132px] p-0.5 rounded-[var(--radius-control)] bg-[var(--color-layer)] shadow-floating outline-none animate-popover-enter"
          >
            {shown.map((item) => (
              <button
                key={item.label}
                type="button"
                role="menuitem"
                tabIndex={-1}
                disabled={item.disabled}
                onClick={() => {
                  // First, so that what opens next gives the focus back to the button.
                  close();
                  item.onSelect();
                }}
                className="flex items-center w-full h-7 pointer-coarse:h-9 px-3 rounded-[var(--radius-chip)] text-left text-[13px] whitespace-nowrap text-[var(--color-ink)] outline-none hover:bg-[var(--color-veil-hover)] focus-visible:bg-[var(--color-veil-hover)] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                {item.label}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
