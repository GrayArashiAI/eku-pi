import { type FileEntry, filePlace, SHARED_PLACE } from '@eku-pi/shared';
import { folderOf } from '../../api/files.js';
import type { EntityRow } from '../../api/responses.js';

/** Whose files: the shared ones, or those of a chat. */
export interface Place {
  id: string;
  name: string;
  /** null for the shared area. */
  chat: EntityRow | null;
}

export const SHARED: Place = { id: SHARED_PLACE, name: '共享区域', chat: null };

/** An open folder: the place, and the names on the way to it. */
export interface Where {
  place: string;
  way: readonly string[];
}

/** A file or folder with its path from the top of the place. */
export interface FileItem extends FileEntry {
  path: string;
}

export function itemsIn(folder: readonly string[], entries: readonly FileEntry[]): FileItem[] {
  return entries.map((entry) => ({ ...entry, path: [...folder, entry.name].join('/') }));
}

export const wayOf = (folder: string) => folder.split('/').filter((name) => name !== '');

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    // Someone typed a lone % into the address.
    return part;
  }
}

/** Reads the end of an address such as `shared/notes/2026`; without one it is the shared area. */
export function whereFrom(target: string | undefined): Where {
  const [place = SHARED_PLACE, ...way] = wayOf(target ?? '').map(decoded);
  return { place, way };
}

export function targetOf({ place, way }: Where): string {
  return [place, ...way].map((name) => encodeURIComponent(name)).join('/');
}

/** A folder as a line of text, from the name of its place. */
export const folderText = (place: string, way: readonly string[]) => [place, ...way].join(' / ');

/** How much of a name is selected for a new one: all but its ending. */
export function stemLength({ name, isDirectory }: Pick<FileEntry, 'name' | 'isDirectory'>): number {
  const dot = name.lastIndexOf('.');
  return isDirectory || dot <= 0 ? name.length : dot;
}

/** Whether a folder is the item itself or somewhere in it, where the item cannot go. */
export const isWithin = (folder: string, { path }: Pick<FileItem, 'path'>) =>
  folder === path || folder.startsWith(`${path}/`);

/** The file that a text in the file `from` names, or null for an address that is no file here. */
export function linkedFile(
  from: { place: string; path: string },
  href: string,
): { place: string; path: string } | null {
  if (href === '' || /^([a-z][a-z\d+.-]*:|\/\/|#)/i.test(href)) return null;
  const named = decoded(href.replace(/[?#].*$/, ''));
  if (named.startsWith('/')) {
    const { place, path } = filePlace(from.place, named);
    return { place, path: path.replace(/^\/+/, '') };
  }
  const way = wayOf(folderOf(from.path));
  for (const step of named.split('/')) {
    if (step === '..') {
      if (way.pop() === undefined) return null;
    } else if (step !== '' && step !== '.') way.push(step);
  }
  return { place: from.place, path: way.join('/') };
}
