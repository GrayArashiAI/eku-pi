import {
  escapeXmlAttr,
  escapeXmlText,
  formatAbsoluteTimestamp,
  MEMORY_CATEGORIES,
  MEMORY_CATEGORY_TOKENS,
  sanitizeDisplayName,
  sanitizeUntrustedText,
} from '@eku-pi/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import { groupMemberProfiles, userMappings, users } from '../db/schema.js';
import {
  formatUserShortId,
  memberDisplayName,
  parseUserShortId,
} from '../messages/message-view.js';
import { oneLine } from '../util/text.js';
import { aboutNamesOf, aboutUserIdsOf, categoryOf, type MemoryEntryRow } from './types.js';

// Memory text is member and model writing. It is sanitized when stored and escaped again here
// wherever it enters a prompt, so a stored marker or tag is never read as one.

/** Stored form: forbidden markers and control characters removed, whitespace collapsed, trimmed. */
export function sanitizeMemoryText(raw: string): string {
  return oneLine(sanitizeUntrustedText(raw));
}

/** Stored content of a remember entry: who asked her to keep it, then what. */
export function rememberedContent(name: string, text: string): string {
  return sanitizeMemoryText(`${name}让我记下：${text}`);
}

/** Element text of an XML block. */
export function memoryXmlText(stored: string): string {
  return escapeXmlText(sanitizeMemoryText(stored));
}

// Corner brackets inside a 「…」 quote would end it early, so they become the nested form.
function nestQuotes(text: string): string {
  return text.replaceAll('「', '『').replaceAll('」', '』');
}

/** Memory text to be written inside 「…」; not XML-escaped. */
export function memoryQuotedText(stored: string): string {
  return nestQuotes(sanitizeMemoryText(stored));
}

/** A display name to be written inside 「…」; not XML-escaped. */
export function quotedName(name: string): string {
  return nestQuotes(sanitizeDisplayName(name));
}

/** YYYY-MM-DD of a memory's newest source message, in the settings' time zone. */
export function memoryDate(
  entry: Pick<MemoryEntryRow, 'sourceLastMsgAt'>,
  timeZone: string,
): string {
  return formatAbsoluteTimestamp(new Date(entry.sourceLastMsgAt), timeZone).slice(0, 10);
}

/** A member as memory prompts name them. */
export interface PersonLabel {
  userId: string;
  uid: string;
  /** The current display name, unsanitized. */
  name: string;
  isOperator: boolean;
  /** Names the notebook stored for this person that differ from the current one. */
  oldNames: string[];
}

function sameName(a: string, b: string): boolean {
  return sanitizeDisplayName(a) === sanitizeDisplayName(b);
}

/**
 * Loads `userIds` and every about person of `notebook`, one query per table, named as
 * `scope.accountId` sees them (null: a book-wide prompt, newest mapping). Old names come from
 * the notebook. Throws when a person has no profile in the group: every about person and every
 * sender is a member, so a missing profile is corrupt data.
 */
export function loadPeople(
  handle: DatabaseHandle,
  scope: { groupId: string; accountId: string | null },
  userIds: readonly string[],
  notebook: readonly MemoryEntryRow[],
): Map<string, PersonLabel> {
  const ids = [...new Set([...userIds, ...notebook.flatMap((e) => aboutUserIdsOf(e))])];
  const out = new Map<string, PersonLabel>();
  if (ids.length === 0) return out;
  const db = handle.db;
  const userRows = new Map(
    db
      .select()
      .from(users)
      .where(inArray(users.id, ids))
      .all()
      .map((u) => [u.id, u]),
  );
  const profiles = new Map(
    db
      .select()
      .from(groupMemberProfiles)
      .where(
        and(
          eq(groupMemberProfiles.groupId, scope.groupId),
          inArray(groupMemberProfiles.userId, ids),
        ),
      )
      .all()
      .map((p) => [p.userId, p]),
  );
  const mappings = new Map<string, Array<typeof userMappings.$inferSelect>>();
  for (const m of db.select().from(userMappings).where(inArray(userMappings.userId, ids)).all()) {
    const list = mappings.get(m.userId);
    if (list) list.push(m);
    else mappings.set(m.userId, [m]);
  }
  for (const id of ids) {
    const user = userRows.get(id);
    const profile = profiles.get(id);
    if (!user || !profile) {
      throw new Error(`User ${id} has no member profile in group ${scope.groupId}`);
    }
    out.set(id, {
      userId: id,
      uid: formatUserShortId(profile.shortId),
      name: memberDisplayName({
        user,
        profile,
        mappings: mappings.get(id) ?? [],
        accountId: scope.accountId,
      }),
      isOperator: user.isOperator,
      oldNames: [],
    });
  }
  for (const entry of notebook) {
    for (const [id, written] of Object.entries(aboutNamesOf(entry))) {
      const person = out.get(id);
      // A name kept for someone no longer in the about list says nothing about the people shown.
      if (!person) continue;
      if (sameName(written, person.name)) continue;
      if (person.oldNames.some((n) => sameName(n, written))) continue;
      person.oldNames.push(written);
    }
  }
  return out;
}

