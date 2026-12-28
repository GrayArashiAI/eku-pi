import { VISUAL_KIND_LABELS } from '@eku-pi/shared';
import { type Schema, Type } from '@google/genai';

export const PICTURE_PROMPT = [
  '描述这张图片。',
  'kind：选最接近的一种。',
  'description：用简体中文写一两句，写在一行里：画面里有什么、在做什么；表情包和梗图写出它表达的情绪或意思。',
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

const ASK_FIRST_LINES = {
  image: '这是一张图片。',
  animation: '这是一张循环播放的动图，已经按时间顺序做成每秒一帧的视频。',
  video: '这是一段视频。',
} as const;

/**
 * An inspect question. `ownerNote` is the manual or sticker description the owner wrote, which
 * outranks whatever the model sees.
 */
export function askPrompt(input: {
  form: 'image' | 'animation' | 'video';
  ownerNote: string | null;
  question: string;
}): string {
  return [
    ASK_FIRST_LINES[input.form],
    ...(input.ownerNote === null
      ? []
      : [`主人对它的说明：「${input.ownerNote}」。以这个说明为准。`]),
    '用简体中文回答下面的问题。图上的文字原样引用。看得清的直接说，看不清的说看不清，推测的要说明是推测。',
    `问题：${input.question}`,
  ].join('\n');
}

/** The kind labels in the order the schema offers them. */
export const VISUAL_KIND_LABEL_LIST = Object.values(VISUAL_KIND_LABELS);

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
