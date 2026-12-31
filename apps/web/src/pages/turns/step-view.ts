import type { TranscriptStep, TranscriptToolResult, TranscriptToolSpec } from '@eku-pi/shared';
import { formatDuration } from '../format.js';
import { oneLine } from './text.js';

/** The tools by what they do, as the pages name them. */
const TOOL_LABELS: Record<string, string> = {
  send_message: '发送消息',
  stay_silent: '跳过',
  unsend_message: '撤回消息',
  read_chat: '查看聊天记录',
  recall_memory: '回忆',
  remember: '记下',
  schedule_wakeup: '定时唤醒',
  inspect_media: '重看附件',
  open_forward: '查看合并转发',
  group_info: '群资料',
  web_search: '联网搜索',
  fetch_url: '打开网页',
  x_post: '查看 X 推文',
  douyin_post: '查看抖音',
  bilibili_video: 'B 站视频',
  bilibili_search: 'B 站搜索',
  bilibili_subtitles: 'B 站字幕',
  read: '读取文件',
  write: '写入文件',
  edit: '修改文件',
  bash: '运行命令',
};

export function toolLabel(name: string): string {
  return TOOL_LABELS[name] ?? name;
}

type StepOf<K extends TranscriptStep['kind']> = TranscriptStep & { kind: K };

export type WorkStep = StepOf<'thinking' | 'tool'>;

/** The blocks a turn is shown in; each holds steps that followed one another. */
export type TurnBlockPart =
  /** What one request brought in, with its note. */
  | { kind: 'input'; steps: Array<StepOf<'input' | 'note'>> }
  /** Thinking and calls, which fold into one line. */
  | { kind: 'work'; steps: WorkStep[] }
  /** Messages of hers that arrived in the QQ chat. */
  | { kind: 'chat'; steps: Array<StepOf<'chat'>> }
  /** What the model wrote, and requests that failed, whether or not they were tried again. */
  | { kind: 'output'; steps: TranscriptStep[] }
  /** A change of what the requests carry or run with. */
  | { kind: 'setup'; steps: TranscriptStep[] }
  /** What later requests leave out: a failed attempt that got further than its request, or text
   * that was never sent. */
  | { kind: 'dropped'; steps: TranscriptStep[] };

function partKindOf(step: TranscriptStep): Exclude<TurnBlockPart['kind'], 'dropped'> {
  switch (step.kind) {
    case 'input':
    case 'note':
      return 'input';
    case 'thinking':
    case 'tool':
      return 'work';
    case 'chat':
      return 'chat';
    case 'system':
    case 'model':
    case 'thinking_level':
    case 'compaction':
      return 'setup';
    default:
      return 'output';
  }
}

/** The request a block of an answer came with; its step is named after both. */
function requestOf(step: TranscriptStep): string {
  return step.id.slice(0, step.id.lastIndexOf('.'));
}

/**
 * Puts neighbouring steps together, in their order. `dropped` is ignored inside a dropped part.
 * Calls of one request were made at once, so what the first of them sent goes below all of them.
 */
export function partsOf(steps: readonly TranscriptStep[], insideDropped = false): TurnBlockPart[] {
  const parts: TurnBlockPart[] = [];
  for (const step of steps) {
    const kind = step.dropped && !insideDropped ? 'dropped' : partKindOf(step);
    const last = parts[parts.length - 1];
    const above = parts[parts.length - 2];
    if (kind === 'work' && last?.kind === 'chat' && above?.kind === 'work') {
      const before = above.steps[above.steps.length - 1];
      if (before && requestOf(before) === requestOf(step)) {
        above.steps.push(step as WorkStep);
        continue;
      }
    }
    // Every batch of messages is a block of its own.
    const starts = kind === 'input' && step.kind === 'input';
    if (last?.kind === kind && !starts) (last.steps as TranscriptStep[]).push(step);
    else parts.push({ kind, steps: [step] } as TurnBlockPart);
  }
  // One line says all there is to a request that only failed.
  return parts.map((p) =>
    p.kind === 'dropped' && p.steps.every((s) => s.kind === 'failure')
      ? { kind: 'output', steps: p.steps }
      : p,
  );
}

