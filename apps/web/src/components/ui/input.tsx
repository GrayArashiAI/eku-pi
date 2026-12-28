import { Minus, Plus, Search, Upload } from 'lucide-react';
import {
  type ComponentProps,
  type CSSProperties,
  type InputHTMLAttributes,
  type ReactNode,
  type TextareaHTMLAttributes,
  useRef,
  useState,
} from 'react';
import { HelpTip } from './tip.js';

export function Input({ className = '', ...rest }: ComponentProps<'input'>) {
  return (
    <input
      className={`h-7 pointer-coarse:h-9 w-full rounded-[var(--radius-control)] bg-[var(--color-paper)] px-2 text-[16px] sm:text-[13px] text-[var(--color-ink)] placeholder:text-[var(--color-faint)] shadow-control disabled:opacity-50 ${className}`}
      {...rest}
    />
  );
}

/** An Input that searches a list. */
export function SearchInput({ className = '', ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div className={`relative ${className}`}>
      <Search
        className="absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-[var(--color-faint)] pointer-events-none"
        strokeWidth={1.75}
        aria-hidden="true"
      />
      <Input type="search" className="pl-7!" {...rest} />
    </div>
  );
}

export function Textarea({ className = '', ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      className={`w-full rounded-[var(--radius-control)] bg-[var(--color-paper)] px-2 py-1.5 text-[16px] sm:text-[13px] text-[var(--color-ink)] placeholder:text-[var(--color-faint)] shadow-control disabled:opacity-50 ${className}`}
      {...rest}
    />
  );
}

export function Field({
  label,
  description,
  hint,
  help,
  children,
}: {
  label: string;
  /** Between the label and the control, for a long one. */
  description?: string;
  /** Under the control. */
  hint?: string;
  help?: string;
  children: ReactNode;
}) {
  return (
    <div className="block space-y-1.5">
      <div>
        <div className="flex items-center gap-1.5 text-[13px] leading-5 font-medium text-[var(--color-ink)]">
          <span>{label}</span>
          {help && <HelpTip content={help} />}
        </div>
        {description && (
          <p className="text-[13px] leading-5 text-[var(--color-graphite)]">{description}</p>
        )}
      </div>
      {children}
      {hint && <div className="text-[12px] text-[var(--color-graphite)]">{hint}</div>}
    </div>
  );
}

export function FilePicker({
  file,
  accept,
  placeholder = '选择图片',
  disabled,
  onChange,
}: {
  file: File | null;
  accept?: string;
  placeholder?: string;
  disabled?: boolean;
  onChange: (file: File | null) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <div className="w-full">
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        disabled={disabled}
        className="sr-only"
        onChange={(e) => {
          onChange(e.target.files?.[0] ?? null);
          e.target.value = '';
        }}
      />
      <button
        type="button"
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
        className="h-7 pointer-coarse:h-9 w-full inline-flex items-center gap-2 rounded-[var(--radius-control)] bg-[var(--color-paper)] px-2 text-[13px] text-left shadow-control hover:enabled:bg-[#f7f7f7] transition-colors cursor-pointer disabled:cursor-default"
      >
        <Upload
          className="w-3.5 h-3.5 text-[var(--color-graphite)] shrink-0"
          strokeWidth={1.75}
          aria-hidden="true"
        />
        <span
          className={`truncate ${file ? 'text-[var(--color-ink)]' : 'text-[var(--color-faint)]'}`}
        >
          {file ? file.name : placeholder}
        </span>
      </button>
    </div>
  );
}

/** From 0 to `max` in whole steps, with a notch at `mark`. */
export function Slider({
  value,
  max,
  mark,
  onChange,
  ariaLabel,
  valueText,
}: {
  value: number;
  max: number;
  mark?: number;
  onChange: (value: number) => void;
  ariaLabel: string;
  /** What a screen reader says for the value. */
  valueText: string;
}) {
  // The middle of the thumb, which stays inside the track.
  const placeOf = (step: number) => `calc(8px + (100% - 16px) * ${step / max})`;
  return (
    <span className="relative flex flex-1 items-center">
      {mark !== undefined && (
        <span
          aria-hidden="true"
          className="absolute w-px h-3 bg-[var(--color-faint)]"
          style={{ left: placeOf(mark) }}
        />
      )}
      <input
        type="range"
        className="slider"
        aria-label={ariaLabel}
        aria-valuetext={valueText}
        min={0}
        max={max}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        style={{ '--filled': placeOf(value) } as CSSProperties}
      />
    </span>
  );
}

