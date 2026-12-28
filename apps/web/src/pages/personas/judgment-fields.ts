import { type PersonaJudgmentSettings, personaJudgmentConfigSchema } from '@eku-pi/shared';
import type { ParamEdits, ParamSpec } from './params.js';

export type JudgmentKey = keyof PersonaJudgmentSettings;
export type JudgmentEdits = ParamEdits<JudgmentKey>;

const threshold = (label: string, description: string): ParamSpec => ({
  label,
  description,
  min: 0,
  max: 1,
  step: 0.05,
  isThreshold: true,
});

const seconds = (label: string, max: number, step: number, description: string): ParamSpec => ({
  label,
  description,
  min: 0,
  max,
  step,
});

// A Record, so a judgment setting cannot be left without its texts.
export const JUDGMENT_FIELDS: Record<JudgmentKey, ParamSpec> = {
  wakeThreshold: threshold('唤醒', '没有 @ 也没有引用，但像在跟角色说话。'),
  followThreshold: threshold('继续对话', '角色刚说过话，看起来还在跟角色聊。'),
  chimeThreshold: threshold('插话', '没人找角色，角色自己想说。'),
  paceCrowd: {
    label: '主动说话的量',
    description: '人多时最多说到一位普通群友的几倍，人少时按比例降低。',
    min: 0,
    max: 10,
    step: 0.1,
  },
  waitMinSec: seconds('最快多久回', 600, 1, '对方发完最后一条后，至少等这么久。'),
  waitMaxSec: seconds('最慢多久回', 3600, 1, '到点就回，不再等对方说完。'),
  chimeMaxWaitSec: {
    ...seconds('插话最慢多久开口', 3600, 10, '平时等群里停一下就说。'),
    min: 1,
    precision: 0,
  },
  coveredThreshold: threshold(
    '已回应',
    '角色说过的话已经回应了这条消息，或者它只是附和，就不再回。',
  ),
  lookupThreshold: threshold('查资料', '回复前提醒角色先上网查。'),
  recallThreshold: threshold(
    '主动想起',
    '回复前想起相关的记忆。想起得越多，越容易想起不相干的事。',
  ),
};

export const WAITS: readonly JudgmentKey[] = ['waitMinSec', 'waitMaxSec', 'chimeMaxWaitSec'];
export const MORE_JUDGMENT = ['coveredThreshold', 'lookupThreshold'] as const;

function timesADay(count: number, days: number): string {
  if (count === 0) return ' 0 次';
  const times = Math.round(count / days);
  return times === 0 ? '不到 1 次' : `约 ${times} 次`;
}

/**
 * How often a threshold lets something through in a day, and how often it would at `edited`.
 * `counts` has a number for each step of 0.01.
 */
export function timesText(
  counts: readonly number[],
  days: number,
  saved: number,
  edited: number,
): string {
  const at = (threshold: number) => timesADay(counts[Math.round(threshold * 100)] ?? 0, days);
  return edited === saved ? `一天${at(saved)}` : `一天${at(saved)}，改后${at(edited)}`;
}

/** Whether a message would be answered at a threshold; `highest` is of ThresholdMessageResponse. */
export function answerText(highest: number, threshold: number, isEdited: boolean): string {
  if (highest < 0) return '怎么调都不会回';
  if (highest >= 100) return '怎么调都会回';
  const answers = Math.round(threshold * 100) <= highest;
  return `${isEdited ? '调到这里' : '现在'}${answers ? '会回' : '不会回'}`;
}

/** The judgment fields to send: changed values, and removals of stored overrides. */
export function judgmentPatch(
  edits: JudgmentEdits,
  baseline: PersonaJudgmentSettings,
  overrides: Partial<PersonaJudgmentSettings>,
): JudgmentEdits {
  const patch: JudgmentEdits = {};
  for (const key of Object.keys(edits) as JudgmentKey[]) {
    const edit = edits[key];
    if (edit === undefined) continue;
    if (edit === null) {
      if (key in overrides) patch[key] = null;
    } else if (edit !== baseline[key]) {
      patch[key] = edit;
    }
  }
  return patch;
}

/** Why the edited settings would be refused, with the fields as they are labelled; null when they are fine. */
export function judgmentProblem(
  edits: JudgmentEdits,
  baseline: PersonaJudgmentSettings,
  defaults: PersonaJudgmentSettings,
): string | null {
  const settings: PersonaJudgmentSettings = { ...baseline };
  for (const key of Object.keys(edits) as JudgmentKey[]) {
    const edit = edits[key];
    if (edit !== undefined) settings[key] = edit ?? defaults[key];
  }
  const issue = personaJudgmentConfigSchema.safeParse(settings).error?.issues[0];
  if (!issue) return null;
  return issue.message.replace(/ ?([A-Za-z]+) ?/g, (text, word: string) =>
    word in JUDGMENT_FIELDS ? `「${JUDGMENT_FIELDS[word as JudgmentKey].label}」` : text,
  );
}
