import { ArrowDown, ArrowUp } from 'lucide-react';
import { folderOf } from '../../api/files.js';
import { factsOf } from '../../components/files.js';
import { RowMenu } from '../../components/RowMenu.js';
import { formatBytes, formatShortDateTime } from '../format.js';
import { clicked, dragPropsOf, type Entries, ItemFace, PickBox, useDrawn } from './entries.js';
import type { FileItem } from './places.js';
import { SORT_LABELS, type Sorting, type SortKey, sortedBy } from './sorting.js';

const HEAD =
  'sticky top-0 z-10 h-8 p-0 bg-[var(--color-paper)] border-b border-[var(--color-divider)] font-medium text-[var(--color-faint)]';
const CELL = 'border-b border-[var(--color-hairline)]';
/** Columns that have no room beside the names; their facts stand under the name then. */
const WIDE = 'hidden @lg:table-cell';

function SortHead({
  by,
  sorting,
  onSort,
  className,
}: {
  by: SortKey;
  sorting: Sorting;
  onSort: (sorting: Sorting) => void;
  className: string;
}) {
  const active = sorting.key === by;
  const Arrow = sorting.descending ? ArrowDown : ArrowUp;
  return (
    <th
      aria-sort={active ? (sorting.descending ? 'descending' : 'ascending') : undefined}
      className={`${HEAD} ${className}`}
    >
      <button
        type="button"
        onClick={() => onSort(sortedBy(sorting, by))}
        className={`inline-flex items-center gap-1 h-6 pointer-coarse:h-8 px-1.5 -mx-1.5 rounded-[var(--radius-chip)] whitespace-nowrap transition-colors hover:bg-[var(--color-veil)] hover:text-[var(--color-ink)] cursor-pointer ${
          active ? 'text-[var(--color-ink)]' : ''
        }`}
      >
        {SORT_LABELS[by]}
        {active && <Arrow className="w-3 h-3" strokeWidth={2} aria-hidden="true" />}
      </button>
    </th>
  );
}

function Row({ item, entries }: { item: FileItem; entries: Entries }) {
  const { place, selected, onOpenFolder, onPick, menuOf } = entries;
  const checked = selected.has(item.path);
  const facts = factsOf(item);
  return (
    <tr
      {...dragPropsOf(entries, item)}
      className={`transition-colors ${checked ? 'bg-[var(--color-inset)]' : 'hover:bg-[var(--color-veil)]'}`}
    >
      <td className={`${CELL} relative`}>
        <PickBox
          label={`选择「${item.name}」`}
          checked={checked}
          onPick={(range) => onPick(item, range)}
        />
      </td>
      <td className={`${CELL} relative p-0`}>
        <div className="flex items-center gap-2.5 min-h-12 py-1.5 pr-2">
          <span className="shrink-0 grid place-items-center size-9 overflow-hidden rounded-[var(--radius-control)] bg-[var(--color-inset)]">
            <ItemFace place={place} item={item} />
          </span>
          <div className="min-w-0">
            {/* The button reaches over the whole cell. */}
            <button
              type="button"
              title={item.name}
              onClick={(e) => clicked(entries, item, e)}
              className="block max-w-full text-left font-medium cursor-pointer outline-none after:absolute after:inset-0 after:rounded-[var(--radius-control)] focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-[var(--color-ring)]"
            >
              <span className="line-clamp-2 [overflow-wrap:anywhere]">{item.name}</span>
            </button>
            {onOpenFolder && (
              <button
                type="button"
                title="打开所在文件夹"
                onClick={() => onOpenFolder(item)}
                className="relative z-1 block max-w-full truncate text-[12px] leading-[18px] pointer-coarse:leading-6 text-[var(--color-graphite)] hover:text-[var(--color-ink)] hover:underline cursor-pointer"
              >
                {folderOf(item.path) || '最上层'}
              </button>
            )}
            {facts && (
              <span className="block @lg:hidden text-[12px] leading-4 tabular-nums text-[var(--color-graphite)]">
                {facts}
              </span>
            )}
          </div>
        </div>
      </td>
      <td
        className={`${CELL} ${WIDE} px-3 text-right tabular-nums whitespace-nowrap text-[var(--color-graphite)]`}
      >
        {item.byteLength !== null && formatBytes(item.byteLength)}
      </td>
      <td
        className={`${CELL} ${WIDE} px-3 tabular-nums whitespace-nowrap text-[var(--color-graphite)]`}
        title={item.modifiedAt === null ? undefined : new Date(item.modifiedAt).toLocaleString()}
      >
        {item.modifiedAt !== null && formatShortDateTime(item.modifiedAt)}
      </td>
      <td className={`${CELL} pr-2 text-right`}>
        <RowMenu label={`「${item.name}」`} items={menuOf(item)} />
      </td>
    </tr>
  );
}

export function FileList({
  entries,
  sorting,
  onSort,
  onPickAll,
}: {
  entries: Entries;
  sorting: Sorting;
  onSort: (sorting: Sorting) => void;
  /** Ticks everything, or nothing when all of it is ticked. */
  onPickAll: () => void;
}) {
  const { items, selected } = entries;
  const { drawn, endRef } = useDrawn();
  return (
    <table className="w-full table-fixed border-separate border-spacing-0 text-left text-[13px] leading-5 select-none">
      <thead>
        <tr>
          <th className={`${HEAD} w-10 md:w-12`}>
            <PickBox
              label="全选"
              checked={items.length > 0 && items.every((item) => selected.has(item.path))}
              onPick={onPickAll}
            />
          </th>
          <SortHead by="name" sorting={sorting} onSort={onSort} className="" />
          <SortHead
            by="size"
            sorting={sorting}
            onSort={onSort}
            className={`${WIDE} w-24 !px-3 text-right`}
          />
          <SortHead by="time" sorting={sorting} onSort={onSort} className={`${WIDE} w-32 !px-3`} />
          <th className={`${HEAD} w-11`}>
            <span className="sr-only">操作</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {items.slice(0, drawn).map((item) => (
          <Row key={item.path} item={item} entries={entries} />
        ))}
        {drawn < items.length && (
          <tr key={drawn} ref={endRef}>
            <td colSpan={5} className="h-12" />
          </tr>
        )}
      </tbody>
    </table>
  );
}
