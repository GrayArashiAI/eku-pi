import { type MemoryCategory, memoryCategorySchema } from '@eku-pi/shared';
import { z } from 'zod';
import type { EntityRow } from '../db/entities.js';
import type { memories } from '../db/schema.js';

/** A memory book: the entries one persona keeps about one group. */
export interface MemoryBookKey {
  groupId: string;
  personaId: string;
}

/** A book's key as one string, for maps and sets of books. */
export function bookId(key: MemoryBookKey): string {
  return JSON.stringify([key.groupId, key.personaId]);
}

export type MemoryEntryRow = typeof memories.$inferSelect;

/** Whom an entry is about. */
export type About = { group: true } | { group: false; userIds: string[] };

/** What an add, rewrite or merge line writes. */
interface WrittenEntry {
  category: MemoryCategory;
  about: About;
  /** messages.id of the cited batch rows. */
  sourceIds: string[];
  /** The newest created_at among the cited rows: when the entry came up. */
  sourceAt: number;
  /** Sanitized, 主人 already replaced by the operator's name. */
  content: string;
  ownerWordReplaced: boolean;
  line: string;
}

/** A parsed, validated line of an extraction answer, before it touches the DB. */
export type ExtractOp =
  | ({ op: 'add' } & WrittenEntry)
  | ({ op: 'rewrite'; entryId: string } & WrittenEntry)
  | ({ op: 'merge'; entryIds: string[] } & WrittenEntry)
  | { op: 'delete'; entryId: string; line: string };

/** What a model saw of an entry; applying refuses an op on an entry whose row no longer matches. */
export interface EntrySnapshot {
  content: string;
  category: string;
  aboutGroup: boolean;
  aboutUserIdsJson: string;
  isKept: boolean;
  status: string;
}

export function entrySnapshot(entry: MemoryEntryRow): EntrySnapshot {
  return {
    content: entry.content,
    category: entry.category,
    aboutGroup: entry.aboutGroup,
    aboutUserIdsJson: entry.aboutUserIdsJson,
    isKept: entry.isKept,
    status: entry.status,
  };
}

/** The row still reads as the model was shown it; its curve may have moved meanwhile. */
export function matchesSnapshot(entry: MemoryEntryRow, snapshot: EntrySnapshot): boolean {
  const now = entrySnapshot(entry);
  return (
    now.content === snapshot.content &&
    now.category === snapshot.category &&
    now.aboutGroup === snapshot.aboutGroup &&
    now.aboutUserIdsJson === snapshot.aboutUserIdsJson &&
    now.isKept === snapshot.isKept &&
    now.status === snapshot.status
  );
}

/** The whole answer is unusable, so the next fallback step is tried. */
export class AnswerFormatError extends Error {
  override name = 'AnswerFormatError';
}

/** A span's cursor was not where the writer read it; only a second writer can cause this. */
export class SpanCursorMovedError extends Error {
  override name = 'SpanCursorMovedError';
}

const idListSchema = z.array(z.string().min(1));
const nameMapSchema = z.record(z.string(), z.string());

export function categoryOf(entry: Pick<MemoryEntryRow, 'category'>): MemoryCategory {
  return memoryCategorySchema.parse(entry.category);
}

/** users.id of the people the entry is about; empty for a group-wide entry. */
export function aboutUserIdsOf(entry: Pick<MemoryEntryRow, 'aboutUserIdsJson'>): string[] {
  return idListSchema.parse(JSON.parse(entry.aboutUserIdsJson));
}

/** Display names of the about people when the entry was written, by users.id. */
export function aboutNamesOf(
  entry: Pick<MemoryEntryRow, 'aboutNamesJson'>,
): Record<string, string> {
  return nameMapSchema.parse(JSON.parse(entry.aboutNamesJson));
}

export function sourceMessageIdsOf(entry: Pick<MemoryEntryRow, 'sourceMessageIdsJson'>): string[] {
  return idListSchema.parse(JSON.parse(entry.sourceMessageIdsJson));
}

export function bookOf(entity: EntityRow): MemoryBookKey {
  return { groupId: entity.groupId, personaId: entity.personaId };
}
