import type { LucideIcon } from 'lucide-react';
import {
  type ComponentProps,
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
  /** Tells choices apart that read alike; a menu has one for all of them or none. */
  icon?: LucideIcon;
  onSelect: () => void;
  disabled?: boolean;
}

const ITEM_HEIGHT = 28;

/** A button that opens a list of things to do, below itself or above where it has no room. */
export function MenuButton({
  label,
  items,
  align,
  className = '',
  children,
  ...button
}: Omit<ComponentProps<typeof Button>, 'onClick' | 'aria-label'> & {
  /** Names the button and the menu, for screen readers. */
  label: string;
  items: readonly MenuItem[];
  /** Which edge of the button the menu lines up with. */
  align: 'left' | 'right';
}) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ top: number; side: number; openUp: boolean } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const count = items.length;

  const updatePlace = useCallback(() => {
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;
    const height = count * ITEM_HEIGHT + 16;
    const openUp = window.innerHeight - rect.bottom < height && rect.top > height;
    // The window's width without its scrollbar, which `right` is measured from.
    const right = document.documentElement.clientWidth - rect.right;
    setPlace({
      top: openUp ? rect.top - 4 : rect.bottom + 4,
      side: Math.max(8, align === 'left' ? rect.left : right),
      openUp,
    });
  }, [count, align]);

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
        {...button}
        ref={buttonRef}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        className={`${className} ${open ? 'bg-[var(--color-veil-hover)] text-[var(--color-ink)]' : ''}`}
        onClick={() => setOpen(!open)}
      >
        {children}
      </Button>
      {placed &&
        createPortal(
          <div
            ref={menuRef}
            id={menuId}
            role="menu"
            tabIndex={-1}
            aria-label={label}
            onKeyDown={onKeyDown}
            style={{
              position: 'fixed',
              top: place.top,
              [align]: place.side,
              translate: place.openUp ? '0 -100%' : undefined,
              zIndex: 60,
            }}
            className="min-w-[132px] p-0.5 rounded-[var(--radius-control)] bg-[var(--color-layer)] shadow-floating outline-none animate-popover-enter"
          >
            {items.map((item) => (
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
                className="flex items-center gap-2 w-full h-7 pointer-coarse:h-9 px-3 has-[svg]:pl-2.5 rounded-[var(--radius-chip)] text-left text-[13px] whitespace-nowrap text-[var(--color-ink)] outline-none hover:bg-[var(--color-veil-hover)] focus-visible:bg-[var(--color-veil-hover)] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                {item.icon && (
                  <item.icon
                    className="shrink-0 w-4 h-4 text-[var(--color-graphite)]"
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                )}
                {item.label}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
