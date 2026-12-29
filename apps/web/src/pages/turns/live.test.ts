import type { TranscriptItem, TranscriptLive, TranscriptStep } from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import { joinLive, newestSteps, updated } from './live.js';

const step = (id: string, kind: 'input' | 'note' | 'thinking' | 'text'): TranscriptStep =>
  ({ id, at: 0, dropped: false, kind, text: id }) as TranscriptStep;

const item = (key: string, steps: TranscriptStep[] = []): TranscriptItem => ({
  key,
  sessionStart: false,
  at: 0,
  turn: null,
  steps,
});

const first: TranscriptLive = {
  running: true,
  items: [item('1'), item('2'), item('3')],
  writing: [step('w', 'thinking')],
  queued: '<chat></chat>',
  waitingFor: 'turn',
  media: { a: { contentId: 'a', kind: 'image', available: true } },
  judgments: {},
  ownerMessages: [],
  approval: null,
};

describe('updated', () => {
  it('takes over what changed and keeps the rest', () => {
    const grown = item('3', [step('x', 'text')]);
    const b = { contentId: 'b', kind: 'image', available: true };
    const next = updated(updated(null, first), { items: [grown], media: { b }, queued: null });
    expect(next).toEqual({
      ...first,
      items: [item('1'), item('2'), grown],
      media: { ...first.media, b },
      queued: null,
    });
  });

  it('leaves the items that updates no longer cover to the loaded pages', () => {
    const next = updated(first, { items: [item('3', [step('x', 'text')]), item('4')] });
    expect(next.items.map((i) => i.key)).toEqual(['2', '3', '4']);
  });
});

describe('joinLive', () => {
  it('puts live items in their place and what is being written at the end', () => {
    const loaded = [item('0'), item('1'), item('2')];
    const live = { items: [item('2', [step('a', 'text')]), item('3', [step('b', 'input')])] };
    const joined = joinLive(loaded, { ...live, writing: [step('w', 'thinking')] });
    expect(joined.map((i) => [i.key, i.steps.map((s) => s.id)])).toEqual([
      ['0', []],
      ['1', []],
      ['2', ['a']],
      ['3', ['b', 'w']],
    ]);
    // An item that did not change stays the same object, so its block is not drawn again.
    expect(joined[0]).toBe(loaded[0]);
  });
});

describe('newestSteps', () => {
  it('finds the last that went in and the last that came out, apart from each other', () => {
    const items = [
      item('1', [step('in1', 'input'), step('out1', 'thinking')]),
      item('2', [step('in2', 'input'), step('note2', 'note')]),
    ];
    expect(newestSteps(items)).toEqual({ input: 'note2', output: 'out1' });
    expect(newestSteps([])).toEqual({ input: null, output: null });
  });
});
