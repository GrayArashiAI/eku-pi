import { expect, it } from 'vitest';
import { switched } from './switched.js';

it('switches an item without repeating it', () => {
  expect(switched(['a', 'b'], 'c', true)).toEqual(['a', 'b', 'c']);
  expect(switched(['a', 'b'], 'a', true)).toEqual(['b', 'a']);
  expect(switched(['a', 'b'], 'a', false)).toEqual(['b']);
});
