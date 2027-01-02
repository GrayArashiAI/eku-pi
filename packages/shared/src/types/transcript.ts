import type { z } from 'zod';
import type { ownerMessageStatusSchema } from '../schemas/api.js';
import type { AttachmentKind, TriggerType } from './domain.js';
import type { MessageJudgment } from './judgment.js';

/** GET /api/transcript/conversations: what the 对话记录 list shows of each chat. */
export interface TranscriptConversation {
  entityId: string;
  /** A turn or a compaction is running. */
  running: boolean;
  /** A message of the owner's waits for its turn. */
  waiting: boolean;
  /** The running turn waits for the owner to approve a message to the chat. */
  approving: boolean;
  /** When the newest recorded turn ended; null without one. */
  lastTurnAt: number | null;
  /** Her newest message in the chat, as one line. */
  preview: string | null;
  /** Changes whenever the chat's transcript does. */
  revision: string;
}

/** GET /api/transcript: part of one chat's history, oldest first. */
export interface TranscriptPage {
  entityId: string;
  items: TranscriptItem[];
  /** The media the shown texts name, by the 8 characters behind their `#`. */
  media: Record<string, TranscriptMedia>;
  judgments: TranscriptJudgments;
  /** What the owner wrote that no item shows yet; only on the newest page. */
  ownerMessages: OwnerMessage[];
  /** What waits for the owner's word; only on the newest page. */
  approval: SendApproval | null;
  /** Item keys to page from; null where nothing more follows in that direction. */
  olderCursor: string | null;
  newerCursor: string | null;
}

/** How many of the newest items the live transcript keeps up to date. */
export const LIVE_ITEMS = 3;

/**
 * GET /api/transcript/live: the end of one chat's history while it is open, as server-sent events.
 * The first event has every part, later ones only the parts that changed.
 */
export interface TranscriptLive {
  /** A turn or a compaction is running. */
  running: boolean;
  /** The newest items; later events have only the ones that changed. */
  items: TranscriptItem[];
  /** What the model is writing right now; it goes behind the steps of the last item. */
  writing: TranscriptStep[];
  /** The chat's messages that the model has not got yet, as chat XML; null when there are none. */
  queued: string | null;
  /** What the queued messages wait for; null when they only come along with a later turn. */
  waitingFor: 'turn' | 'pause' | 'quiet' | null;
  /** The media the texts of this event name. */
  media: Record<string, TranscriptMedia>;
  /** Of the messages in the live items and the queue. */
  judgments: TranscriptJudgments;
  /** What the owner wrote that no item shows yet. */
  ownerMessages: OwnerMessage[];
  approval: SendApproval | null;
}

/** A message she wants to send to the chat while she answers the owner, as it would arrive. */
export interface SendApproval extends Pick<TranscriptOwnMessage, 'text' | 'quote' | 'attachments'> {
  id: string;
}

/** What the owner wrote to her outside the chat, until its turn ends. */
export interface OwnerMessage {
  id: string;
  text: string;
  at: number;
  status: z.infer<typeof ownerMessageStatusSchema>;
  /** Why no turn took it, or that a restart cut its turn short. */
  error: string | null;
  files?: SentFiles;
}

/**
 * What came with a message of the owner's, as it was then, by the path its text names. What the
 * library did not keep is missing.
 */
export type SentFiles = Record<string, TranscriptAttachment>;

/** Why she answered the shown messages or left them, by message id, such as `m58`. */
export type TranscriptJudgments = Record<string, MessageJudgment>;

export interface TranscriptMedia {
  contentId: string;
  kind: string;
  /** The file is still there. */
  available: boolean;
}

/** One turn, or the session entries between two turns. */
export interface TranscriptItem {
  /** Stable while the session grows; doubles as the paging cursor. */
  key: string;
  /** The first item of its session. */
  sessionStart: boolean;
  at: number;
  /** null for entries no finished turn covers: the running turn, a compaction while idle. */
  turn: TranscriptTurn | null;
  steps: TranscriptStep[];
}

export interface TranscriptTurn {
  id: string;
  triggerType: TriggerType;
  /** 'completed' | 'error' | 'aborted' | 'timeout' */
  outcome: string;
  /** The model wrote text without sending it. */
  uncalledSendAnomaly: boolean;
  error: string | null;
  /** The whole prompt of every request; cachedInputTokens is the cached part. */
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** Over the time the requests took, the wait for their first token included; null if unknown. */
  outputTokensPerSecond: number | null;
  estimatedCostUsd: number;
  durationMs: number;
}

export interface TranscriptToolSpec {
  name: string;
  description: string;
  parameters: unknown;
}

