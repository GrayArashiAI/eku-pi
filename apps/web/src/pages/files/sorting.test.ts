import { describe, expect, it } from 'vitest';
import type { FileItem } from './places.js';
import { readSorting, type Sorting, sorted, sortedBy, sortingText } from './sorting.js';

const file = (name: string, byteLength: number | null = null, modifiedAt = 0): FileItem => ({
  name,
  path: name,
  isDirectory: false,
  byteLength,
  modifiedAt,
});
const folder = (name: string, modifiedAt = 0): FileItem => ({
  ...file(name, null, modifiedAt),
  isDirectory: true,
});

const order = (items: FileItem[], sorting: Sorting) => sorted(items, sorting).map((i) => i.name);

describe('sorted', () => {
  it('reads the numbers in names, with the folders first in both directions', () => {
    const items = [file('a10'), folder('z'), file('a9'), folder('y')];
    expect(order(items, { key: 'name', descending: false })).toEqual(['y', 'z', 'a9', 'a10']);
    expect(order(items, { key: 'name', descending: true })).toEqual(['z', 'y', 'a10', 'a9']);
  });

  it('goes by size and by time, and by name where they are equal', () => {
    const items = [file('c', 5, 3), file('b', 5, 1), file('a', 9, 2), file('?', null), folder('f')];
    expect(order(items, { key: 'size', descending: true })).toEqual(['f', 'a', 'b', 'c', '?']);
    expect(order(items, { key: 'time', descending: true })).toEqual(['f', 'c', 'a', 'b', '?']);
    expect(order(items, { key: 'time', descending: false })).toEqual(['f', '?', 'b', 'a', 'c']);
  });
});

describe('the choice of the order', () => {
  it('turns around when it is made again, and starts with the newest and the largest', () => {
    const byName: Sorting = { key: 'name', descending: false };
    expect(sortedBy(byName, 'name')).toEqual({ key: 'name', descending: true });
    expect(sortedBy(byName, 'time')).toEqual({ key: 'time', descending: true });
    expect(sortedBy({ key: 'time', descending: true }, 'name')).toEqual(byName);
  });

  it('is kept as text, and anything else is the order by name', () => {
    const bySize: Sorting = { key: 'size', descending: true };
    expect(readSorting(sortingText(bySize))).toEqual(bySize);
    for (const text of [null, '', 'toString down']) {
      expect(readSorting(text)).toEqual({ key: 'name', descending: false });
    }
  });
});
