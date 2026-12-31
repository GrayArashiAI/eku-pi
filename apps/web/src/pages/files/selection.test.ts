import { describe, expect, it } from 'vitest';
import { extendedTo, NOTHING, type Selection, toggled } from './selection.js';

const order = ['a', 'b', 'c', 'd', 'e'];
const paths = (selection: Selection) => [...selection.paths].sort();

describe('the selection', () => {
  it('ticks and unticks one', () => {
    const one = toggled(NOTHING, 'b');
    expect(paths(one)).toEqual(['b']);
    expect(paths(toggled(one, 'd'))).toEqual(['b', 'd']);
    expect(paths(toggled(one, 'b'))).toEqual([]);
    expect(paths(NOTHING)).toEqual([]);
  });

  it('extends from the last one that was ticked, in both directions', () => {
    const start = toggled(toggled(NOTHING, 'a'), 'c');
    const down = extendedTo(start, 'e', order);
    expect(paths(down)).toEqual(['a', 'c', 'd', 'e']);
    expect(paths(extendedTo(start, 'b', order))).toEqual(['a', 'b', 'c']);
    // The range still starts where it did.
    expect(paths(extendedTo(down, 'b', order))).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('ticks one alone when nothing was ticked before, or it is gone', () => {
    expect(paths(extendedTo(NOTHING, 'c', order))).toEqual(['c']);
    expect(extendedTo(toggled(NOTHING, 'gone'), 'c', order).anchor).toBe('c');
  });
});