function shortIdOf(person: PersonLabel): number {
  const n = parseUserShortId(person.uid);
  if (n === null) throw new Error(`Invalid uid ${person.uid}`);
  return n;
}

/**
 * <people> with one <person uid=… [operator="yes"] [old_names=…]>name</person> per line, by uid.
 * The attributes are program-written; the name is member text and only ever element text.
 */
export function renderPeople(people: Iterable<PersonLabel>): string {
  const lines = [...people]
    .sort((a, b) => shortIdOf(a) - shortIdOf(b))
    .map((p) => {
      const attrs = [`uid="${escapeXmlAttr(p.uid)}"`];
      if (p.isOperator) attrs.push('operator="yes"');
      if (p.oldNames.length > 0) {
        const old = p.oldNames.map((n) => sanitizeDisplayName(n)).join('、');
        attrs.push(`old_names="${escapeXmlAttr(old)}"`);
      }
      return `<person ${attrs.join(' ')}>${escapeXmlText(sanitizeDisplayName(p.name))}</person>`;
    });
  return lines.length === 0 ? '<people />' : `<people>\n${lines.join('\n')}\n</people>`;
}

/** An entry as a notebook lists it; n is null for a kept entry shown as [固定]. */
export interface NumberedEntry {
  n: number | null;
  entry: MemoryEntryRow;
}

function aboutKey(entry: MemoryEntryRow): string {
  return entry.aboutGroup ? '' : [...aboutUserIdsOf(entry)].sort().join(',');
}

/**
 * Orders the notebook by category, then whom it is about (group-wide first), then source date,
 * and numbers it from 1. Kept entries carry no number when numberKept is false, so a model can
 * read them but cannot name them in an answer.
 */
export function numberNotebook(
  entries: readonly MemoryEntryRow[],
  numberKept: boolean,
): NumberedEntry[] {
  const keyed = entries.map((entry) => ({
    entry,
    category: MEMORY_CATEGORIES.indexOf(categoryOf(entry)),
    about: aboutKey(entry),
  }));
  keyed.sort(
    (a, b) =>
      a.category - b.category ||
      (a.about < b.about ? -1 : a.about > b.about ? 1 : 0) ||
      a.entry.sourceLastMsgAt - b.entry.sourceLastMsgAt ||
      a.entry.createdAt - b.entry.createdAt ||
      (a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0),
  );
  let next = 1;
  return keyed.map(({ entry }) => ({
    n: entry.isKept && !numberKept ? null : next++,
    entry,
  }));
}

export function personOf(people: ReadonlyMap<string, PersonLabel>, userId: string): PersonLabel {
  const person = people.get(userId);
  if (!person) throw new Error(`User ${userId} was not loaded for the notebook`);
  return person;
}

/**
 * <notebook> with one `[n] 类别｜关于｜YYYY-MM-DD｜内容` line per entry (`[固定]` for an unnumbered
 * kept entry); 关于 is uids or 群, the date is the newest source message's.
 */
export function renderNotebook(
  entries: readonly NumberedEntry[],
  people: Map<string, PersonLabel>,
  timeZone: string,
): string {
  const lines = entries.map(({ n, entry }) => {
    const about = entry.aboutGroup
      ? '群'
      : aboutUserIdsOf(entry)
          .map((id) => personOf(people, id))
          .sort((a, b) => shortIdOf(a) - shortIdOf(b))
          .map((p) => p.uid)
          .join(',');
    const date = memoryDate(entry, timeZone);
    const label = n === null ? '[固定]' : `[${n}]`;
    const category = MEMORY_CATEGORY_TOKENS[categoryOf(entry)];
    return `${label} ${category}｜${about}｜${date}｜${memoryXmlText(entry.content)}`;
  });
  return lines.length === 0 ? '<notebook />' : `<notebook>\n${lines.join('\n')}\n</notebook>`;
}

/** Names the entry stored for its about people that differ from their current names. */
export function renameHints(
  entry: MemoryEntryRow,
  people: Map<string, PersonLabel>,
): Array<{ old: string; current: string; uid: string }> {
  const written = aboutNamesOf(entry);
  const hints: Array<{ old: string; current: string; uid: string }> = [];
  for (const id of aboutUserIdsOf(entry)) {
    const person = personOf(people, id);
    const old = written[id];
    if (old !== undefined && !sameName(old, person.name)) {
      hints.push({ old, current: person.name, uid: person.uid });
    }
  }
  return hints;
}
