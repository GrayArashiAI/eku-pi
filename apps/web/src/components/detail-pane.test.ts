import { describe, expect, it } from 'vitest';
import { neighbours, outOfView } from './detail-pane.js';

describe('outOfView', () => {
  it('scrolls only when the pane top is outside the window', () => {
    expect(outOfView(4000, 844)).toBe(true);
    expect(outOfView(844, 844)).toBe(true);
    expect(outOfView(-120, 844)).toBe(true);
    expect(outOfView(0, 844)).toBe(false);
    expect(outOfView(420, 900)).toBe(false);
    expect(outOfView(843, 844)).toBe(false);
  });
});

describe('neighbours', () => {
  const items = ['a', 'b', 'c'];

  it('gives what is before and after the open item', () => {
    expect(neighbours(items, 0, -1)).toEqual({ previous: null, next: 'b' });
    expect(neighbours(items, 1, 0)).toEqual({ previous: 'a', next: 'c' });
    expect(neighbours(items, 2, 2)).toEqual({ previous: 'b', next: null });
  });

  it('goes on from where an item was that left the list', () => {
    expect(neighbours(items, -1, 1)).toEqual({ previous: 'a', next: 'b' });
    expect(neighbours(items, -1, 3)).toEqual({ previous: 'c', next: null });
    expect(neighbours([], -1, 0)).toEqual({ previous: null, next: null });
  });

  it('gives nothing for an item that never was in the list', () => {
    expect(neighbours(items, -1, -1)).toEqual({ previous: null, next: null });
  });
});
