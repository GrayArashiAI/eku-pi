import type { JudgmentImageMode, PersonaJudgmentConfig, ThinkingLevel } from './domain.js';

export type JudgmentStage = 'on_message' | 'pre_reply' | 'pre_send';
export type JudgmentRequestStatus = 'ok' | 'failed';
/** covered: called or follow until pre_reply found that her own messages already answered it. */
export type PointDecision =
  'called' | 'follow' | 'follow_held' | 'chime' | 'chime_held' | 'silent' | 'covered';
export type PointRoute = 'judged' | 'fallback';
export type ChimeEnd =
  'spoke' | 'abandoned' | 'upgraded' | 'superseded' | 'interrupted' | 'cancelled';
/** Why a message became a trigger; the explicit kinds are the stored TriggerKind values. */
export type TriggerReason = 'dm' | 'at' | 'reply' | 'wake' | 'alias' | 'follow' | 'chime';
export type DecisionQuestionType = 'noul' | 'score' | 'choice';

/**
 * Everything a question's texts depend on besides its template and the persona name. `m` is a
 * message id (m{seq}), `u` a member short id (u{n}), `targets` message ids; they are in the
 * group's numbering when the question was asked. A to_user question also keeps whom it named
 * (`userId`, users.id) and the name its input showed; neither is part of its texts.
 */
export type QuestionParams =
  | { family: 'to_self' | 'done' | 'follow' | 'chime' | 'still'; m: string }
  | { family: 'to_user'; m: string; u: string; userId: string; name: string }
  | { family: 'lookup'; targets: readonly string[] }
  /** `own` are her messages that may already answer `m`. */
  | { family: 'covered'; m: string; own: readonly string[] }
  | { family: 'recall'; memoryId: string; text: string; targets: readonly string[] }
  | { family: 'think'; targets: readonly string[]; levels: readonly ThinkingLevel[] }
  | {
      family: 'presend_retracted' | 'presend_answered' | 'presend_revise';
      targets: readonly string[];
      seen: string;
      fresh: readonly string[];
    }
  | { family: 'presend_injection'; targets: readonly string[] }
  /** `wakeups` are the delivered wakeups' labels (w{no}). */
  | { family: 'presend_injection_wakeup'; wakeups: readonly string[] };
export type QuestionFamily = QuestionParams['family'];

/** As stored in judgment_logs.questions_json; texts come from the template (by hash) and params. */
export interface StoredQuestion {
  id: string;
  /** API key the question was sent under (q0, q1, …). */
  key: string;
  family: QuestionFamily;
  params: QuestionParams;
  templateHash: string;
}

/** API DTO: a StoredQuestion rendered with its template and the logged persona name. */
export interface QuestionRecord {
  id: string;
  key: string;
  family: QuestionFamily;
  params: QuestionParams;
  type: DecisionQuestionType;
  instructions: string;
  trueDescription?: string;
  falseDescription?: string;
  levels?: string[];
  options?: Record<string, string>;
}

export type AnswerRecord =
  | { type: 'noul'; probability: number }
  /** levels: normalised over the returned levels; notLowest = 1 - levels[0]. */
  | { type: 'score'; levels: number[]; notLowest: number }
  | { type: 'choice'; choice: string; probabilities: Record<string, number> };

/** A threshold as compared: the base moved in logit space by the share and speaker offsets. */
export interface ThresholdRecord {
  base: number;
  share: number;
  speaker: number;
  cap: number;
  withoutShare: number;
  effective: number;
  score: number;
  /** Whether the question let its decision through; false for a follow the others rule blocked. */
  pass: boolean;
  /**
   * Set on a follow when the others rule applied (the message is to someone else and not to her),
   * which blocks the follow whatever its score.
   */
  blockedBy?: 'others';
}

/** The share computation of one on_message request. */
export interface PaceSnapshot {
  at: number;
  rowsRead: number;
  normalPauseSec: number;
  pauseSamples: number;
  pauseFallback: boolean;
  effectivePeople: number;
  typicalAmount: number;
  herAmount: number;
  ratio: number;
  allowed: number;
  excess: number;
  shareOffset: number;
}

/** Where an image block sits in a logged judgment input: offset into serialized_input. */
export interface InputMediaRef {
  offset: number;
  messageId: string;
  seq: number;
  ordinal: number;
  contentId: string;
  mimeType: string;
}

export interface DecisionAttemptRecord {
  providerId: string;
  modelId: string;
  startedAt: number;
  durationMs: number;
  error: string | null;
  category: string | null;
}

export interface ChimeDetail {
  score: number;
  effective: number;
  excess: number;
  pauseMs: number;
  stills: Array<{ logId: string; score: number; at: number }>;
  newMessages: number;
  endedAt: number | null;
}

export interface PreReplyDecision {
  lookupHint: boolean;
  thinkingLevel: ThinkingLevel | null;
  recallIds: string[];
  /** messages.id of the triggers her own messages already answered. */
  coveredIds: string[];
}

export interface PreSendDecision {
  action: 'send' | 'block' | 'revise';
  reason: 'retracted' | 'answered' | 'injection' | null;
  checkedToSeq: number;
  freshSeqs: number[];
}