export function NumberStepper({
  value,
  onChange,
  min,
  max,
  step,
  presets,
  ariaLabel,
  precision = 2,
}: {
  value: number;
  onChange: (value: number) => void;
  min: number;
  max: number;
  step: number;
  /** Multiples that are often set, as buttons under the box. */
  presets?: number[];
  /** Accessible name of the number input; pass the field label. */
  ariaLabel: string;
  /** Decimal places kept after clamping. */
  precision?: number;
}) {
  const [draft, setDraft] = useState<string>(String(value));
  const lastProp = useRef(value);
  /** What the text in the input was taken for, while it is being typed. */
  const typed = useRef<number | null>(null);

  if (lastProp.current !== value) {
    lastProp.current = value;
    // The text on the way to a number, such as `0.`, stays as it was typed.
    if (value !== typed.current) setDraft(String(value));
  }

  const clampRound = (n: number) => {
    const clamped = Math.max(min, Math.min(max, n));
    const factor = 10 ** precision;
    return Math.round(clamped * factor) / factor;
  };

  const adjust = (delta: number) => {
    const next = clampRound(value + delta);
    onChange(next);
    setDraft(String(next));
  };

  /** Shows the number the text was taken for. */
  const settle = () => {
    const edited = typed.current !== null;
    typed.current = null;
    // A stored number may have more digits than the box takes; leaving the box keeps it.
    if (!edited && draft === String(value)) return;
    const parsed = Number(draft);
    const next = Number.isNaN(parsed) || draft.trim() === '' ? value : clampRound(parsed);
    onChange(next);
    setDraft(String(next));
  };

  return (
    <div className="space-y-2">
      <div className="inline-flex items-center h-7 pointer-coarse:h-9 rounded-[var(--radius-control)] bg-[var(--color-paper)] shadow-control overflow-hidden has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-1 has-[input:focus-visible]:outline-[var(--color-ring)]">
        <button
          type="button"
          aria-label={`${ariaLabel}：减小`}
          disabled={value <= min}
          onClick={() => adjust(-step)}
          className="h-full px-2 pointer-coarse:px-3 text-[var(--color-graphite)] hover:text-[var(--color-ink)] hover:bg-[var(--color-veil)] disabled:opacity-35 transition-colors cursor-pointer"
        >
          <Minus className="w-3.5 h-3.5" strokeWidth={1.75} />
        </button>
        <input
          type="text"
          inputMode="decimal"
          aria-label={ariaLabel}
          value={draft}
          onChange={(e) => {
            const raw = e.target.value;
            setDraft(raw);
            const parsed = Number(raw);
            if (!Number.isNaN(parsed) && raw.trim() !== '') {
              typed.current = clampRound(parsed);
              onChange(typed.current);
            }
          }}
          onBlur={settle}
          // Enter submits the form around it without leaving the box.
          onKeyDown={(e) => {
            if (e.key === 'Enter') settle();
          }}
          // Grows with the digits, so byte counts in the hundreds of millions stay readable.
          style={{ width: `calc(${Math.max(draft.length, 6)}ch + 16px)` }}
          className="h-full text-center text-[16px] sm:text-[13px] tabular-nums bg-transparent text-[var(--color-ink)] focus:outline-none border-x border-[var(--color-hairline)]"
        />
        <button
          type="button"
          aria-label={`${ariaLabel}：增大`}
          disabled={value >= max}
          onClick={() => adjust(step)}
          className="h-full px-2 pointer-coarse:px-3 text-[var(--color-graphite)] hover:text-[var(--color-ink)] hover:bg-[var(--color-veil)] disabled:opacity-35 transition-colors cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" strokeWidth={1.75} />
        </button>
      </div>
      {presets && presets.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {presets.map((p) => {
            const active = Math.abs(value - p) < 0.001;
            return (
              <button
                key={p}
                type="button"
                onClick={() => {
                  onChange(p);
                  setDraft(String(p));
                }}
                className={`h-6 pointer-coarse:h-8 px-2 rounded-[var(--radius-chip)] text-[12px] tabular-nums transition-colors cursor-pointer ${
                  active
                    ? 'bg-[var(--color-contrast)] text-[var(--color-ink-inverse)]'
                    : 'bg-[var(--color-paper)] text-[var(--color-graphite)] shadow-control hover:text-[var(--color-ink)] hover:bg-[#f7f7f7]'
                }`}
              >
                {`${p}×`}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
