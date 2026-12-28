import { encodeMentionToken, sanitizeDisplayName, sanitizeOptionalLabel } from '@eku-pi/shared';
import { and, eq } from 'drizzle-orm';
import type { OutboundMention } from '../adapters/platform.js';
import { CODE_SEGMENT_RE } from '../adapters/qq/markdown.js';
import type { DatabaseHandle } from '../db/database.js';
import type { EntityViewKey } from '../db/messages.js';
import { groupMemberProfiles, userMappings, users } from '../db/schema.js';
import {
  formatUserShortId,
  memberDisplayName,
  parseUserShortId,
} from '../messages/message-view.js';

/** A member of the group that a message can @. `key` is the internal user id. */
export interface MentionTarget extends OutboundMention {
  /** 'u{n}', as the chat shows it. */
  uid: string;
  /** What the chat calls the member besides the uid: the display name, and call_as when set. */
  names: string[];
}

const UID_IN_TEXT_RE = /@(u\d+)(?!\w)/g;
/** A first line that only reads as Markdown when nothing stands before it. */
const LINE_STRUCTURE_RE = /^(?:```|#{1,6}\s|[-*+]\s|>|\d+\.\s|\|)/;

/**
 * The member of the view's group with this short id. 'unreachable' has no id on this account, so the
 * platform cannot @ them.
 */
export function findMentionTarget(
  handle: DatabaseHandle,
  view: EntityViewKey,
  shortId: number,
): MentionTarget | 'not_found' | 'unreachable' {
  const member = handle.db
    .select({ profile: groupMemberProfiles, user: users })
    .from(groupMemberProfiles)
    .innerJoin(users, eq(users.id, groupMemberProfiles.userId))
    .where(
      and(eq(groupMemberProfiles.groupId, view.groupId), eq(groupMemberProfiles.shortId, shortId)),
    )
    .get();
  if (!member) return 'not_found';
  const { profile, user } = member;
  const mappings = handle.db
    .select()
    .from(userMappings)
    .where(eq(userMappings.userId, user.id))
    .all();
  // One union id can link several ids of one account; the one seen last is the one in use.
  const own = mappings
    .filter((m) => m.accountId === view.accountId)
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt)[0];
  if (!own) return 'unreachable';
  const displayName = sanitizeDisplayName(
    memberDisplayName({ user, profile, mappings, accountId: view.accountId }),
  );
  const callAs = sanitizeOptionalLabel(user.salutation);
  return {
    key: user.id,
    platformUserId: own.platformUserId,
    displayName,
    uid: formatUserShortId(shortId),
    names: callAs !== null && callAs !== displayName ? [displayName, callAs] : [displayName],
  };
}

function outsideCode(text: string, fn: (part: string) => string): string {
  return text
    .split(CODE_SEGMENT_RE)
    .map((part, i) => (i % 2 === 1 ? part : fn(part)))
    .join('');
}

/** The short ids of each distinct "@u{n}" in the text, outside code. */
export function shortIdsWrittenIn(text: string): number[] {
  const found = new Set<number>();
  outsideCode(text, (part) => {
    for (const match of part.matchAll(UID_IN_TEXT_RE)) {
      const shortId = parseUserShortId(match[1] as string);
      if (shortId !== null) found.add(shortId);
    }
    return part;
  });
  return [...found];
}

/**
 * Puts a mention token for each target into the segments of one message: wherever the text has
 * "@u3", or @ and the member's name, outside code. A target the text does not write that way goes
 * before the first segment.
 */
export function placeMentions(
  segments: readonly string[],
  targets: readonly MentionTarget[],
): string[] {
  if (targets.length === 0) return [...segments];
  const byWriting = new Map<string, MentionTarget>();
  for (const t of targets) byWriting.set(t.uid, t);
  for (const t of targets) {
    for (const name of t.names) if (!byWriting.has(name)) byWriting.set(name, t);
  }
  // Longest first, so a name that starts with another one is read whole.
  const writings = [...byWriting.keys()]
    .sort((a, b) => b.length - a.length)
    .map((w) => RegExp.escape(w) + (/\w$/.test(w) ? '(?!\\w)' : ''));
  const written = new RegExp(`@(${writings.join('|')})`, 'g');

  const placed = new Set<string>();
  const out = segments.map((segment) =>
    outsideCode(segment, (part) =>
      part.replace(written, (_match, name: string) => {
        const target = byWriting.get(name) as MentionTarget;
        placed.add(target.key);
        return encodeMentionToken(target.key);
      }),
    ),
  );
  const leading = targets.filter((t) => !placed.has(t.key)).map((t) => encodeMentionToken(t.key));
  if (leading.length > 0) {
    const first = out[0] ?? '';
    const gap = first === '' ? '' : LINE_STRUCTURE_RE.test(first) ? '\n' : ' ';
    out[0] = `${leading.join(' ')}${gap}${first}`;
  }
  return out;
}
