import type { ChatType, TriggerKind, TriggerReason, TriggerType } from '@eku-pi/shared';
import { z } from 'zod';

/**
 * Why a trigger is answered, higher first: the note and the turn's mode follow the top reason of
 * the batch, and a message pushed twice keeps its higher reason.
 */
export const REASON_PRECEDENCE: Record<TriggerReason, number> = {
  dm: 7,
  at: 6,
  reply: 5,
  wake: 4,
  alias: 3,
  follow: 2,
  chime: 1,
};

/** The turn's mode (messages.reply_mode, turn_snapshots.trigger_type) for a reason. */
export function modeOf(reason: TriggerReason): TriggerType {
  switch (reason) {
    case 'follow':
      return 'follow';
    case 'chime':
      return 'chime';
    default:
      return 'addressed';
  }
}

export function topReason(triggers: ReadonlyArray<{ reason: TriggerReason }>): TriggerReason {
  const first = triggers[0];
  if (!first) throw new Error('topReason needs at least one trigger');
  return triggers.reduce(
    (best, t) => (REASON_PRECEDENCE[t.reason] > REASON_PRECEDENCE[best] ? t.reason : best),
    first.reason,
  );
}

/** Higher wins; a message without a trigger ranks 0. Ranks the stored explicit signal. */
function rank(kind: TriggerKind | null): number {
  return kind === null ? 0 : REASON_PRECEDENCE[kind];
}

/** True when `next` ranks strictly above `stored`. */
export function outranks(next: TriggerKind | null, stored: TriggerKind | null): boolean {
  return rank(next) > rank(stored);
}

export interface TriggerFacts {
  chatType: ChatType;
  isAtBot: boolean;
  isReplyToBot: boolean;
  /** Stored text: mentions are U+E000 key U+E001 tokens. */
  normalizedContent: string;
  /** users.is_bot_manual || the platform's bot flag. */
  senderIsBot: boolean;
  /** users.bot_allow_at_reply */
  senderBotAllowAtReply: boolean;
}

// Mention tokens and whitespace in front of the first word; "@小明 小助手，……" still calls the bot.
const LEADING_MENTIONS_RE = /^(?:\s|\uE000[^\uE000\uE001]{1,128}\uE001)+/u;

function startsWithName(text: string, names: readonly string[]): boolean {
  const head = text.replace(LEADING_MENTIONS_RE, '').toLowerCase();
  return names.some((name) => {
    const key = name.trim().toLowerCase();
    // An empty name would match every message.
    return key.length > 0 && head.startsWith(key);
  });
}

/**
 * The one trigger rule, used for new rows and for duplicate pushes alike. Null when the entity
 * is missing or disabled, when a bot sender is not allowed to call the bot, or when nothing in
 * the message addresses the bot.
 */
export function computeTrigger(
  facts: TriggerFacts,
  entity: { enabled: boolean } | undefined,
  persona: { name: string; aliases: readonly string[] } | undefined,
): TriggerKind | null {
  if (!entity?.enabled) return null;
  // Two bots answering each other never stop, so a bot only gets through with an explicit @
  // and the owner's permission.
  if (facts.senderIsBot && !(facts.isAtBot && facts.senderBotAllowAtReply)) return null;
  if (facts.chatType === 'dm') return 'dm';
  if (facts.isAtBot) return 'at';
  if (facts.isReplyToBot) return 'reply';
  if (persona && startsWithName(facts.normalizedContent, [persona.name, ...persona.aliases])) {
    return 'alias';
  }
  return null;
}

export const triggerKindSchema = z.enum(['dm', 'at', 'reply', 'alias']);