/** Everything besides the input and questions that a judgment request depended on. */
export interface JudgmentConfigSnapshot {
  personaName: string;
  aliases: string[];
  judgmentRules: string;
  config: PersonaJudgmentConfig;
  imageMode: JudgmentImageMode;
  mergeWindowMs: number;
  mediaWaitMs: number;
}

// === API DTOs ===

export interface JudgmentLogDetail {
  id: string;
  stage: JudgmentStage;
  createdAt: number;
  status: JudgmentRequestStatus;
  error: string | null;
  providerId: string | null;
  modelId: string | null;
  durationMs: number;
  inputTokens: number;
  attempts: DecisionAttemptRecord[];
  serializedInput: string;
  inputMedia: InputMediaRef[];
  inputPrunedAt: number | null;
  questions: QuestionRecord[];
  answers: Record<string, AnswerRecord>;
  thresholds: Record<string, ThresholdRecord>;
  pace: PaceSnapshot | null;
  decision: PreReplyDecision | PreSendDecision | null;
  /** Loaded by config_hash. */
  config: JudgmentConfigSnapshot;
  pointIds: string[];
  turnId: string | null;
}

/** The persona's settings that a score is checked against. */
export type ThresholdSetting =
  | 'wakeThreshold'
  | 'followThreshold'
  | 'chimeThreshold'
  | 'coveredThreshold'
  | 'lookupThreshold'
  | 'recallThreshold';

/**
 * The settings that decide which messages she answers without being addressed, in the order they let
 * one through: she is woken before she follows or chimes in.
 */
export const ANSWER_SETTINGS = ['wakeThreshold', 'followThreshold', 'chimeThreshold'] as const;
export type AnswerSetting = (typeof ANSWER_SETTINGS)[number];

/** GET /api/judgment/estimates: what the settings would have done with the scores of late. */
export interface ThresholdEstimatesResponse {
  /** How many days each count covers; null while there is less than one day of scores. */
  days: Record<ThresholdSetting, number | null>;
  /**
   * How often each setting would have applied at 0.00, 0.01, … 1.00. For an AnswerSetting, how
   * often she would have answered because of it: moving the setting changes the count by the
   * messages she would answer or leave, so one that another setting lets through stays counted.
   */
  counts: Record<ThresholdSetting, number[]>;
}

/** A message whose answer depends on an AnswerSetting. */
export interface JudgedMessage {
  /** messages.id */
  id: string;
  entityId: string;
  at: number;
  author: string;
  text: string;
  /** What she said to it; null when she left it. */
  reply: string | null;
}

/** GET /api/judgment/changes: whom she would answer, or leave, with another value of a setting. */
export interface ThresholdChangesResponse {
  total: number;
  /** The newest of them, newest first. */
  messages: JudgedMessage[];
}

/** GET /api/judgment/message: one message, and how high the setting may be for her to answer it. */
export interface ThresholdMessageResponse {
  message: JudgedMessage;
  /** In steps of 0.01; -1 when no value makes her answer it. */
  highest: number;
}

/**
 * Why she answered a message of a group or left it. The first ones are what made her answer; a
 * held one is hers to answer had she spoken less of late.
 */
export type JudgmentReason =
  | 'at'
  | 'reply'
  | 'alias'
  | 'wake'
  | 'follow'
  | 'chime'
  /** It talks to someone else. */
  | 'others'
  | 'not_wake'
  | 'not_follow'
  | 'not_chime'
  | 'follow_held'
  | 'chime_held'
  /** Only the sender's odds multiplier kept her from it. */
  | 'multiplier'
  | 'covered'
  | 'chime_abandoned'
  | 'chime_superseded'
  | 'chime_interrupted'
  | 'chime_cancelled'
  /** The request failed, and nothing addressed her. */
  | 'failed';

/** The reasons in words, for the owner. */
export const JUDGMENT_REASON_TEXTS: Record<JudgmentReason, string> = {
  at: '@ 了角色。',
  reply: '引用了角色的消息。',
  alias: '叫了角色的名字。',
  wake: '没有 @，但看起来在跟角色说话。',
  follow: '角色刚说过话，看起来还在跟角色聊。',
  chime: '没人找角色，是角色自己想说的。',
  others: '在跟别人说话。',
  not_wake: '看起来没在跟角色说话。',
  not_follow: '看起来没在跟角色聊。',
  not_chime: '角色不太想插话。',
  follow_held: '角色想继续聊，但最近说得够多了。',
  chime_held: '角色想插话，但最近说得够多了。',
  multiplier: '这位群友的回复倍率较低，所以没回。',
  covered: '角色刚才的话已经回应了这条，或者它只是附和。',
  chime_abandoned: '角色想插话，等的时候话题过去了。',
  chime_superseded: '角色想插话，但当时要回别的消息。',
  chime_interrupted: '角色想插话，等的时候服务重启了。',
  chime_cancelled: '角色想插话，还没说就取消了。',
  failed: '判断失败，当时只回 @、引用和叫名字的消息。',
};

export interface MessageJudgment {
  /** messages.id */
  messageId: string;
  reason: JudgmentReason;
  /** The request that decided it; null once the log is gone. */
  logId: string | null;
}
