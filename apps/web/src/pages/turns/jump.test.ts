import type { TranscriptItem, TranscriptStep } from '@eku-pi/shared';
import { expect, it } from 'vitest';
import { placeOf } from './jump.js';

const input = (id: string, ...messages: string[]) =>
  ({
    kind: 'input',
    id,
    text: `<chat>${messages.map((m) => `<msg id="${m}" from="甲">好</msg>`).join('')}</chat>`,
  }) as TranscriptStep;
const own = (id: string, seq: number) => ({ kind: 'chat', id, message: { seq } }) as TranscriptStep;
const items = [
  { key: 's~0', steps: [input('a', 'm5', 'm6'), own('b', 7)] },
  { key: 's~1', steps: [input('c', 'm6', 'm58')] },
] as TranscriptItem[];

it('finds the last place that shows a message, hers or one that came in', () => {
  expect(placeOf(items, 'm6')).toEqual({ itemKey: 's~1', stepId: 'c', messageId: 'm6' });
  expect(placeOf(items, 'm5')).toMatchObject({ itemKey: 's~0', stepId: 'a' });
  expect(placeOf(items, 'm7')).toMatchObject({ itemKey: 's~0', stepId: 'b' });
  expect(placeOf(items, 'm8')).toBeNull();
});
