import { Check } from 'lucide-react';
import { type ReactNode, useId } from 'react';
import { HelpTip } from './tip.js';

export function Switch({
  checked,
  onChange,
  label,
  help,
  disabled = false,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  help?: string;
  disabled?: boolean;
  /** Names a switch without a visible label. */
  ariaLabel?: string;
}) {
  const id = useId();
  return (
    <div className="inline-flex items-center gap-2.5">
      <button
        id={id}
        type="button"
        role="switch"
        aria-label={ariaLabel}
        aria-checked={checked}
        disabled={disabled}
        onClick={() => !disabled && onChange(!checked)}
        className={`relative inline-flex h-4 w-6 shrink-0 items-center rounded-[4px] shadow-[inset_0_0_0_0.5px_rgb(0_0_0/14%),inset_0_1px_1px_rgb(0_0_0/8%)] transition-colors duration-150 cursor-pointer before:absolute before:-inset-2 disabled:opacity-45 disabled:cursor-not-allowed ${
          checked ? 'bg-[var(--color-accent)]' : 'bg-[var(--color-track)] hover:bg-[#cfcfcf]'
        }`}
      >
        <span
          className={`pointer-events-none inline-block h-3 w-3 rounded-[2px] bg-white shadow-[0_0.5px_0.5px_rgb(0_0_0/40%)] transition-transform duration-150 ease-[var(--ease-out-expo)] ${
            checked ? 'translate-x-[10px]' : 'translate-x-[2px]'
          }`}
        />
      </button>
      {label && (
        <span className="inline-flex items-center gap-1 text-[13px] text-[var(--color-ink)] select-none">
          <label htmlFor={id} className="cursor-pointer">
            {label}
          </label>
          {help && <HelpTip content={help} />}
        </span>
      )}
    </div>
  );
}

const BOX =
  'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] transition-colors duration-150';
const boxLook = (checked: boolean) =>
  checked
    ? 'bg-[var(--color-accent)] text-white shadow-[inset_0_0_0_0.5px_rgb(0_0_0/20%)]'
    : 'bg-[var(--color-paper)] shadow-control';
const TICK = <Check className="w-3 h-3" strokeWidth={2.5} aria-hidden="true" />;

/** How a checkbox looks, for a row that is one as a whole and brings its own input. */
export function CheckMark({ checked }: { checked: boolean }) {
  return <span className={`${BOX} ${boxLook(checked)}`}>{checked && TICK}</span>;
}

export function Checkbox({
  checked,
  onChange,
  avatar,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Before the label. */
  avatar?: ReactNode;
  label?: string;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="inline-flex items-center gap-2">
      <label
        htmlFor={id}
        className={`relative ${BOX} has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[var(--color-ring)] ${
          disabled ? 'opacity-45 cursor-not-allowed' : 'cursor-pointer'
        } ${boxLook(checked)} ${checked ? '' : 'hover:bg-[#f7f7f7]'}`}
      >
        <input
          id={id}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
          className="sr-only"
        />
        {checked && TICK}
      </label>
      {label && (
        <label
          htmlFor={id}
          className={`inline-flex items-center gap-1.5 text-[13px] text-[var(--color-ink)] select-none ${disabled ? 'opacity-45' : 'cursor-pointer'}`}
        >
          {avatar}
          {label}
        </label>
      )}
    </div>
  );
}

/** A small inline choice. */
export function SegmentedToggle<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
  ariaLabel: string;
}) {
  return (
    <fieldset
      aria-label={ariaLabel}
      className="inline-flex items-center h-7 pointer-coarse:h-9 m-0 min-w-0 p-0.5 rounded-[var(--radius-control)] bg-[var(--color-inset)] shadow-[inset_0_0_0_0.5px_rgb(0_0_0/8%)]"
    >
      {options.map((opt) => {
        const active = value === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={active}
            onClick={() => {
              if (!active) onChange(opt.value);
            }}
            className={`h-full px-2 rounded-[var(--radius-chip)] text-[13px] font-medium whitespace-nowrap transition-[background-color,color,box-shadow] duration-150 ease-[var(--ease-out-expo)] cursor-pointer ${
              active
                ? 'bg-[var(--color-paper)] shadow-raised text-[var(--color-ink)]'
                : 'text-[var(--color-graphite)] hover:text-[var(--color-ink)]'
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </fieldset>
  );
}
