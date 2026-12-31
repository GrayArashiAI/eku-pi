import type { FileEntry } from '@eku-pi/shared';

export type SortKey = 'name' | 'size' | 'time';

export interface Sorting {
  key: SortKey;
  /** From large to small, or from new to old. */
  descending: boolean;
}

export const SORT_LABELS: Record<SortKey, string> = {
  name: '名称',
  size: '大小',
  time: '修改时间',
};

const names = new Intl.Collator('zh-CN', { numeric: true });

/** Folders stay in front, and what is equal goes by name. */
export function sorted<T extends FileEntry>(
  items: readonly T[],
  { key, descending }: Sorting,
): T[] {
  const compare = (a: T, b: T): number => {
    if (key === 'size') return (a.byteLength ?? 0) - (b.byteLength ?? 0);
    if (key === 'time') return (a.modifiedAt ?? 0) - (b.modifiedAt ?? 0);
    return names.compare(a.name, b.name);
  };
  return [...items].sort(
    (a, b) =>
      Number(b.isDirectory) - Number(a.isDirectory) ||
      compare(a, b) * (descending ? -1 : 1) ||
      names.compare(a.name, b.name),
  );
}

/** The other direction, or another key with the end first that is most looked for. */
export function sortedBy(current: Sorting, key: SortKey): Sorting {
  if (key === current.key) return { key, descending: !current.descending };
  return { key, descending: key !== 'name' };
}

/** A Sorting as one device remembers it. */
export const sortingText = ({ key, descending }: Sorting) => `${key} ${descending ? 'down' : 'up'}`;

export function readSorting(text: string | null): Sorting {
  const [key = '', direction] = (text ?? '').split(' ');
  return Object.hasOwn(SORT_LABELS, key)
    ? { key: key as SortKey, descending: direction === 'down' }
    : { key: 'name', descending: false };
}
