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
  /** The turns it starts; missing where the message was left. */
  trigger?: TriggerType;
  adjust?: Adjust;
}

const REASONS: Record<JudgmentReason, Reason> = {
  at: { trigger: 'addressed' },
  reply: { trigger: 'addressed' },
  alias: { trigger: 'addressed' },
  wake: { trigger: 'addressed', adjust: 'wakeThreshold' },
  follow: { trigger: 'follow', adjust: 'followThreshold' },
  chime: { trigger: 'chime', adjust: 'chimeThreshold' },
  others: { adjust: 'judgmentRules' },
  not_wake: { adjust: 'wakeThreshold' },
  not_follow: { adjust: 'followThreshold' },
  not_chime: { adjust: 'chimeThreshold' },
  follow_held: { adjust: 'paceCrowd' },
  chime_held: { adjust: 'paceCrowd' },
  multiplier: { adjust: 'user' },
  covered: { adjust: 'coveredThreshold' },
  chime_abandoned: {},
  chime_superseded: {},
  chime_interrupted: {},
  chime_cancelled: {},
  failed: {},
};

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
