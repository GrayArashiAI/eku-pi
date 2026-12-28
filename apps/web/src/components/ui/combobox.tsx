import { Check, ChevronDown } from 'lucide-react';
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

export function Combobox({
  value,
  onChange,
  options,
  placeholder,
  required = false,
  className = '',
  emptyText,
  toggleLabel,
  ariaLabel,
  pickOnly = false,
}: {
  value: string;
  onChange: (value: string) => void;
  options: readonly string[];
  placeholder: string;
  required?: boolean;
  className?: string;
  /** Shown when nothing matches the typed text. */
  emptyText: string;
  /** Accessible name of the button that opens the list. */
  toggleLabel: string;
  /** Accessible name of the input. */
  ariaLabel: string;
  /** Typing only filters the list; the value changes when an option is picked. */
  pickOnly?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [filterMode, setFilterMode] = useState(false);
  const [typed, setTyped] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const [menuPos, setMenuPos] = useState<{
    top: number;
    left: number;
    width: number;
    openUp: boolean;
  } | null>(null);

  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();

  const shown = pickOnly && filterMode ? typed : value;
  const q = filterMode ? shown.trim().toLowerCase() : '';
  const filtered = q ? options.filter((o) => o.toLowerCase().includes(q)) : options;

  const updatePos = useCallback(() => {
    const el = wrapRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    const openUp = spaceBelow < 220 && spaceAbove > spaceBelow;
    const width = Math.max(rect.width, 220);
    const left = Math.max(8, Math.min(window.innerWidth - width - 8, rect.left));
    setMenuPos({
      top: openUp ? rect.top - 4 : rect.bottom + 4,
      left,
      width,
      openUp,
    });
  }, []);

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
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (wrapRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
      setFilterMode(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const placed = menuPos !== null;
  useEffect(() => {
    if (!open || !placed || activeIdx < 0) return;
    const item = menuRef.current?.querySelector<HTMLElement>(`[data-opt-idx="${activeIdx}"]`);
    item?.scrollIntoView({ block: 'nearest' });
  }, [open, placed, activeIdx]);

  /** Shows every option with the current value highlighted; with no match, nothing is. */
  const openList = () => {
    setFilterMode(false);
    setActiveIdx(options.indexOf(value));
    setOpen(true);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) {
        openList();
      } else if (filtered.length > 0) {
        setActiveIdx((i) => (i + 1) % filtered.length);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (open && filtered.length > 0) {
        setActiveIdx((i) => (i <= 0 ? filtered.length : i) - 1);
      }
    } else if (e.key === 'Enter' && open && filtered[activeIdx]) {
      e.preventDefault();
      onChange(filtered[activeIdx]);
      setOpen(false);
      setFilterMode(false);
    } else if (e.key === 'Enter' && open && pickOnly) {
      e.preventDefault();
    } else if (e.key === 'Escape') {
      setOpen(false);
      setFilterMode(false);
    }
  };

  return (
    <>
      <div ref={wrapRef} className={`relative ${className}`}>
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-label={ariaLabel}
          aria-expanded={open}
          aria-autocomplete="list"
          aria-controls={open ? listboxId : undefined}
          value={shown}
          placeholder={placeholder}
          required={required}
          onFocus={openList}
          onBlur={() => {
            setOpen(false);
            setFilterMode(false);
          }}
          onChange={(e) => {
            if (pickOnly) setTyped(e.target.value);
            else onChange(e.target.value);
            setActiveIdx(0);
            setFilterMode(true);
            setOpen(true);
          }}
          onKeyDown={handleKeyDown}
          className="h-7 pointer-coarse:h-9 w-full rounded-[var(--radius-control)] bg-[var(--color-paper)] pl-2 pr-7 text-[16px] sm:text-[13px] text-[var(--color-ink)] placeholder:text-[var(--color-faint)] shadow-control"
        />
        <button
          type="button"
          tabIndex={-1}
          aria-label={toggleLabel}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            inputRef.current?.focus();
            if (open) setOpen(false);
            else openList();
          }}
          className="absolute right-1 top-1/2 -translate-y-1/2 p-1 rounded-[var(--radius-chip)] text-[var(--color-graphite)] hover:text-[var(--color-ink)] hover:bg-[var(--color-veil)] cursor-pointer transition-colors"
        >
          <ChevronDown
            className={`w-3.5 h-3.5 transition-transform duration-150 ${open ? 'rotate-180' : ''}`}
            strokeWidth={1.75}
          />
        </button>
      </div>

      {open &&
        menuPos &&
        createPortal(
          <div
            ref={menuRef}
            id={listboxId}
            role="listbox"
            style={{
              position: 'fixed',
              top: menuPos.top,
              left: menuPos.left,
              width: menuPos.width,
              translate: menuPos.openUp ? '0 -100%' : undefined,
              zIndex: 60,
            }}
            className="max-h-64 overflow-y-auto rounded-[var(--radius-control)] bg-[var(--color-paper)] shadow-floating p-0.5 animate-popover-enter"
          >
            {filtered.length === 0 ? (
              <div className="px-2 py-1.5 text-[13px] text-[var(--color-graphite)]">
                {emptyText}
              </div>
            ) : (
              filtered.map((opt, idx) => {
                const isSelected = opt === value;
                const isHighlighted = idx === activeIdx;
                return (
                  <button
                    key={opt}
                    data-opt-idx={idx}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onMouseEnter={() => setActiveIdx(idx)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      onChange(opt);
                      setOpen(false);
                      setFilterMode(false);
                    }}
                    className={`w-full flex items-center justify-between gap-2 px-2 py-1 rounded-[var(--radius-chip)] text-left transition-colors cursor-pointer ${
                      isHighlighted
                        ? 'bg-[var(--color-veil-hover)] text-[var(--color-ink)]'
                        : 'text-[var(--color-ink)] hover:bg-[var(--color-veil)]'
                    }`}
                  >
                    <span className="text-[13px] truncate">{opt}</span>
                    {isSelected && (
                      <Check
                        className="w-3.5 h-3.5 text-[var(--color-ink)] shrink-0"
                        strokeWidth={2}
                        aria-hidden="true"
                      />
                    )}
                  </button>
                );
              })
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
