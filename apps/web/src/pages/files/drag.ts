import { type DragEvent, useRef, useState } from 'react';
import { hasFiles, useStrayDropsIgnored } from '../../components/use-file-drop.js';
import { type FileItem, targetOf, type Where, whereFrom } from './places.js';
import { canTransfer, type Moving, type Transfer } from './transfer.js';

/** Marks a drag of the page's own files. */
const OWN_TYPE = 'application/x-eku-files';

/** On a touch screen a long press would start a drag, where it should do nothing. */
export const CAN_DRAG = window.matchMedia('(pointer: fine)').matches;

/** For an element that takes what is dropped on it into this folder. */
export const goalOf = (where: Where) => ({ 'data-goal': targetOf(where) });

/**
 * For the whole pane of the open folder, which takes files of this computer. The page's own can
 * be let go of there without anything happening.
 */
export const paneGoalOf = (where: Where) => ({ ...goalOf(where), 'data-pane': '' });

/** What letting go would do now. */
export interface Over {
  action: 'upload' | Transfer;
  to: Where;
  /** Anywhere on the pane, and not on one folder of it. */
  onPane: boolean;
}

/** A small label under the pointer, in place of a picture of the whole row. */
function showLabel(transfer: DataTransfer, items: readonly FileItem[]): void {
  const label = document.createElement('div');
  label.textContent = items.length === 1 ? (items[0]?.name ?? '') : `${items.length} 项`;
  label.className =
    'fixed top-0 left-0 -translate-y-full max-w-60 h-8 px-3 truncate rounded-full bg-[var(--color-paper)] text-[13px] leading-8 font-medium shadow-control';
  document.body.append(label);
  transfer.setDragImage(label, -12, -4);
  // The browser has drawn it by then.
  setTimeout(() => label.remove());
}

/**
 * Drags onto folders, for the element around all of them: files of this computer, and the page's
 * own. The folder under the pointer gets `data-over`.
 */
export function useFileDrag({
  canUpload,
  onUpload,
  onMove,
}: {
  canUpload: boolean;
  onUpload: (transfer: DataTransfer, to: Where) => void;
  onMove: (moving: Moving) => void;
}) {
  const [over, setOver] = useState<Over | null>(null);
  const dragged = useRef<Pick<Moving, 'items' | 'from'>>(undefined);
  const lit = useRef<Element>(undefined);
  useStrayDropsIgnored();

  const show = (next: Over | null, element?: Element) => {
    if (lit.current !== element) {
      lit.current?.removeAttribute('data-over');
      element?.setAttribute('data-over', '');
      lit.current = element;
    }
    const isSame =
      over?.action === next?.action &&
      over?.onPane === next?.onPane &&
      (over && targetOf(over.to)) === (next && targetOf(next.to));
    if (!isSame) setOver(next);
  };

  const find = (e: DragEvent): (Over & { element: Element }) | null => {
    const at = e.target instanceof Element ? e.target : (e.target as Node).parentElement;
    const isOwn = e.dataTransfer.types.includes(OWN_TYPE);
    const element = at?.closest(isOwn ? '[data-goal]:not([data-pane])' : '[data-goal]');
    if (!element) return null;
    const to = whereFrom(element.getAttribute('data-goal') ?? undefined);
    const onPane = element.hasAttribute('data-pane');
    if (!isOwn) {
      return hasFiles(e) && canUpload ? { action: 'upload', to, onPane, element } : null;
    }
    const action = e.ctrlKey || e.altKey ? 'copy' : 'move';
    return dragged.current && canTransfer({ ...dragged.current, action, to })
      ? { action, to, onPane, element }
      : null;
  };

  return {
    over,
    /** For the drag of one item, with the others that are ticked. */
    start: (e: DragEvent, from: string, items: readonly FileItem[]) => {
      dragged.current = { from, items };
      e.dataTransfer.setData(OWN_TYPE, '');
      e.dataTransfer.effectAllowed = 'copyMove';
      showLabel(e.dataTransfer, items);
    },
    rootProps: {
      onDragOver: (e: DragEvent) => {
        const found = find(e);
        if (found === null) {
          show(null);
          return;
        }
        e.preventDefault();
        e.dataTransfer.dropEffect = found.action === 'move' ? 'move' : 'copy';
        const { element, ...next } = found;
        show(next, element);
      },
      onDragLeave: (e: DragEvent) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) show(null);
      },
      onDragEnd: () => {
        dragged.current = undefined;
        show(null);
      },
      onDrop: (e: DragEvent) => {
        const found = find(e);
        show(null);
        if (found === null) return;
        e.preventDefault();
        const { action, to } = found;
        if (action === 'upload') onUpload(e.dataTransfer, to);
        else if (dragged.current) onMove({ ...dragged.current, action, to });
      },
    },
  };
}
