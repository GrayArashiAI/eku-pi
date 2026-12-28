import { describe, expect, it } from 'vitest';
import { parsePictureLines, parseVideoLines } from './parse.js';
import { askPrompt, linesPrompt } from './prompts.js';
import { DescribeResponseError } from './types.js';

describe('parsePictureLines', () => {
  it('reads the three lines, keeping the lines of the text', () => {
    expect(
      parsePictureLines('kind: 梗图\ndescription: 一只猫瞪大了眼睛。\ntext: 你说什么\n再说一遍\n'),
    ).toEqual({ kind: 'meme', description: '一只猫瞪大了眼睛。', text: '你说什么\n再说一遍' });
  });

  it('leaves a line of the picture that reads like a field in the text', () => {
    const { description, text } = parsePictureLines(
      'kind: 截图\ndescription: 一段配置。\ntext:\nname: eku\ndescription: 一个机器人',
    );
    expect(description).toBe('一段配置。');
    expect(text).toBe('name: eku\ndescription: 一个机器人');
  });

  it.each([
    ['```\nkind: 照片\ndescription: 一只猫\ntext: \n```', 'a code block'],
    ['**kind**：照片\n**description**：一只猫\n**text**：无', 'marks and full-width colons'],
    ['kind: 照片\ndescription: 一只猫', 'no text line'],
    ['好的：\n\nkind: 照片\n\ndescription:\n一只猫\n\ntext: （无）', 'more line breaks'],
  ])('reads an answer with %j (%s)', (reply) => {
    expect(parsePictureLines(reply)).toEqual({ kind: 'photo', description: '一只猫', text: '' });
  });

  it('takes a kind that is no label for other', () => {
    expect(parsePictureLines('kind: 油画\ndescription: 一只猫').kind).toBe('other');
    expect(parsePictureLines('description: 一只猫').kind).toBe('other');
  });

  it('refuses an answer without a description', () => {
    for (const reply of ['', '一只猫坐在桌上。', 'kind: 照片\ndescription:\ntext: 喵']) {
      expect(() => parsePictureLines(reply)).toThrow(DescribeResponseError);
    }
  });
});

describe('parseVideoLines', () => {
  it('reads the two lines', () => {
    expect(parseVideoLines('description: 有人在做饭。\ntext: 第一步\n第二步')).toEqual({
      description: '有人在做饭。',
      text: '第一步\n第二步',
    });
  });
});

describe('prompts about a contact sheet', () => {
  it('say how many frames it has and in which order, and that a video has no sound', () => {
    expect(linesPrompt('animation_sheet', 7)).toContain('一张循环播放的动图，7 帧按时间从左到右');
    const video = linesPrompt('video_sheet', 12);
    expect(video).toContain('一段视频，从头到尾均匀取了 12 帧');
    expect(video).toContain('没有声音');
    expect(video).not.toContain('kind:');
  });

  it('ask a question about the animation or video, not about the sheet', () => {
    const ask = (form: 'animation_sheet' | 'video_sheet') =>
      askPrompt({ form, frames: 12, ownerNote: null, question: '他说了什么？' });
    expect(ask('animation_sheet')).toMatch(/^这是一张循环播放的动图.*回答时不提帧和拼图。\n/);
    expect(ask('video_sheet')).toMatch(/^这是一段视频.*没有声音。回答时不提帧和拼图。\n/);
    expect(ask('video_sheet')).toContain('问题：他说了什么？');
  });
});
