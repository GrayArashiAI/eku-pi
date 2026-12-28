import { expect, it } from 'vitest';
import { editedNumber, otherDefault, type ParamSource, withNumber } from './params.js';

/** One number, 0.65 by default, that the character has at `current`. */
function sourceAt(current: number): ParamSource<'threshold'> {
  return {
    specs: { threshold: { label: '阈值', min: 0, max: 1, step: 0.05 } },
    currentOf: () => current,
    defaultOf: () => 0.65,
    edits: {},
    onEdit: () => {},
  };
}

it('sets an entered number, and removes the override when it is the default', () => {
  const source = sourceAt(0.7);
  expect(withNumber(source, 'threshold', 0.8)).toEqual({ threshold: 0.8 });
  const reset = withNumber(source, 'threshold', 0.65);
  expect(reset).toEqual({ threshold: null });
  expect(editedNumber({ ...source, edits: reset }, 'threshold')).toBe(0.65);
  expect(otherDefault({ ...source, edits: reset }, 'threshold')).toBeNull();
});

it('names the default only beside another number', () => {
  expect(otherDefault(sourceAt(0.7), 'threshold')).toBe(0.65);
  // More digits than the box shows are not another number.
  expect(otherDefault(sourceAt(0.6512), 'threshold')).toBeNull();
});
