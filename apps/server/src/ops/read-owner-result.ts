import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { SendApproval } from '@eku-pi/shared';
import { eq, inArray } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import { messages, turnSnapshots } from '../db/schema.js';
import type { OwnerMessageState } from '../gateway/owner-inbox.js';
import { ATTACHMENT_NAMES, type MessageViewBuilder } from '../messages/message-view.js';
import { messageText } from '../messages/preview.js';
import { stepsOf } from '../transcript/session-steps.js';
import type { Draft, OwnerResult } from './owner-result.js';
import { messageIdsSchema, refusalOf } from './turns.js';

/** For a turn whose record has no reason of its own. */
const OUTCOME_ERRORS: Record<string, string> = {
  error: '这一轮出错了',
  timeout: '这一轮超时了',
  aborted: '这一轮中断了',
};

export interface OwnerResultDeps {
  handle: DatabaseHandle;
  viewBuilder: MessageViewBuilder;
  /** What waits for the owner's word in the chat. */
  approvalOf: (entityId: string) => SendApproval | null;
}

export function readOwnerResult(
  deps: OwnerResultDeps,
  id: string,
  message: OwnerMessageState,
): OwnerResult {
  const open = {
    id,
    draft: null,
    reply: '',
    sent: [],
    refusal: null,
    error: null,
    turnId: null,
  };
  switch (message.status) {
    case 'queued':
      return { ...open, status: 'queued' };
    case 'running': {
      const approval = deps.approvalOf(message.entityId);
      return approval
        ? { ...open, status: 'asking', draft: draftOf(approval) }
        : { ...open, status: 'running' };
    }
    case 'failed':
      return { ...open, status: 'failed', error: message.error };
    case 'done':
      return { ...open, ...turnResult(deps, message.turnId) };
  }
}

/** The end of a turn that answered the owner, from its record. */
function turnResult(
  { handle, viewBuilder }: OwnerResultDeps,
  turnId: string,
): Pick<OwnerResult, 'status' | 'reply' | 'sent' | 'refusal' | 'error' | 'turnId'> {
  const { db } = handle;
  const turn = db
    .select({
      outcome: turnSnapshots.outcome,
      error: turnSnapshots.error,
      entriesJson: turnSnapshots.turnEntriesJson,
      sentMessageIdsJson: turnSnapshots.sentMessageIdsJson,
    })
    .from(turnSnapshots)
    .where(eq(turnSnapshots.id, turnId))
    .get();
  if (!turn) {
    const error = '这一轮出错了，没有留下记录，原因看「通知」';
    return { status: 'failed', reply: '', sent: [], refusal: null, error, turnId: null };
  }
  // Written by the session manager from the session's own entries.
  const steps = stepsOf(JSON.parse(turn.entriesJson) as SessionEntry[]);
  const reply = steps.flatMap((s) => (s.kind === 'text' && !s.dropped ? [s.text.trim()] : []));
  const sentIds = messageIdsSchema.parse(JSON.parse(turn.sentMessageIdsJson));
  const sent = db
    .select()
    .from(messages)
    .where(inArray(messages.id, sentIds))
    .orderBy(messages.seq)
    .all()
    .flatMap((row) => {
      if (row.accountId === null || row.recalledAt !== null) return [];
      const view = { groupId: row.groupId, accountId: row.accountId };
      return viewBuilder
        .build({ view, selfDisplayName: '' }, [row])
        .map((message) => messageText(message, ''));
    });
  return {
    status: turn.outcome === 'completed' ? 'done' : 'failed',
    reply: reply.join('\n\n'),
    sent,
    refusal: sentIds.length === 0 ? refusalOf(steps) : null,
    turnId,
    error:
      turn.outcome === 'completed'
        ? null
        : (turn.error ?? OUTCOME_ERRORS[turn.outcome] ?? turn.outcome),
  };
}

export function draftOf({ id, text, quote, attachments }: SendApproval): Draft {
  const attached = attachments.map((a) => {
    // The owner has to know where a link leads.
    const about = [a.text, a.url].filter(Boolean).join(' ');
    return `[${ATTACHMENT_NAMES[a.kind]}${about && `：${about}`}]`;
  });
  return {
    id,
    quote: quote && `${quote.authorName ?? '不知道是谁'}：${quote.text}`,
    text: [text, ...attached].filter((part) => part !== '').join(' '),
  };
}
