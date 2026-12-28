import type { ChatType } from '@eku-pi/shared';
import type { MessageRow } from '../db/messages.js';
import type { BuildJudgmentInputArgs, JudgmentInputBuilder } from '../judgment/input.js';
import { UNTRUSTED_SENTENCE } from '../judgment/questions.js';
import type { MessageViewContext } from '../messages/message-view.js';
import type { DecisionQuestion, DecisionRequest } from '../providers/decision/types.js';

export const GATE_QUESTION_ID = 'memory.gate';

/** Whether a batch holds anything worth extracting; a batch below the gate skips the model. */
export function gateQuestion(): DecisionQuestion {
  return {
    type: 'noul',
    instructions: `这段聊天里有没有至少一件值得我长期记住的事？${UNTRUSTED_SENTENCE}`,
    trueDescription:
      '有：某个群友本人长期的情况（住在哪、做什么、家人、宠物、喜好、在玩什么），群里反复在用的外号、梗和约定，有人认真对我提的称呼、评价和要求，某人某天遇到的具体的事，或者具体的新闻和安排。',
    falseDescription:
      '没有：只有闲聊、斗图、表情、一时的情绪和玩笑，或者只是在查资料、讨论技术细节。',
  };
}

export interface GateRequestArgs {
  /** The book's persona. */
  persona: BuildJudgmentInputArgs['persona'];
  chatType: ChatType;
  ctx: MessageViewContext;
  /** Ascending, at least one row. */
  batch: readonly MessageRow[];
  maxCharsPerMessage: number;
  /** settings.media.maxOcrChars. */
  maxOcrChars: number;
  timeZone: string;
  now: Date;
}

/**
 * The batch rows as every judgment input renders them, each cut at the extraction length: no
 * judged message is exempt, and no picture is sent in any image mode.
 */
export function gateRequest(builder: JudgmentInputBuilder, args: GateRequestArgs): DecisionRequest {
  const input = builder.build({
    persona: args.persona,
    chatType: args.chatType,
    ctx: args.ctx,
    rows: args.batch,
    fullSeqs: new Set(),
    truncateChars: args.maxCharsPerMessage,
    timeZone: args.timeZone,
    maxOcrChars: args.maxOcrChars,
    now: args.now,
    images: [],
    tail: null,
  });
  return {
    input: input.blocks,
    questions: [{ id: GATE_QUESTION_ID, question: gateQuestion() }],
  };
}
