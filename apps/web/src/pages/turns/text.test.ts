import { describe, expect, it } from 'vitest';
import { cardOf, excerptOf, splitLinks } from './text.js';

describe('excerptOf', () => {
  it('starts a little before the match and keeps the case of the text', () => {
    expect(excerptOf('今天先不去了\n明天下午去吃 Ramen 吧', 'ramen')).toEqual({
      before: '… 明天下午去吃 ',
      match: 'Ramen',
      after: ' 吧',
    });
  });

  it('shows a short text whole', () => {
    expect(excerptOf('去吃拉面吧', '拉面')).toEqual({ before: '去吃', match: '拉面', after: '吧' });
  });

  it('takes what was typed literally', () => {
    expect(excerptOf('1+1=2 (对吧)', '(对')).toEqual({
      before: '1+1=2 ',
      match: '(对',
      after: '吧)',
    });
    expect(excerptOf('C:\\new-dir/a', '\\new-dir/')).toMatchObject({ match: '\\new-dir/' });
  });

  it('shows the start when the text does not have the words', () => {
    expect(excerptOf(`${'很'.repeat(130)}长`, '短')).toEqual({
      before: '',
      match: '',
      after: `${'很'.repeat(120)}…`,
    });
  });

  it('cuts between characters', () => {
    const { before } = excerptOf(`${'😀'.repeat(12)}好`, '好');
    expect(before).toBe(`…${'😀'.repeat(8)}`);
  });
});

describe('cardOf', () => {
  it('takes the address off the end of the title', () => {
    expect(cardOf('冬至｜某站｜https://a.jp/b')).toEqual({
      title: '冬至｜某站',
      url: 'https://a.jp/b',
    });
    expect(cardOf('只有｜标题')).toEqual({ title: '只有｜标题', url: undefined });
  });
});

describe('splitLinks', () => {
  it('ends an address where Chinese text or closing punctuation follows', () => {
    expect(splitLinks('看https://x.com/a/1?b=2，还有(https://a.jp/c).')).toEqual([
      { type: 'text', text: '看' },
      { type: 'link', url: 'https://x.com/a/1?b=2' },
      { type: 'text', text: '，还有(' },
      { type: 'link', url: 'https://a.jp/c' },
      { type: 'text', text: ').' },
    ]);
    expect(splitLinks('没有网址')).toEqual([{ type: 'text', text: '没有网址' }]);
  });
});
