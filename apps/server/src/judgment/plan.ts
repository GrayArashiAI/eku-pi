import type { SerializableMessage, TriggerKind } from '@eku-pi/shared';
import type { MessageRow } from '../db/messages.js';
import { formatMessageId } from '../messages/message-view.js';
import { buildQuestion, type PlannedQuestion } from './questions.js';

export interface AddresseeCandidate {
  userId: string;
  uid: string;
  name: string;
}

/** A stored row with its rendering: marks use the row's user id, questions the rendered uid. */
export interface ViewMessage {
  row: MessageRow;
  message: SerializableMessage;
}

export interface PlanMessage {
  row: MessageRow;
  /** messages.trigger_kind. */
  signal: TriggerKind | null;
  senderUid: string;
  /** users.decision_odds_multiplier. */
  senderMultiplier: number;
  inConversation: boolean;
  candidates: readonly AddresseeCandidate[];
}

/** One judged message's question ids inside the request. */
export interface MessageQuestions {
  wake: string | null;
  follow: string | null;
  chime: string | null;
  done: string;
  addressees: ReadonlyArray<{ id: string; userId: string }>;
}

export interface OnMessagePlan {
  /** In send order: per message to.self, to.u*, done, follow, chime; still last. */
  questions: PlannedQuestion[];
  /** By message id. */
  perMessage: ReadonlyMap<string, MessageQuestions>;
  still: string | null;
  atOnly: boolean;
}

export function isExplicitAddress(signal: TriggerKind | null): boolean {
  return signal === 'at' || signal === 'reply';
}

/**
 * Which questions each judged message gets: explicit @/reply and at-only groups skip to.self;
 * follow only in conversation; chime only out of conversation, when a chime may start and the
 * request is not a recovery; done and the addressee questions always; still once per request
 * while a chime wait is active.
 */
export function planOnMessage(input: {
  messages: readonly PlanMessage[];
  personaName: string;
  chimeSeq: number | null;
  allowChime: boolean;
  atOnly: boolean;
  recovered: boolean;
}): OnMessagePlan {
  if (input.messages.length === 0) throw new Error('A judgment plan needs at least one message');
  const questions: PlannedQuestion[] = [];
  const perMessage = new Map<string, MessageQuestions>();
  let prevSeq = -Infinity;
  const ask = (q: PlannedQuestion): string => {
    questions.push(q);
    return q.id;
  };
  for (const pm of input.messages) {
    if (pm.row.seq <= prevSeq) throw new Error('Judged messages must be in ascending seq order');
    prevSeq = pm.row.seq;
    if (pm.row.direction !== 'in') throw new Error(`Judged message ${pm.row.id} is not inbound`);
    if (pm.signal === 'dm') throw new Error(`DM message ${pm.row.id} cannot be judged`);
    const m = formatMessageId(pm.row.seq);
    const askWake = !isExplicitAddress(pm.signal) && !input.atOnly;
    const wake = askWake ? ask(buildQuestion({ family: 'to_self', m }, input.personaName)) : null;
    const addressees = pm.candidates.map((c) => ({
      id: ask(
        buildQuestion(
          { family: 'to_user', m, u: c.uid, userId: c.userId, name: c.name },
          input.personaName,
        ),
      ),
      userId: c.userId,
    }));
    const done = ask(buildQuestion({ family: 'done', m }, input.personaName));
    const follow =
      askWake && pm.inConversation
        ? ask(buildQuestion({ family: 'follow', m }, input.personaName))
        : null;
    const chime =
      askWake && !pm.inConversation && input.allowChime && !input.recovered
        ? ask(buildQuestion({ family: 'chime', m }, input.personaName))
        : null;
    perMessage.set(pm.row.id, { wake, follow, chime, done, addressees });
  }
  const still =
    input.chimeSeq === null
      ? null
      : ask(
          buildQuestion({ family: 'still', m: formatMessageId(input.chimeSeq) }, input.personaName),
        );
  return { questions, perMessage, still, atOnly: input.atOnly };
}

/**
 * Whom a judged message may be talking to, besides her. `rows`: the inputContextMessages rows
 * ending at the target (all inside the input). The last `limit` distinct speakers before the
 * target (her and the sender excluded), then the quoted author, then the mentioned users; only
 * candidates whose uid is visible in the input are kept, because the questions name candidates
 * by uid alone.
 */
export function addresseeCandidates(
  rows: readonly ViewMessage[],
  target: ViewMessage,
  quotedAuthor: AddresseeCandidate | null,
  mentioned: readonly AddresseeCandidate[],
  visibleUids: ReadonlySet<string>,
  limit: number,
): AddresseeCandidate[] {
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error(`limit must be a non-negative integer, got ${limit}`);
  }
  const sender = target.row.userId;
  const out: AddresseeCandidate[] = [];
  const seen = new Set<string>();
  const add = (c: AddresseeCandidate) => {
    if (c.userId === sender || seen.has(c.userId)) return;
    seen.add(c.userId);
    out.push(c);
  };
  let speakers = 0;
  for (let i = rows.length - 1; i >= 0 && speakers < limit; i -= 1) {
    const { row, message } = rows[i] as ViewMessage;
    if (row.seq >= target.row.seq || message.isSelf || row.userId === null) continue;
    if (row.userId === sender || seen.has(row.userId)) continue;
    add({ userId: row.userId, uid: message.uid, name: message.displayName });
    speakers += 1;
  }
  if (quotedAuthor) add(quotedAuthor);
  for (const m of mentioned) add(m);
  return out.filter((c) => visibleUids.has(c.uid));
}