export interface TranscriptToolResult {
  text: string;
  /** Images the result carried besides the text. */
  images: number;
  isError: boolean;
  /** The pre-send check turned the message back. */
  bounced: boolean;
  /** Messages the call sent to the chat, or took back there. */
  messages: number;
  durationMs: number | null;
}

export interface TranscriptAttachment {
  kind: AttachmentKind;
  /** null when the bytes were never stored. */
  contentId: string | null;
  /** The file is still there. */
  available: boolean;
  /** The description of a picture or video, the title of a card, the name of any other file. */
  text: string | null;
  url: string | null;
}

/** One of her messages, as the chat shows it. */
export interface TranscriptOwnMessage {
  seq: number;
  at: number;
  text: string;
  /**
   * Its messageId, such as `m58`, is null when the turn does not name the quoted message, and its
   * authorName when it is not known who wrote that one.
   */
  quote: { messageId: string | null; authorName: string | null; text: string } | null;
  attachments: TranscriptAttachment[];
  recalled: boolean;
}

/** GET /api/transcript/message: the turn that shows a message; null when none does. */
export interface TranscriptMessagePlace {
  turnId: string | null;
}

/** GET /api/transcript/search: the messages that say what was searched for, newest first. */
export interface TranscriptSearchPage {
  hits: TranscriptHit[];
  /** Where the older ones go on; null when there are none. */
  cursor: number | null;
}

export interface TranscriptHit {
  id: string;
  entityId: string;
  at: number;
  /** null for her own messages. */
  authorName: string | null;
  text: string;
}

/** GET /api/transcript/search/:id: where the transcript shows a found message. */
export interface TranscriptHitPlace {
  /**
   * The turn that shows it, or else the turn with which the chat went past it; null when it waits
   * at the end of the chat.
   */
  turnId: string | null;
  /** The number the turn has it by, such as `m58`; null when the turn does not show it. */
  messageId: string | null;
}

/** A model with the thinking level it ran at, which means something else on another model. */
export interface TranscriptModel {
  id: string;
  /** null while the session does not say it. */
  thinkingLevel: string | null;
}

/**
 * How a failed request was made again: on another model, without the tool_choice the model does
 * not take, or as it was.
 */
export type TranscriptRetry = 'switched' | 'without_tool_choice' | 'again';

/** The order of the steps is the order in which the model gets them or wrote them. */
export type TranscriptStep = {
  id: string;
  at: number;
  /** Part of a failed attempt, which later requests leave out. */
  dropped: boolean;
} & (
  | {
      kind: 'system';
      /** null removes the section. */
      sections: Array<{ name: string; text: string | null }>;
      toolsAdded: TranscriptToolSpec[];
      toolsRemoved: string[];
    }
  /**
   * What the next request runs with differs from the last one's, also across sessions; switches
   * that no request ran with are not steps. A new model says its thinking level itself.
   */
  | { kind: 'model'; from: TranscriptModel; to: TranscriptModel }
  | { kind: 'thinking_level'; from: string; to: string }
  /** A user message: the turn's batch, or messages that came in while the turn ran. */
  | { kind: 'input'; text: string; files?: SentFiles }
  /** The turn note, which goes at the end of the request and never into the session. */
  | { kind: 'note'; text: string }
  /** durationMs: the whole model request it opened; null for a second one of the same request. */
  | { kind: 'thinking'; text: string; durationMs: number | null }
  /** Text beside the tool calls; nobody but the owner sees it. */
  | { kind: 'text'; text: string }
  | {
      kind: 'tool';
      name: string;
      args: unknown;
      /** She wrote the text without a call, and the app made it into this one. */
      fromText?: boolean;
      /** null while the call runs, or when the turn ended before it. */
      result: TranscriptToolResult | null;
    }
  /** A message of hers arrived in the QQ chat. */
  | { kind: 'chat'; message: TranscriptOwnMessage }
  /** retry: how the turn went on by itself; null when it did not. */
  | {
      kind: 'failure';
      reason: 'error' | 'aborted';
      message: string | null;
      retry: TranscriptRetry | null;
    }
  | { kind: 'compaction'; summary: string; tokensBefore: number }
  /** An entry type this page has no form for. */
  | { kind: 'other'; type: string; json: string }
);

/** Whether a step shows the chat message `messageId`, such as `m58`: hers, or one that came in. */
export function showsMessage(step: TranscriptStep, messageId: string): boolean {
  if (step.kind === 'chat') return `m${step.message.seq}` === messageId;
  return step.kind === 'input' && step.text.includes(`<msg id="${messageId}"`);
}
