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

export interface SelectOption {
  value: string;
  label: string;
  hint?: string;
}

export function Select({
  value,
  onChange,
  options,
  placeholder = '请选择',
  disabled = false,
  size = 'md',
  className = '',
  ariaLabel,
}: {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  placeholder?: string;
  disabled?: boolean;
  size?: 'sm' | 'md';
  className?: string;
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [menuPos, setMenuPos] = useState<{
    top: number;
    left: number;
    width: number;
    openUp: boolean;
  } | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();

  const selected = options.find((o) => o.value === value);

  const updatePos = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    const openUp = spaceBelow < 220 && spaceAbove > spaceBelow;
    const width = Math.max(rect.width, 148);
    const left = Math.max(8, Math.min(window.innerWidth - width - 8, rect.left));
    setMenuPos({
      top: openUp ? rect.top - 4 : rect.bottom + 4,
      left,
      width,
      openUp,
    });
  }, []);

  const show = () => {
    const current = options.findIndex((o) => o.value === value);
    setActiveIdx(Math.max(0, current));
    setOpen(true);
  };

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
      if (triggerRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const moveHighlight = (dir: 1 | -1) => {
    if (options.length > 0) setActiveIdx((activeIdx + dir + options.length) % options.length);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        show();
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveHighlight(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveHighlight(-1);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const opt = options[activeIdx];
      if (opt) {
        onChange(opt.value);
        setOpen(false);
      }
    } else if (e.key === 'Tab') {
      setOpen(false);
    }
  };

  const heightCls =
    size === 'sm'
      ? 'h-6 pointer-coarse:h-8 px-2 rounded-[var(--radius-chip)]'
      : 'h-7 pointer-coarse:h-9 px-2 rounded-[var(--radius-control)]';

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? listboxId : undefined}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => !disabled && (open ? setOpen(false) : show())}
        onKeyDown={handleKeyDown}
        className={`w-full inline-flex items-center justify-between gap-2 bg-[var(--color-paper)] text-[13px] text-left shadow-control transition-colors duration-150 hover:bg-[#f7f7f7] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer ${heightCls} ${className}`}
      >
        <span
          className={`truncate ${selected ? 'text-[var(--color-ink)]' : 'text-[var(--color-faint)]'}`}
        >
          {selected ? selected.label : placeholder}
        </span>
        <ChevronDown
          className={`w-3.5 h-3.5 text-[var(--color-graphite)] shrink-0 transition-transform duration-150 ${
            open ? 'rotate-180' : ''
          }`}
          strokeWidth={1.75}
          aria-hidden="true"
        />
      </button>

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
            {options.length === 0 ? (
              <div className="px-2 py-1.5 text-[13px] text-[var(--color-graphite)]">没有可选项</div>
            ) : (
              options.map((opt, idx) => {
                const isSelected = opt.value === value;
                const isHighlighted = idx === activeIdx;
                return (
                  <button
                    key={opt.value}
                    data-opt-idx={idx}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onMouseEnter={() => setActiveIdx(idx)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      onChange(opt.value);
                      setOpen(false);
                      triggerRef.current?.focus();
                    }}
                    className={`w-full flex items-center justify-between gap-2 px-2 py-1 rounded-[var(--radius-chip)] text-left text-[13px] transition-colors cursor-pointer ${
                      isHighlighted
                        ? 'bg-[var(--color-veil-hover)] text-[var(--color-ink)]'
                        : 'text-[var(--color-ink)] hover:bg-[var(--color-veil)]'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-normal">{opt.label}</div>
                      {opt.hint && (
                        <div className="text-[12px] text-[var(--color-graphite)] truncate">
                          {opt.hint}
                        </div>
                      )}
                    </div>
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

/** A Select that filters a list, with its label in front. `className` sets its width. */
export function FilterSelect({
  label,
  className,
  value,
  options,
  onChange,
}: {
  label: string;
  className: string;
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
}) {
  return (
    <div className="flex items-center gap-2 min-w-0">
      <span className="text-[13px] text-[var(--color-graphite)] whitespace-nowrap">{label}</span>
      {/* The trigger fills its parent, so the width sits on a wrapper; a long name is truncated
          instead of widening the page. */}
      <div className={`min-w-0 ${className}`}>
        <Select ariaLabel={label} value={value} options={options} onChange={onChange} />
      </div>
    </div>
  );
}
