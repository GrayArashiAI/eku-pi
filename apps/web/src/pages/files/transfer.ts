import { folderOf, nameOf, transferFiles } from '../../api/files.js';
import { type FileItem, folderText, isWithin, type Place, type Where } from './places.js';

export type Transfer = 'move' | 'copy';

export const VERBS: Record<Transfer, string> = { move: '移动', copy: '复制' };

/** What came of an action, over the list. */
export interface Notice {
  tone: 'success' | 'warning' | 'destructive' | 'info';
  title: string;
  detail?: string;
  /** A folder the notice leads to. */
  to?: Where;
}

/** Files and folders of one place on their way into a folder, of that place or another. */
export interface Moving {
  action: Transfer;
  items: readonly FileItem[];
  from: string;
  to: Where;
}

export interface Transferred {
  action: Transfer;
  to: Where;
  count: number;
  /** The new names of those that met another file with theirs. */
  renamed: string[];
  /** Links and the like that stayed behind. */
  skipped: number;
}

/** Whether the items can go into the folder, and would not only stay where they are. */
export function canTransfer({ action, items, from, to }: Moving): boolean {
  if (to.place !== from) return true;
  const folder = to.way.join('/');
  if (items.some((item) => item.isDirectory && isWithin(folder, item))) return false;
  return action === 'copy' || items.some((item) => folderOf(item.path) !== folder);
}

export async function transfer({ action, items, from, to }: Moving): Promise<Transferred> {
  const { paths, skipped } = await transferFiles(from, {
    action,
    paths: items.map((item) => item.path),
    to: { place: to.place, folder: to.way.join('/') },
  });
  return {
    action,
    to,
    count: items.length,
    renamed: paths.map(nameOf).filter((name, i) => name !== items[i]?.name),
    skipped,
  };
}

export function transferNotice(
  { action, to, count, renamed, skipped }: Transferred,
  places: readonly Place[],
): Notice {
  const goal = folderText(places.find((p) => p.id === to.place)?.name ?? '', to.way);
  if (skipped === 0) {
    return {
      tone: 'success',
      title: `已${VERBS[action]} ${count} 项到「${goal}」`,
      detail:
        renamed.length === 0
          ? undefined
          : `那里有同名的，所以改名为${renamed
              .slice(0, 3)
              .map((name) => `「${name}」`)
              .join('')}${renamed.length > 3 ? ` 等 ${renamed.length} 项` : ''}。`,
      to,
    };
  }
  return {
    tone: 'warning',
    title: `已复制到「${goal}」，但里面有 ${skipped} 个链接之类的东西不能复制`,
    detail: action === 'move' ? '原来的文件夹也还留着。' : undefined,
    to,
  };
}
