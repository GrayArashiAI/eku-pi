import { formatAbsoluteTimestamp } from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import {
  fileInPrompt,
  LOCAL_DATE_TIME,
  wakeupListUrl,
  wakeupPatch,
  wakeupStatusText,
} from './wakeup-view.js';

it('takes a time in the form the page shows it', () => {
  expect(LOCAL_DATE_TIME.test(formatAbsoluteTimestamp(new Date(0), 'Asia/Tokyo'))).toBe(true);
});

describe('wakeupStatusText', () => {
  it('names the reason of a missed or cancelled row', () => {
    expect(wakeupStatusText({ status: 'missed', statusReason: 'missed_capability_off' })).toEqual({
      label: '已错过：功能已关闭',
      tone: 'warning',
    });
    expect(
      wakeupStatusText({ status: 'cancelled', statusReason: 'cancelled_by_owner' }).label,
    ).toBe('已取消：管理员取消的');
  });

  it('keeps the status words for a row without a reason', () => {
    expect(wakeupStatusText({ status: 'scheduled', statusReason: null })).toEqual({
      label: '待唤醒',
      tone: 'info',
    });
    expect(wakeupStatusText({ status: 'missed', statusReason: null }).label).toBe('已错过');
  });
});

it('names a file in the prompt where the character finds it', () => {
  expect(fileInPrompt({ place: 'shared', path: '新年.png' })).toBe('/shared/新年.png');
  expect(fileInPrompt({ place: 'ent_1', path: '图/a.png' })).toBe('工作区里的 图/a.png');
});

describe('wakeupPatch', () => {
  const original = { at: '2026-12-20 09:00', prompt: '提醒大家开黑' };

  it('sends only the changed fields', () => {
    expect(wakeupPatch(original, { ...original, prompt: '提醒大家八点开黑' })).toEqual({
      prompt: '提醒大家八点开黑',
    });
    expect(wakeupPatch(original, { at: '2026-12-20 10:00', prompt: original.prompt })).toEqual({
      at: '2026-12-20 10:00',
    });
  });

  it('gives null when nothing changed', () => {
    expect(wakeupPatch(original, { ...original })).toBeNull();
    expect(wakeupPatch(original, { ...original, prompt: `${original.prompt} ` })).toBeNull();
  });

  it('leaves out the space behind a file that was added last', () => {
    expect(wakeupPatch(original, { ...original, prompt: '发 /shared/新年.png ' })).toEqual({
      prompt: '发 /shared/新年.png',
    });
  });
});

describe('wakeupListUrl', () => {
  it('leaves out unset filters', () => {
    expect(wakeupListUrl({ entityId: null, status: null, cursor: null })).toBe('/api/wakeups');
  });

  it('carries the filters and the cursor', () => {
    expect(
      wakeupListUrl({ entityId: 'ent_1', status: 'missed', cursor: '1766192400000:wku_a' }),
    ).toBe('/api/wakeups?entityId=ent_1&status=missed&cursor=1766192400000%3Awku_a');
  });
});