/** How a line counts the calls of a tool: `verb n unit`. Calls that read the same add up. */
const CALL_COUNTS: Record<string, [verb: string, unit: string]> = {
  send_message: ['发送', '条消息'],
  unsend_message: ['撤回', '条消息'],
  read_chat: ['查看聊天记录', '次'],
  remember: ['记下', '条'],
  inspect_media: ['重看', '个附件'],
  open_forward: ['查看', '条合并转发'],
  group_info: ['查看群资料', '次'],
  web_search: ['搜索', '次'],
  bilibili_search: ['搜索', '次'],
  fetch_url: ['打开', '个网页'],
  x_post: ['查看', '条 X 推文'],
  douyin_post: ['查看', '条抖音'],
  bilibili_video: ['查看', '个 B 站视频'],
  bilibili_subtitles: ['查看 B 站字幕', '次'],
  read: ['读取', '个文件'],
  write: ['写入', '个文件'],
  edit: ['修改', '个文件'],
  bash: ['运行', '个命令'],
};

/** The tools whose calls count as the messages they sent or took back. */
const MESSAGE_TOOLS = new Set(['send_message', 'unsend_message']);

export interface WorkSummary {
  /** What was done, in the order it first happened. */
  done: string;
  /** What did not work out; empty when all did. */
  failed: string;
  /** A message the pre-send check turned back; empty when there is none. */
  held: string;
}

/** Thinking and calls in one line: how often each was done, and how long the thinking took. */
export function workSummary(steps: readonly WorkStep[]): WorkSummary {
  const thoughts = steps.filter((s) => s.kind === 'thinking');
  const thoughtMs = thoughts.reduce((sum, s) => sum + (s.durationMs ?? 0), 0);
  const counts = new Map<string, { verb: string; unit: string; n: number }>();
  let failed = 0;
  let held = 0;
  for (const step of steps) {
    if (step.kind === 'thinking') {
      counts.set('thinking', { verb: '思考', unit: '次', n: thoughts.length });
      continue;
    }
    const { name, result } = step;
    const ofMessages = MESSAGE_TOOLS.has(name);
    if (result?.bounced) held += 1;
    else if (result?.isError || (ofMessages && result?.messages === 0)) failed += 1;
    const n = ofMessages ? (result?.messages ?? 0) : 1;
    if (n === 0) continue;
    const [verb, unit] = CALL_COUNTS[name] ?? [toolLabel(name), '次'];
    const key = `${verb} ${unit}`;
    counts.set(key, { verb, unit, n: (counts.get(key)?.n ?? 0) + n });
  }
  const done = [...counts].map(([key, { verb, unit, n }]) => {
    if (key === 'thinking') {
      const time = thoughtMs > 0 ? formatDuration(thoughtMs) : '';
      if (n === 1 && time) return `${verb} ${time}`;
      return `${verb} ${n} 次${time && `共 ${time}`}`;
    }
    // Staying silent ends the turn, so there is nothing to count.
    return verb === TOOL_LABELS.stay_silent ? verb : `${verb} ${n} ${unit}`;
  });
  return {
    done: done.join('，'),
    failed: failed > 0 ? `${failed} 次失败` : '',
    held: held > 0 ? `${held} 条未发送` : '',
  };
}

/** Small sections share a title and so a part. */
const SECTION_TITLES: Record<string, string> = {
  preamble: '设定与规则',
  skills: 'Skill',
  model: '环境',
  cwd: '环境',
};

type SystemStep = StepOf<'system'>;

/** A changed tool is in both lists: its old form goes, its new form comes. */
function toolChanges({ toolsAdded, toolsRemoved }: SystemStep) {
  const removed = new Set(toolsRemoved);
  const added = new Set(toolsAdded.map((t) => t.name));
  return {
    fresh: toolsAdded.filter((t) => !removed.has(t.name)).length,
    updated: toolsAdded.filter((t) => removed.has(t.name)).length,
    gone: toolsRemoved.filter((name) => !added.has(name)),
  };
}

