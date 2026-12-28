import { ChevronRight } from 'lucide-react';
import { type ReactNode, useId, useState } from 'react';
import { NumberStepper, Slider } from '../../components/ui/input.js';
import { SettingGroup, SettingRow } from '../../components/ui/page.js';
import { editedNumber, otherDefault, type ParamSource, shownNumber, withNumber } from './params.js';

/** Shows a threshold as less or more, for its number says little by itself. */
function ThresholdSlider<K extends string>({ source, name }: { source: ParamSource<K>; name: K }) {
  const { label, min, max, step } = source.specs[name];
  const steps = Math.round((max - min) / step);
  const placeOf = (threshold: number) => Math.round((max - threshold) / step);
  const place = placeOf(editedNumber(source, name));
  // The saved number may lie between two places; back at its own the slider changes nothing.
  const saved = shownNumber(source.currentOf(name));
  const thresholdAt = (to: number) =>
    to === placeOf(saved) ? saved : shownNumber(max - to * step);
  return (
    <div className="flex items-center gap-2.5 w-44 sm:w-[250px] text-[12px] text-[var(--color-graphite)]">
      <span aria-hidden="true">少</span>
      <Slider
        ariaLabel={label}
        valueText={`${Math.round((place / steps) * 100)}%`}
        value={place}
        max={steps}
        mark={placeOf(source.defaultOf(name))}
        onChange={(next) => source.onEdit(withNumber(source, name, thresholdAt(next)))}
      />
      <span aria-hidden="true">多</span>
    </div>
  );
}

/** The control of one number, with the way back to its default while it shows another one. */
function ParamControl<K extends string>({ source, name }: { source: ParamSource<K>; name: K }) {
  const { label, min, max, step, precision, isThreshold } = source.specs[name];
  const value = editedNumber(source, name);
  const fallback = otherDefault(source, name);
  return (
    <div className="flex flex-col items-end gap-1">
      {isThreshold ? (
        <ThresholdSlider source={source} name={name} />
      ) : (
        <NumberStepper
          ariaLabel={label}
          value={value}
          min={min}
          max={max}
          step={step}
          precision={precision}
          // Leaving the box sends the shown number again, which is not an edit.
          onChange={(next) => {
            if (next !== value) source.onEdit(withNumber(source, name, next));
          }}
        />
      )}
      {/* Beside the text the slider is centred, and must not move while it is dragged. */}
      {(fallback !== null || isThreshold) && (
        <div
          className={`flex items-center gap-1.5 text-[12px] leading-[18px] text-[var(--color-graphite)] tabular-nums ${fallback === null ? 'max-sm:hidden invisible' : ''}`}
        >
          {!isThreshold && (
            <>
              <span>默认 {fallback}</span>
              <span aria-hidden="true">·</span>
            </>
          )}
          <button
            type="button"
            aria-label={`${label}：恢复默认`}
            onClick={() => source.onEdit({ ...source.edits, [name]: null })}
            className="text-[var(--color-ink)] underline underline-offset-2 decoration-[var(--color-input-edge)] hover:decoration-[var(--color-ink)] cursor-pointer"
          >
            恢复默认
          </button>
        </div>
      )}
    </div>
  );
}

/** One number as a row of a SettingGroup. */
export function ParamRow<K extends string>({
  source,
  name,
  detail,
  children,
}: {
  source: ParamSource<K>;
  name: K;
  /** Under the description. */
  detail?: ReactNode;
  /** Under the row, as wide as it is. */
  children?: ReactNode;
}) {
  const { label, description } = source.specs[name];
  return (
    <div data-setting={name}>
      <SettingRow
        compact
        label={label}
        description={
          <>
            {description}
            {detail}
          </>
        }
      >
        <ParamControl source={source} name={name} />
      </SettingRow>
      {children}
    </div>
  );
}

export function ParamRows<K extends string>({
  source,
  keys,
}: {
  source: ParamSource<K>;
  keys: readonly K[];
}) {
  return keys.map((key) => <ParamRow key={key} source={source} name={key} />);
}

/** Numbers of one kind side by side, each only a name and its box. */
export function ParamGrid<K extends string>({
  label,
  source,
  keys,
}: {
  /** What the numbers are, for a screen reader: their own names do not say it. */
  label: string;
  source: ParamSource<K>;
  keys: readonly K[];
}) {
  return (
    <fieldset
      aria-label={label}
      className="grid grid-cols-1 sm:grid-cols-2 gap-x-10 gap-y-3 m-0 p-0"
    >
      {keys.map((key) => (
        <div key={key} className="flex items-start justify-between gap-4">
          <span className="leading-7 pointer-coarse:leading-9 text-[13px] font-medium">
            {source.specs[key].label}
          </span>
          <ParamControl source={source} name={key} />
        </div>
      ))}
    </fieldset>
  );
}

/** Settings that are seldom touched, named on the line that opens them. */
export function MoreSettings({
  names,
  startsOpen,
  children,
}: {
  names: readonly string[];
  /** One of them is not at its default, or is what the owner came for. */
  startsOpen: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(startsOpen);
  const id = useId();
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((v) => !v)}
        className="-mx-1.5 min-h-7 pointer-coarse:min-h-9 px-1.5 inline-flex items-center gap-1 rounded-[var(--radius-control)] text-[13px] text-left font-medium text-[var(--color-graphite)] hover:text-[var(--color-ink)] hover:bg-[var(--color-veil)] transition-colors cursor-pointer"
      >
        <ChevronRight
          className={`w-3.5 h-3.5 shrink-0 transition-transform duration-150 ${open ? 'rotate-90' : ''}`}
          strokeWidth={1.75}
          aria-hidden="true"
        />
        更多：{names.join('、')}
      </button>
      <div id={id} hidden={!open} className="pt-2.5">
        {open && <SettingGroup>{children}</SettingGroup>}
      </div>
    </div>
  );
}
