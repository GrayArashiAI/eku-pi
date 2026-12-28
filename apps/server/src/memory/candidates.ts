import { MENTION_TOKEN_RE, type PersonaMemoryConfig } from '@eku-pi/shared';
import { z } from 'zod';
import type { EntityRow } from '../db/entities.js';
import type { MessageRow } from '../db/messages.js';
import type { JudgmentTrigger } from '../judgment/engine.js';
import { clarity, curveOf, hasFaded } from './forgetting.js';
import { aboutUserIdsOf, type MemoryEntryRow } from './types.js';

/** pre_reply's recall questions: one per item, at most maxItems of them injected. */
export interface RecallCandidates {
  /** text: the stored content as written inside 「…」, without any display name. */
  items: ReadonlyArray<{ memoryId: string; text: string }>;
  maxItems: number;
}

export interface RecallCandidateSource {
  /**
   * DB reads only; no items when memory is off for the entity's persona. Senders and text are read
   * from the trigger rows.
   */
  candidatesFor(input: {
    entity: EntityRow;
    triggers: readonly JudgmentTrigger[];
    toSeq: number;
  }): RecallCandidates;
}

// Runs of scripts written without spaces between words: every pair of neighbouring characters
// is a term, which matches words of any length without a dictionary. ー and 々 belong to no
// script of their own but sit inside words (ゲーム, 人々).
const CJK_RUN_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30fc\u3005]+/gu;
const ASCII_WORD_RE = /[a-z0-9]{2,}/g;

/** CJK bigrams and ASCII words of two or more characters, lowercased; mention tokens are left out. */
export function topicTerms(text: string): Set<string> {
  const plain = text.replace(MENTION_TOKEN_RE, ' ').toLowerCase();
  const terms = new Set<string>();
  for (const [run] of plain.matchAll(CJK_RUN_RE)) {
    const chars = Array.from(run);
    for (let i = 0; i + 1 < chars.length; i++) terms.add(`${chars[i]}${chars[i + 1]}`);
  }
  for (const [word] of plain.matchAll(ASCII_WORD_RE)) terms.add(word);
  return terms;
}

function sharedCount(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let n = 0;
  for (const term of a) if (b.has(term)) n++;
  return n;
}

/**
 * Orders the book's entries for pre_reply: tier 0 is about a trigger sender, tier 1 about another
 * present person, tier 2 chat-wide or about absent people and sharing at least
 * proactiveRecallTopicMinShared topic terms with the triggers (otherwise left out). Inside a tier
 * by shared terms, then clarity (kept = 1), then the newest source. Faded and excluded entries
 * are left out; the first proactiveRecallCandidates are returned.
 */
export function rankCandidates(
  entries: readonly MemoryEntryRow[],
  input: {
    triggerSenders: ReadonlySet<string>;
    present: ReadonlySet<string>;
    topicTerms: ReadonlySet<string>;
    excluded: ReadonlySet<string>;
    now: number;
    cfg: PersonaMemoryConfig;
  },
): MemoryEntryRow[] {
  const { cfg, now } = input;
  const ranked: Array<{ entry: MemoryEntryRow; tier: number; shared: number; clarity: number }> =
    [];
  for (const entry of entries) {
    if (entry.status !== 'active') throw new Error(`Entry ${entry.id} is not active`);
    if (input.excluded.has(entry.id)) continue;
    if (hasFaded(entry, now, cfg)) continue;
    const about = entry.aboutGroup ? [] : aboutUserIdsOf(entry);
    const shared = sharedCount(topicTerms(entry.content), input.topicTerms);
    let tier: number;
    if (about.some((id) => input.triggerSenders.has(id))) tier = 0;
    else if (about.some((id) => input.present.has(id))) tier = 1;
    else if (shared >= cfg.proactiveRecallTopicMinShared) tier = 2;
    else continue;
    ranked.push({
      entry,
      tier,
      shared,
      clarity: entry.isKept ? 1 : clarity(curveOf(entry, cfg), now),
    });
  }
  ranked.sort(
    (a, b) =>
      a.tier - b.tier ||
      b.shared - a.shared ||
      b.clarity - a.clarity ||
      b.entry.sourceLastMsgAt - a.entry.sourceLastMsgAt ||
      (a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0),
  );
  return ranked.slice(0, cfg.proactiveRecallCandidates).map((r) => r.entry);
}

const idListSchema = z.array(z.string().min(1));

/**
 * The people of the chat around a reply: senders of the trigger rows first (the newest trigger
 * first), then the senders and mentioned members of the window rows by their newest appearance.
 * `window` is the newest rows up to the turn's seq, ascending; outbound rows have no sender.
 */
export function presentPeople(
  window: ReadonlyArray<Pick<MessageRow, 'seq' | 'userId' | 'mentionedUserIdsJson'>>,
  triggerRows: ReadonlyArray<Pick<MessageRow, 'seq' | 'userId'>>,
): { triggerSenders: string[]; present: string[] } {
  const triggerSenders: string[] = [];
  for (const row of [...triggerRows].sort((a, b) => b.seq - a.seq)) {
    if (row.userId !== null && !triggerSenders.includes(row.userId)) {
      triggerSenders.push(row.userId);
    }
  }
  const present = [...triggerSenders];
  for (const row of [...window].sort((a, b) => b.seq - a.seq)) {
    const ids = [
      ...(row.userId === null ? [] : [row.userId]),
      ...idListSchema.parse(JSON.parse(row.mentionedUserIdsJson)),
    ];
    for (const id of ids) if (!present.includes(id)) present.push(id);
  }
  return { triggerSenders, present };
}
