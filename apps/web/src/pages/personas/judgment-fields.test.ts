import { ANSWER_SETTINGS, DEFAULT_PERSONA_JUDGMENT_SETTINGS } from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import {
  answerText,
  JUDGMENT_FIELDS,
  type JudgmentKey,
  judgmentProblem,
  MORE_JUDGMENT,
  timesText,
  WAITS,
} from './judgment-fields.js';
import { editedNumber, otherDefault, type ParamSource, shownNumber } from './params.js';

const DEFAULTS = DEFAULT_PERSONA_JUDGMENT_SETTINGS;

describe('judgment fields', () => {
  it('shows every setting once, 主动想起 with the memories', () => {
    const shown = [...ANSWER_SETTINGS, 'paceCrowd', ...WAITS, ...MORE_JUDGMENT, 'recallThreshold'];
    expect(shown.sort()).toEqual(Object.keys(JUDGMENT_FIELDS).sort());
  });

  it('keeps every default within the bounds of its field', () => {
    for (const [key, spec] of Object.entries(JUDGMENT_FIELDS)) {
      const value = DEFAULTS[key as JudgmentKey];
      expect(value, key).toBeGreaterThanOrEqual(spec.min);
      expect(value, key).toBeLessThanOrEqual(spec.max);
      expect(shownNumber(value, spec.precision), key).toBe(value);
    }
  });

  it('names a refused combination by the labels of its fields', () => {
    expect(judgmentProblem({}, DEFAULTS, DEFAULTS)).toBeNull();
    const problem = judgmentProblem({ waitMinSec: 20, waitMaxSec: 10 }, DEFAULTS, DEFAULTS);
    expect(problem).toBe('「最快多久回」不能大于「最慢多久回」');
  });

  it('checks a removed setting by its default', () => {
    const stored = { ...DEFAULTS, waitMinSec: 500, waitMaxSec: 600 };
    expect(judgmentProblem({ waitMaxSec: null }, stored, DEFAULTS)).not.toBeNull();
    expect(judgmentProblem({ waitMaxSec: null, waitMinSec: null }, stored, DEFAULTS)).toBeNull();
  });
});

describe('timesText', () => {
  const counts = Array.from({ length: 101 }, (_, step) => 100 - step);

  it('counts what a day brings now, and with another threshold', () => {
    expect(timesText(counts, 5, 0.65, 0.65)).toBe('一天约 7 次');
    expect(timesText(counts, 5, 0.65, 0.4)).toBe('一天约 7 次，改后约 12 次');
    // 0.57 * 100 is a little over 57 and 0.29 * 100 a little under 29.
    expect(timesText(counts, 1, 0.57, 0.29)).toBe('一天约 43 次，改后约 71 次');
  });

  it('keeps a few times apart from never', () => {
    expect(timesText(counts, 5, 0.98, 1)).toBe('一天不到 1 次，改后 0 次');
  });
});

it('tells whether the message would be answered', () => {
  expect(answerText(62, 0.65, false)).toBe('现在不会回');
  expect(answerText(62, 0.6, true)).toBe('调到这里会回');
  expect(answerText(100, 1, true)).toBe('怎么调都会回');
  expect(answerText(-1, 0, true)).toBe('怎么调都不会回');
});

describe('params', () => {
  const source = (edits: ParamSource<JudgmentKey>['edits']): ParamSource<JudgmentKey> => ({
    specs: JUDGMENT_FIELDS,
    currentOf: (key) => (key === 'chimeThreshold' ? 0.9 : DEFAULTS[key]),
    defaultOf: (key) => DEFAULTS[key],
    edits,
    onEdit: () => {},
  });

  it('shows the edit, else the stored number, and the default beside another number', () => {
    expect(editedNumber(source({}), 'chimeThreshold')).toBe(0.9);
    expect(otherDefault(source({}), 'chimeThreshold')).toBe(DEFAULTS.chimeThreshold);
    expect(otherDefault(source({}), 'waitMinSec')).toBeNull();
    expect(editedNumber(source({ chimeThreshold: 0.4 }), 'chimeThreshold')).toBe(0.4);
  });

  it('shows the default once the override is to be removed', () => {
    expect(editedNumber(source({ chimeThreshold: null }), 'chimeThreshold')).toBe(
      DEFAULTS.chimeThreshold,
    );
    expect(otherDefault(source({ chimeThreshold: null }), 'chimeThreshold')).toBeNull();
  });

  it('shows a number without a long fraction', () => {
    expect(shownNumber(5 / 6, 3)).toBe(0.833);
    expect(shownNumber(0.1 + 0.2)).toBe(0.3);
  });
});
