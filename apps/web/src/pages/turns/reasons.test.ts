import type { JudgmentReason, MessageJudgment } from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import { adjustHref, reasonsOf, wasLeft } from './reasons.js';

const judged = (reason: JudgmentReason, messageId = 'msg_1'): MessageJudgment => ({
  messageId,
  reason,
  logId: 'jlg_1',
});

describe('reasonsOf', () => {
  const judgments = {
    m1: judged('at', 'msg_1'),
    m2: judged('at', 'msg_2'),
    m3: judged('chime', 'msg_3'),
    m4: judged('not_chime', 'msg_4'),
  };

  it('names each reason once, by the last message', () => {
    expect(reasonsOf(['m1', 'm2', 'm3', 'm4', 'm9'], judgments)).toEqual([
      judgments.m2,
      judgments.m3,
    ]);
  });

  it('leaves out what does not start such a turn', () => {
    expect(reasonsOf(['m1', 'm3'], judgments, 'chime')).toEqual([judgments.m3]);
    expect(reasonsOf(['m1'], judgments, 'follow')).toEqual([]);
  });
});

it('tells the messages that were left from the answered ones', () => {
  expect(wasLeft(judged('others'))).toBe(true);
  expect(wasLeft(judged('wake'))).toBe(false);
  expect(wasLeft(undefined)).toBe(false);
});

it('leads to the setting, with the message where the setting shows it', () => {
  expect(adjustHref(judged('not_chime'), 'per_1')).toBe(
    '#/personas/per_1/judgment/chimeThreshold/msg_1',
  );
  expect(adjustHref(judged('chime_held'), 'per_1')).toBe('#/personas/per_1/judgment/paceCrowd');
  expect(adjustHref(judged('multiplier'), 'per_1')).toBe('#/users-groups');
  expect(adjustHref(judged('at'), 'per_1')).toBeNull();
});
