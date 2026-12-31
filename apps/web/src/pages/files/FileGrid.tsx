import { folderOf } from '../../api/files.js';
import { factsOf } from '../../components/files.js';
import { RowMenu } from '../../components/RowMenu.js';
import { clicked, dragPropsOf, type Entries, ItemFace, PickBox, useDrawn } from './entries.js';
import type { FileItem } from './places.js';

function Tile({ item, entries }: { item: FileItem; entries: Entries }) {
  const { place, selected, onOpenFolder, onPick, menuOf } = entries;
  const checked = selected.has(item.path);
  return (
    <li
      {...dragPropsOf(entries, item)}
      className={`relative min-w-0 p-1.5 rounded-[var(--radius-panel)] transition-colors ${
        checked ? 'bg-[var(--color-inset)]' : 'hover:bg-[var(--color-veil)]'
      }`}
    >
      <span className="grid place-items-center aspect-square overflow-hidden rounded-[var(--radius-control)] bg-[var(--color-inset)]">
        <ItemFace place={place} item={item} large />
      </span>
      <div className="flex items-start gap-1 pt-1.5 pl-0.5">
        <div className="flex-1 min-w-0">
          {/* The button reaches over the whole tile. */}
          <button
            type="button"
            title={item.name}
            onClick={(e) => clicked(entries, item, e)}
            className="block max-w-full text-left leading-[18px] font-medium cursor-pointer outline-none after:absolute after:inset-0 after:rounded-[var(--radius-panel)] focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-[var(--color-ring)]"
          >
            <span className="line-clamp-2 [overflow-wrap:anywhere]">{item.name}</span>
          </button>
          {onOpenFolder ? (
            <button
              type="button"
              title="打开所在文件夹"
              onClick={() => onOpenFolder(item)}
              className="relative z-1 block max-w-full truncate text-[12px] leading-[18px] pointer-coarse:leading-6 text-[var(--color-graphite)] hover:text-[var(--color-ink)] hover:underline cursor-pointer"
            >
              {folderOf(item.path) || '最上层'}
            </button>
          ) : (
            <span className="block truncate text-[12px] leading-4 tabular-nums text-[var(--color-graphite)]">
              {factsOf(item)}
            </span>
          )}
        </div>
        <span className="relative z-1 -mr-1">
          <RowMenu label={`「${item.name}」`} items={menuOf(item)} />
        </span>
      </div>
      <span className="absolute top-1.5 left-1.5 z-1 size-8 pointer-coarse:size-10">
        <PickBox
          label={`选择「${item.name}」`}
          checked={checked}
          onPick={(range) => onPick(item, range)}
        />
      </span>
    </li>
  );
}

export function FileGrid({ entries }: { entries: Entries }) {
  const { drawn, endRef } = useDrawn();
  return (
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(112px,1fr))] @2xl:grid-cols-[repeat(auto-fill,minmax(168px,1fr))] gap-2 p-3 md:px-4 select-none">
      {entries.items.slice(0, drawn).map((item) => (
        <Tile key={item.path} item={item} entries={entries} />
      ))}
      {drawn < entries.items.length && <li key={drawn} ref={endRef} className="h-12" />}
    </ul>
  );
}
