import {
  ANSWER_SETTINGS,
  type JudgmentReason,
  type MessageJudgment,
  type ThresholdSetting,
  type TranscriptJudgments,
  type TriggerType,
} from '@eku-pi/shared';

/** Where the owner can change what becomes of such a message. */
type Adjust = ThresholdSetting | 'paceCrowd' | 'judgmentRules' | 'user';

interface Reason {
  text: string;
  /** The turns it starts; missing where the message was left. */
  trigger?: TriggerType;
  adjust?: Adjust;
}

const REASONS: Record<JudgmentReason, Reason> = {
  at: { text: '@ 了角色。', trigger: 'addressed' },
  reply: { text: '引用了角色的消息。', trigger: 'addressed' },
  alias: { text: '叫了角色的名字。', trigger: 'addressed' },
  wake: {
    text: '没有 @，但看起来在跟角色说话。',
    trigger: 'addressed',
    adjust: 'wakeThreshold',
  },
  follow: {
    text: '角色刚说过话，看起来还在跟角色聊。',
    trigger: 'follow',
    adjust: 'followThreshold',
  },
  chime: { text: '没人找角色，是角色自己想说的。', trigger: 'chime', adjust: 'chimeThreshold' },
  others: { text: '在跟别人说话。', adjust: 'judgmentRules' },
  not_wake: { text: '看起来没在跟角色说话。', adjust: 'wakeThreshold' },
  not_follow: { text: '看起来没在跟角色聊。', adjust: 'followThreshold' },
  not_chime: { text: '角色不太想插话。', adjust: 'chimeThreshold' },
  follow_held: { text: '角色想继续聊，但最近说得够多了。', adjust: 'paceCrowd' },
  chime_held: { text: '角色想插话，但最近说得够多了。', adjust: 'paceCrowd' },
  multiplier: { text: '这位群友的回复倍率较低，所以没回。', adjust: 'user' },
  covered: {
    text: '角色刚才的话已经回应了这条，或者它只是附和。',
    adjust: 'coveredThreshold',
  },
  chime_abandoned: { text: '角色想插话，等的时候话题过去了。' },
  chime_superseded: { text: '角色想插话，但当时要回别的消息。' },
  chime_interrupted: { text: '角色想插话，等的时候服务重启了。' },
  chime_cancelled: { text: '角色想插话，还没说就取消了。' },
  failed: { text: '判断失败，当时只回 @、引用和叫名字的消息。' },
};

export function reasonText(reason: JudgmentReason): string {
  return REASONS[reason].text;
}

export function wasLeft(judgment: MessageJudgment | undefined): judgment is MessageJudgment {
  return judgment !== undefined && REASONS[judgment.reason].trigger === undefined;
}

/** The address of the setting to change, with the message where the setting shows it. */
export function adjustHref(judgment: MessageJudgment, personaId: string): string | null {
  const { adjust } = REASONS[judgment.reason];
  if (adjust === undefined) return null;
  if (adjust === 'user') return '#/users-groups';
  const setting = `#/personas/${personaId}/judgment/${adjust}`;
  return ANSWER_SETTINGS.some((s) => s === adjust) ? `${setting}/${judgment.messageId}` : setting;
}

/**
 * Why the messages a request answers are answered, each reason once. For the ones that started the
 * turn, only the reasons that start such a turn.
 */
export function reasonsOf(
  targets: Iterable<string>,
  judgments: TranscriptJudgments,
  trigger?: TriggerType,
): MessageJudgment[] {
  const byReason = new Map<JudgmentReason, MessageJudgment>();
  for (const id of targets) {
    const judgment = judgments[id];
    if (!judgment) continue;
    const starts = REASONS[judgment.reason].trigger;
    if (starts === undefined || (trigger !== undefined && starts !== trigger)) continue;
    byReason.set(judgment.reason, judgment);
  }
  return [...byReason.values()];
}
