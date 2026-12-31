import { type DragEvent, type MouseEvent, useCallback, useState } from 'react';
import { thumbUrl } from '../../api/files.js';
import { hasThumb } from '../../components/file-kinds.js';
import { FileFace, iconOf } from '../../components/files.js';
import type { MenuItem } from '../../components/menu.js';
import { CheckMark } from '../../components/ui/toggle.js';
import { CAN_DRAG, goalOf } from './drag.js';
import { type FileItem, wayOf } from './places.js';

/** What the list and the grid need of the page. */
export interface Entries {
  place: string;
  items: readonly FileItem[];
  selected: ReadonlySet<string>;
  /** Set for the results of a search: opens the folder an item is in. */
  onOpenFolder: ((item: FileItem) => void) | null;
  onOpen: (item: FileItem) => void;
  /** Ticks or unticks an item, or with Shift everything up to it. */
  onPick: (item: FileItem, range: boolean) => void;
  onDrag: (item: FileItem, e: DragEvent) => void;
  menuOf: (item: FileItem) => ReadonlyArray<MenuItem | false>;
}

/** Lets an item be dragged, and a folder take what is dropped on it. */
export const dragPropsOf = ({ place, onDrag }: Entries, item: FileItem) => ({
  draggable: CAN_DRAG,
  onDragStart: (e: DragEvent) => onDrag(item, e),
  ...(item.isDirectory && goalOf({ place, way: wayOf(item.path) })),
});

/** Opens the item, or ticks it with the keys that do so in other file managers. */
export function clicked({ onOpen, onPick }: Entries, item: FileItem, e: MouseEvent): void {
  if (e.shiftKey || e.ctrlKey || e.metaKey) onPick(item, e.shiftKey);
  else onOpen(item);
}

/** The picture or icon of an item, with `large` for a tile. */
export function ItemFace({
  place,
  item,
  large = false,
}: {
  place: string;
  item: FileItem;
  large?: boolean;
}) {
  const src =
    !item.isDirectory && hasThumb(item.name)
      ? thumbUrl(place, item.path, large ? 256 : 96, item.modifiedAt)
      : null;
  return <FileFace src={src} icon={iconOf(item)} large={large} />;
}

/** A checkbox that fills the element around it, which is easier to hit than its mark. */
export function PickBox({
  label,
  checked,
  onPick,
}: {
  label: string;
  checked: boolean;
  onPick: (range: boolean) => void;
}) {
  return (
    <span className="absolute inset-0 grid place-items-center rounded-[var(--radius-control)] has-[:focus-visible]:outline-2 has-[:focus-visible]:-outline-offset-2 has-[:focus-visible]:outline-[var(--color-ring)]">
      <CheckMark checked={checked} />
      <input
        type="checkbox"
        aria-label={label}
        className="absolute inset-0 size-full m-0 opacity-0 cursor-pointer"
        checked={checked}
        // The change itself does not say whether Shift is down.
        onChange={() => {}}
        onClick={(e) => onPick(e.shiftKey)}
      />
    </span>
  );
}

const DRAWN_AT_ONCE = 200;

/** How many of a long list are drawn. The rest come as `endRef`, at the end of it, is reached. */
export function useDrawn(step = DRAWN_AT_ONCE) {
  const [drawn, setDrawn] = useState(step);
  const endRef = useCallback(
    (end: HTMLElement | null) => {
      if (end === null) return;
      const observer = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setDrawn((n) => n + step);
      });
      observer.observe(end);
      return () => observer.disconnect();
    },
    [step],
  );
  return { drawn, endRef };
}
