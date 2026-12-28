import { type KeyboardEvent, useState } from 'react';
import { axisTicks, type ChartData, type SeriesTone } from './overview-view.js';

const FILL: Record<SeriesTone, string> = {
  rest: 'bg-[var(--color-chart-rest)]',
  accent: 'bg-[var(--color-accent)]',
  contrast: 'bg-[var(--color-contrast)]',
};

const total = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

/** Columns over time; pointing at one, or the arrow keys, tell what it stands for. */
export function BarChart({
  label,
  data,
  note,
}: {
  label: string;
  data: ChartData;
  /** One figure about all columns, under them. */
  note: string;
}) {
  const [active, setActive] = useState<number | null>(null);
  const { columns, series } = data;
  const ticks = axisTicks(Math.max(...columns.map((c) => total(c.values))), data.whole);
  const top = ticks.at(-1) ?? 1;
  const empty = columns.every((c) => total(c.values) === 0);
  const shown = active === null ? undefined : columns[active];
  const marked = columns.flatMap((column, i) => (column.tick === null ? [] : [i]));

  const onKeyDown = (e: KeyboardEvent) => {
    const last = columns.length - 1;
    const next: Record<string, number | null> = {
      ArrowLeft: Math.max(0, (active ?? last + 1) - 1),
      ArrowRight: Math.min(last, (active ?? -1) + 1),
      Escape: null,
    };
    const to = next[e.key];
    if (to === undefined) return;
    e.preventDefault();
    setActive(to);
  };

  return (
    <div>
      <div
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the arrow keys walk through the columns
        tabIndex={0}
        role="img"
        aria-label={shown ? describe(shown) : label}
        onKeyDown={onKeyDown}
        onBlur={() => setActive(null)}
        onPointerLeave={() => setActive(null)}
        className="relative h-[200px] mt-2 rounded-[2px]"
      >
        {ticks.map((tick) => (
          <div
            key={tick}
            className="absolute inset-x-0 h-0 flex items-center gap-2"
            style={{ bottom: `${(tick / top) * 100}%` }}
          >
            <span className="w-11 shrink-0 text-[11px] leading-none font-medium text-[var(--color-faint)] whitespace-nowrap">
              {empty && tick > 0 ? '' : data.formatAxis(tick, ticks[1] ?? 1)}
            </span>
            <span className="flex-1 h-px bg-[var(--color-hairline)]" />
          </div>
        ))}
        <div className="absolute inset-y-0 left-[52px] right-0 flex">
          {columns.map((column, i) => (
            <div
              key={column.key}
              onPointerEnter={() => setActive(i)}
              onPointerDown={() => setActive(i)}
              className={`flex-1 min-w-0 flex flex-col justify-end items-center px-px sm:px-[3px] ${
                i === active ? 'bg-[var(--color-veil)]' : ''
              }`}
            >
              <div
                className="w-full max-w-6 flex flex-col-reverse gap-px overflow-hidden rounded-t-[2px]"
                style={{ height: `${(total(column.values) / top) * 100}%` }}
              >
                {series.map((s, k) => {
                  const value = column.values[k] ?? 0;
                  return (
                    value > 0 && (
                      <span
                        key={s.label}
                        className={`min-h-px basis-0 ${FILL[s.tone]}`}
                        // Shares of 100: factors that add up to less than 1 would leave a gap.
                        style={{ flexGrow: (value / total(column.values)) * 100 }}
                      />
                    )
                  );
                })}
              </div>
            </div>
          ))}
        </div>
        {empty && (
          <p className="absolute inset-0 flex items-center justify-center text-[13px] text-[var(--color-graphite)]">
            这段时间没有数据
          </p>
        )}
        {shown && active !== null && !empty && (
          <div className="pointer-events-none absolute inset-y-0 left-[52px] right-0">
            <div
              className="absolute top-0 z-10 min-w-[9rem] rounded-[var(--radius-control)] bg-[var(--color-paper)] shadow-floating px-2.5 py-2 text-[12px] leading-[18px]"
              style={
                active < columns.length / 2
                  ? { left: `calc(${((active + 1) / columns.length) * 100}% + 6px)` }
                  : { right: `calc(${(1 - active / columns.length) * 100}% + 6px)` }
              }
            >
              <p className="text-[var(--color-graphite)] whitespace-nowrap">{shown.title}</p>
              {shown.rows.map((row) => (
                <p key={row.label} className="flex items-center gap-1.5 whitespace-nowrap">
                  {row.tone && <Key tone={row.tone} />}
                  <span className="text-[var(--color-graphite)]">{row.label}</span>
                  <span className="ml-auto pl-3 font-medium tabular-nums">{row.value}</span>
                </p>
              ))}
            </div>
          </div>
        )}
      </div>
      <div
        aria-hidden="true"
        className="mt-3.5 h-[22px] pl-[51px] rounded-[var(--radius-panel)] border border-[var(--color-hairline)] bg-[var(--color-inset)] text-[11px] leading-5 font-medium text-[var(--color-faint)]"
      >
        <div className="relative h-full">
          {columns.map(
            (column, i) =>
              column.tick !== null && (
                <span
                  key={column.key}
                  className={`absolute whitespace-nowrap ${
                    i === columns.length - 1 ? 'right-1.5' : '-translate-x-1/2'
                  } ${marked.indexOf(i) % 2 === 1 ? 'max-sm:hidden' : ''}`}
                  style={
                    i === columns.length - 1
                      ? undefined
                      : { left: `${((i + 0.5) / columns.length) * 100}%` }
                  }
                >
                  {column.tick}
                </span>
              ),
          )}
        </div>
      </div>
      <div className="mt-3.5 flex flex-wrap items-center justify-between gap-x-6 gap-y-1 text-[12px] leading-4 text-[var(--color-graphite)]">
        <span>{note}</span>
        <span className="flex flex-wrap items-center gap-x-5 gap-y-1">
          {series.map((s) => (
            <span key={s.label} className="inline-flex items-center gap-2">
              <Key tone={s.tone} />
              {s.label}
            </span>
          ))}
        </span>
      </div>
      <ul className="sr-only">
        {columns.map((column) => (
          <li key={column.key}>{describe(column)}</li>
        ))}
      </ul>
    </div>
  );
}

function Key({ tone }: { tone: SeriesTone }) {
  return <span className={`w-[3px] h-3 rounded-full ${FILL[tone]}`} />;
}

function describe(column: ChartData['columns'][number]): string {
  return `${column.title}：${column.rows.map((r) => `${r.label} ${r.value}`).join('，')}`;
}

/** How busy each column's time was, small enough for a table row. */
export function MiniBars({ values }: { values: readonly number[] }) {
  const max = Math.max(1, ...values);
  return (
    <span aria-hidden="true" className="inline-flex items-end gap-px w-[92px] h-4 shrink-0">
      {values.map((value, i) => (
        <span
          key={i}
          className={`flex-1 rounded-t-[1px] ${
            value > 0 ? 'bg-[var(--color-chart-rest)]' : 'bg-[var(--color-hairline)]'
          }`}
          style={{ height: value > 0 ? `${Math.max(12, (value / max) * 100)}%` : 1 }}
        />
      ))}
    </span>
  );
}
