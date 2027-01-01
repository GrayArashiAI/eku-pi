import { expect, it } from 'vitest';
import {
  formatBytes,
  formatCost,
  formatDuration,
  formatListTime,
  formatShortDateTime,
  formatSpeed,
} from './format.js';

it('puts the speed behind the tokens, and nothing where it is unknown', () => {
  expect(formatSpeed(58.4)).toBe('（58 tok/s）');
  expect(formatSpeed(4.26)).toBe('（4.3 tok/s）');
  expect(formatSpeed(null)).toBe('');
});

it('writes a duration in the unit that suits it', () => {
  expect(formatDuration(7)).toBe('7 毫秒');
  expect(formatDuration(1363)).toBe('1.4 秒');
  expect(formatDuration(83_400)).toBe('1 分 23 秒');
});

it('writes a size in the unit that suits it', () => {
  expect([512, 1_500, 2_500_000, 1_000_000_000].map(formatBytes)).toEqual([
    '512 B',
    '2 KB',
    '2.5 MB',
    '1 GB',
  ]);
});

it('keeps small amounts of money readable', () => {
  expect([0, 0.00154, 0.0267, 0.359, 12.3].map(formatCost)).toEqual([
    '$0',
    '$0.0015',
    '$0.027',
    '$0.36',
    '$12.30',
  ]);
});

it('writes a time of the browser with its day, midnight as 00', () => {
  expect(formatShortDateTime(new Date(2026, 0, 3, 0, 5).getTime())).toBe('01/03 00:05');
});

it('shows a clock for today and a date before', () => {
  const now = new Date(2026, 11, 22, 17, 30).getTime();
  expect(formatListTime(new Date(2026, 11, 22, 9, 5).getTime(), now)).toBe('09:05');
  expect(formatListTime(new Date(2026, 11, 20, 9, 5).getTime(), now)).toBe('12/20');
});
