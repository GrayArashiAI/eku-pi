import { type DescribeInputForm, VISUAL_KIND_LABELS } from '@eku-pi/shared';
import { type Schema, Type } from '@google/genai';

/** The kind labels in the order a model is offered them. */
export const VISUAL_KIND_LABEL_LIST = Object.values(VISUAL_KIND_LABELS);

const KIND_LINE = `kind: 从“${VISUAL_KIND_LABEL_LIST.join('、')}”里选最接近的一种`;

/** The text has a field of its own, and a sticker told in detail draws remarks about the details. */
const PICTURE_DESCRIPTION =
  '用简体中文写，写在一行里：画面里有谁或有什么、长什么样、在做什么，还有背景和显眼的细节；截图和梗图写出它讲的是什么、好笑在哪。图上的文字只说大意，不复述原文，也不写界面按钮和水印。表情包写一句，连同它表达的情绪；其他图内容少的写一两句，内容多的写三四句';

export const PICTURE_PROMPT = [
  '描述这张图片，给看不到图的人看。',
  'kind：选最接近的一种。',
  `description：${PICTURE_DESCRIPTION}。`,
  'text：原样照抄图上的文字，不翻译，保留换行；没有文字时留空。',
  '只写看得清的内容，看不清的不要猜。',
].join('\n');

export const ANIMATION_PROMPT = [
  '这是一张循环播放的动图，已经按时间顺序做成每秒一帧的视频。',
  'kind：选最接近的一种。',
  'description：用简体中文写一两句，写在一行里：整段动图在做什么；表情包和梗图写出它表达的情绪或意思。描述整段动作，不逐帧报告，不提帧数，不说它是视频。',
  'text：原样照抄动图里出现过的文字，不翻译，保留换行；没有文字时留空。',
  '只写看得清的内容，看不清的不要猜。',
].join('\n');

export const VIDEO_PROMPT = [
  '描述这段视频。',
  'description：用简体中文写一到三句，写在一行里：发生了什么。',
  'text：原样照抄视频里说的话、字幕和画面上的文字，不翻译，按出现顺序分行；没有时留空。',
  '只写看得清、听得清的内容，不要猜。',
].join('\n');

const ONLY_WHAT_IS_CLEAR = '只写看得清的内容，看不清的不要猜。';
const PICTURE_TEXT_LINE = 'text: 原样照抄图上的文字，不翻译，保留换行；没有文字时留空';

/** What a contact sheet is, before the prompt or question about it. */
function sheetLine(form: 'animation_sheet' | 'video_sheet', frames: number): string {
  const laidOut = '按时间从左到右、从上到下拼成了一张图';
  return form === 'animation_sheet'
    ? `这是一张循环播放的动图，${frames} 帧${laidOut}。`
    : `这是一段视频，从头到尾均匀取了 ${frames} 帧，${laidOut}，没有声音。`;
}

/** The description prompt for a model that no schema holds to a format. */
export function linesPrompt(
  form: 'image' | 'animation_sheet' | 'video_sheet',
  frames: number | null,
): string {
  if (form === 'image') {
    return [
      '描述这张图片，给看不到图的人看，按下面三行的格式回答，不要写别的：',
      KIND_LINE,
      `description: ${PICTURE_DESCRIPTION}`,
      PICTURE_TEXT_LINE,
      ONLY_WHAT_IS_CLEAR,
    ].join('\n');
  }
  if (frames === null) throw new Error(`A ${form} needs its number of frames`);
  if (form === 'animation_sheet') {
    return [
      sheetLine(form, frames),
      '按下面三行的格式回答，不要写别的：',
      KIND_LINE,
      'description: 用简体中文写一两句，写在一行里：整段动图在做什么；表情包和梗图写出它表达的情绪或意思。描述整段动作，不逐帧报告，不提帧数，不说它是拼图',
      PICTURE_TEXT_LINE,
      ONLY_WHAT_IS_CLEAR,
    ].join('\n');
  }
  return [
    sheetLine(form, frames),
    '按下面两行的格式回答，不要写别的：',
    'description: 用简体中文写一到三句，写在一行里：发生了什么。描述整段视频，不逐帧报告，不说它是拼图',
    'text: 原样照抄画面上的字幕和文字，不翻译，按出现顺序分行，重复的只写一次；没有时留空',
    ONLY_WHAT_IS_CLEAR,
  ].join('\n');
}

function askFirstLine(form: DescribeInputForm, frames: number | null): string {
  switch (form) {
    case 'image':
      return '这是一张图片。';
    case 'animation':
      return '这是一张循环播放的动图，已经按时间顺序做成每秒一帧的视频。';
    case 'video':
      return '这是一段视频。';
    case 'animation_sheet':
    case 'video_sheet':
      if (frames === null) throw new Error(`A ${form} needs its number of frames`);
      return `${sheetLine(form, frames)}回答时不提帧和拼图。`;
  }
}

/**
 * An inspect question. `ownerNote` is the manual or sticker description the owner wrote, which
 * outranks whatever the model sees.
 */
export function askPrompt(input: {
  form: DescribeInputForm;
  /** How many frames a sheet holds; null for any other form. */
  frames: number | null;
  ownerNote: string | null;
  question: string;
}): string {
  return [
    askFirstLine(input.form, input.frames),
    ...(input.ownerNote === null
      ? []
      : [`主人对它的说明：「${input.ownerNote}」。以这个说明为准。`]),
    '用简体中文回答下面的问题。图上的文字原样引用。看得清的直接说，看不清的说看不清，推测的要说明是推测。',
    `问题：${input.question}`,
  ].join('\n');
}

export const PICTURE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    kind: { type: Type.STRING, enum: VISUAL_KIND_LABEL_LIST },
    description: { type: Type.STRING },
    text: { type: Type.STRING },
  },
  required: ['kind', 'description', 'text'],
  propertyOrdering: ['kind', 'description', 'text'],
};

export const VIDEO_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: { description: { type: Type.STRING }, text: { type: Type.STRING } },
  required: ['description', 'text'],
  propertyOrdering: ['description', 'text'],
};