interface ParameterSchema {
  type?: unknown;
  enum?: unknown[];
  /** How a choice between fixed values is written as well. */
  anyOf?: Array<{ const?: unknown }>;
  description?: string;
}

function toolText({ name, description, parameters }: TranscriptToolSpec): string {
  const { properties = {}, required = [] } = parameters as {
    properties?: Record<string, ParameterSchema>;
    required?: string[];
  };
  const lines = Object.entries(properties).map(([key, schema]) => {
    const choices = schema.enum ?? schema.anyOf?.flatMap((o) => o.const ?? []) ?? [];
    const type = choices.length > 0 ? choices.join(' | ') : String(schema.type ?? '');
    const facts = [type, required.includes(key) ? '必填' : ''].filter(Boolean).join('，');
    return `- ${key}${facts && `（${facts}）`}${schema.description ? `：${schema.description}` : ''}`;
  });
  return [`### ${name}`, description, ...lines].join('\n');
}

export interface SystemPart {
  kind: 'section' | 'tools';
  title: string;
  /** How much it is, or what happened to it. */
  size: string;
  text: string;
}

/** The system prompt, or a later change to it, in the few parts worth telling apart. */
export function systemParts(step: SystemStep): SystemPart[] {
  const texts = new Map<string, string[]>();
  for (const { name, text } of step.sections) {
    const title = SECTION_TITLES[name] ?? name;
    texts.set(title, [...(texts.get(title) ?? []), ...(text === null ? [] : [text])]);
  }
  const parts = [...texts].map(([title, own]): SystemPart => {
    const text = own.join('\n\n');
    const size = own.length > 0 ? `${text.length.toLocaleString()} 字` : '去掉了';
    return { kind: 'section', title, size, text };
  });
  const { fresh, updated, gone } = toolChanges(step);
  const changed = updated > 0 || gone.length > 0 || step.sections.length === 0;
  const size = [
    ...(fresh > 0 ? [`${changed ? '加上 ' : ''}${fresh} 个`] : []),
    ...(updated > 0 ? [`更新 ${updated} 个`] : []),
    ...(gone.length > 0 ? [`去掉 ${gone.length} 个`] : []),
  ].join('、');
  if (size === '') return parts;
  const text = [
    ...(gone.length > 0 ? [`去掉的工具：${gone.join('、')}`] : []),
    ...step.toolsAdded.map(toolText),
  ].join('\n\n');
  return [...parts, { kind: 'tools', title: '工具', size, text }];
}

/** The arguments that say most about a call, most telling first. */
const TELLING_ARGS = [
  'query',
  'question',
  'prompt',
  'url',
  'video',
  'path',
  'command',
  'text',
  'card',
  'file',
  'sticker_id',
  'media_id',
  'message_id',
];

export interface Argument {
  name: string;
  value: string;
}

/** A call's arguments as text; what the model sent need not be an object. */
export function argumentsOf(args: unknown): Argument[] {
  if (typeof args !== 'object' || args === null) {
    return args === undefined || args === null ? [] : [{ name: '参数', value: String(args) }];
  }
  return Object.entries(args).map(([name, value]) => ({
    name,
    value: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
  }));
}

/** What a call was about, in one line: its most telling argument, else all of them. */
export function callSummary(args: unknown): string {
  const all = argumentsOf(args);
  const telling = TELLING_ARGS.flatMap((name) => all.find((a) => a.name === name) ?? [])[0];
  return oneLine(telling ? telling.value : all.map((a) => a.value).join(' · '));
}

/** The first line of a failed or refused call's answer. */
export function resultSummary(result: TranscriptToolResult): string {
  return oneLine(result.text.trim().split('\n')[0] ?? '');
}

/** The note without its element, one instruction per line. */
export function noteText(note: string): string {
  return note.replace(/^<turn_note>|<\/turn_note>$/g, '').trim();
}

/** Its instructions; each opens with a 【tag】, and one that lists things runs over more lines. */
export function noteCount(text: string): number {
  return Math.max(1, text.match(/^【/gm)?.length ?? 0);
}
