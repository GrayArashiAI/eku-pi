import { describe, expect, it } from 'vitest';
import { styleHabitLines, styleHabitPromptLines, styleHabits } from './style-habits.js';

const ON = { window: 8, repeats: 4, longChars: 40 };

describe('styleHabits', () => {
  it('names an opening or ending used at least `repeats` times in the window', () => {
    const texts = [
      '诶这也太快了ww',
      '诶诶好可爱www',
      '哈哈哈笑死',
      '诶那我也去w',
      '原来是这样啊',
      '诶真的假的ww',
    ];
    expect(styleHabits(texts, ON)).toEqual({ openings: ['诶'], endings: ['ww'], long: false });
  });

  it('reads only the last `window` texts', () => {
    const old = ['诶一', '诶二', '诶三', '诶四'];
    const recent = ['一样', '二样', '三样', '四样', '五个', '六只', '七条', '八把'];
    expect(styleHabits([...old, ...recent], ON)).toEqual({
      openings: [],
      endings: ['样'],
      long: false,
    });
  });

  it('shows a run as it is used most, up to two, and orders by count, then by the last used', () => {
    const texts = ['好～～', '对～', '嗯～', '是～', '哦啦', '行啦', '走啦', '去啦'];
    expect(styleHabits(texts, ON)?.endings).toEqual(['啦', '～']);
    expect(styleHabits(['好～～', '对～～', '嗯～', '是～～'], ON)?.endings).toEqual(['～～']);
  });

  it('calls the texts long past longChars once half the window is there', () => {
    const long = '这是一句很长很长的话'.repeat(5);
    const three = [long, long, long];
    expect(styleHabits(three, ON)).toBeNull();
    expect(styleHabits([...three, '短'], ON)).toEqual({ openings: [], endings: [], long: true });
    expect(styleHabits([long, long, '短', '短'], ON)).toBeNull();
  });

  it('turns each part off at 0 and skips empty texts', () => {
    const texts = ['诶一w', '诶二w', '诶三w', '诶四w', '  ', ''];
    expect(styleHabits(texts, { ...ON, repeats: 0 })).toBeNull();
    expect(styleHabits(texts, ON)).toEqual({ openings: ['诶'], endings: ['w'], long: false });
    const long = ['a1', 'b2', 'c3', 'd4'].map(([s, e]) => `${s}${'x'.repeat(48)}${e}`);
    expect(styleHabits(long, ON)?.long).toBe(true);
    expect(styleHabits(long, { ...ON, longChars: 0 })).toBeNull();
  });

  it('counts characters, not UTF-16 units', () => {
    expect(styleHabits(['好😀', '行😀', '对😀', '嗯😀'], ON)?.endings).toEqual(['😀']);
  });

  it('rejects a bad config', () => {
    expect(() => styleHabits([], { ...ON, window: 0 })).toThrow(/window/);
    expect(() => styleHabits([], { ...ON, repeats: -1 })).toThrow(/repeats/);
    expect(() => styleHabits([], { ...ON, longChars: 1.5 })).toThrow(/longChars/);
  });
});

describe('styleHabitLines', () => {
  it('writes the openings and endings on one line and the length on its own', () => {
    expect(styleHabitLines({ openings: ['诶', '哈哈'], endings: ['ww'], long: true })).toEqual([
      '【少用】开头「诶」「哈哈」，结尾「ww」',
      '【偏长】',
    ]);
    expect(styleHabitLines({ openings: [], endings: ['～'], long: false })).toEqual([
      '【少用】结尾「～」',
    ]);
  });
});

describe('styleHabitPromptLines', () => {
  it('explains only the tags that are on', () => {
    expect(styleHabitPromptLines({ repeats: false, long: false })).toEqual([]);
    expect(styleHabitPromptLines({ repeats: true, long: false })).toEqual([
      '- 附注里的【少用】是你最近的话里用得太多的开头和结尾，这一轮不用。',
    ]);
    expect(styleHabitPromptLines({ repeats: false, long: true })).toEqual([
      '- 附注里的【偏长】表示你最近的话偏长，这一轮闲聊就说短的。',
    ]);
  });
});
