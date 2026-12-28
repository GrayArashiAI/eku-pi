import type { MemoryCategory } from '@eku-pi/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import { groupMemberProfiles } from '../db/schema.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import { aboutColumns } from './apply.js';
import { NEW_ENTRY_FACTOR } from './forgetting.js';
import { loadPeople, personOf, sanitizeMemoryText } from './render.js';
import type { MemoryRepository, Tx } from './repository.js';
import { aboutNamesOf, categoryOf, type MemoryBookKey, type MemoryEntryRow } from './types.js';

/** Whom an owner entry is about: the whole chat, or members (users.id). */
export type OwnerAbout = { group: true } | { userIds: string[] };

export interface OwnerEntryInput {
  key: MemoryBookKey;
  category: MemoryCategory;
  /** Already in stored form; anything sanitizing would change is refused. */
  content: string;
  about: OwnerAbout;
}

/** What an owner edit changes; the forgetting curve is never part of it. */
export interface EntryPatch {
  content?: string;
  category?: MemoryCategory;
  about?: OwnerAbout;
}

/** An owner operation refused: no such entry, the entry's state forbids it, or bad input. */
export class MemoryEntryError extends Error {
  override name = 'MemoryEntryError';

  constructor(
    readonly kind: 'not_found' | 'conflict' | 'invalid',
    message: string,
  ) {
    super(message);
  }
}

/** What the owner does to entries on the memory page. Every change is logged. */
export class OwnerEntries {
  constructor(
    private readonly opts: {
      handle: DatabaseHandle;
      settings: AppSettingsService;
      repo: MemoryRepository;
    },
  ) {}

  /**
   * An owner entry: kept, so it never fades and no model changes it, with no sources and its
   * curve starting now (it matters only once the entry is unpinned).
   */
  create(input: OwnerEntryInput, now: number): MemoryEntryRow {
    const { key } = input;
    if (!this.opts.repo.hasBook(key)) throw new MemoryEntryError('invalid', '这个记忆本不存在');
    const content = this.checkedContent(input.content);
    return this.opts.handle.db.transaction(
      (tx) => {
        const entry = this.opts.repo.insertEntry(tx, {
          groupId: key.groupId,
          personaId: key.personaId,
          category: input.category,
          content,
          ...this.aboutOf(key.groupId, input.about, {}),
          sourceMessageIdsJson: '[]',
          sourceLastMsgAt: now,
          lastReviewedAt: now,
          halfLifeFactor: NEW_ENTRY_FACTOR,
          origin: 'owner',
          isKept: true,
          createdAt: now,
          updatedAt: now,
        });
        this.log(tx, entry, 'owner_create', null, content, now);
        return entry;
      },
      { behavior: 'immediate' },
    );
  }

  /**
   * Changes what an active entry says: its text, category or people. Its reviews stay, and it
   * fades as an entry of its new category; the names stored for people who were already in its
   * about list stay too, which the text may still use.
   */
  edit(id: string, patch: EntryPatch, now: number): MemoryEntryRow {
    if (patch.content === undefined && patch.category === undefined && patch.about === undefined) {
      throw new MemoryEntryError('invalid', '没有要修改的内容');
    }
    const content = patch.content === undefined ? undefined : this.checkedContent(patch.content);
    return this.opts.handle.db.transaction(
      (tx) => {
        const row = this.activeEntry(id);
        const about =
          patch.about === undefined
            ? {
                aboutGroup: row.aboutGroup,
                aboutUserIdsJson: row.aboutUserIdsJson,
                aboutNamesJson: row.aboutNamesJson,
              }
            : this.aboutOf(row.groupId, patch.about, aboutNamesOf(row));
        const updated = this.opts.repo.rewriteEntry(
          tx,
          id,
          {
            category: patch.category ?? categoryOf(row),
            content: content ?? row.content,
            ...about,
            sourceMessageIdsJson: row.sourceMessageIdsJson,
            sourceLastMsgAt: row.sourceLastMsgAt,
            lastReviewedAt: row.lastReviewedAt,
            halfLifeFactor: row.halfLifeFactor,
            reviewCount: row.reviewCount,
          },
          now,
        );
        this.log(tx, updated, 'owner_edit', row.content, updated.content, now);
        return updated;
      },
      { behavior: 'immediate' },
    );
  }

  /** Keeps an active entry: it no longer fades, counts toward the cap or changes by a model. */
  pin(id: string, now: number): MemoryEntryRow {
    return this.setKept(id, true, now);
  }

  /** Lets a kept entry fade again, its curve starting now. */
  unpin(id: string, now: number): MemoryEntryRow {
    return this.setKept(id, false, now);
  }

  delete(id: string, now: number): void {
    this.opts.handle.db.transaction(
      (tx) => {
        const row = this.activeEntry(id);
        this.opts.repo.markEnded(tx, [id], 'deleted', 'owner_delete', now);
        this.log(tx, row, 'owner_delete', row.content, null, now);
      },
      { behavior: 'immediate' },
    );
  }

  private setKept(id: string, isKept: boolean, now: number): MemoryEntryRow {
    return this.opts.handle.db.transaction(
      (tx) => {
        const row = this.activeEntry(id);
        if (row.isKept === isKept) {
          throw new MemoryEntryError('conflict', isKept ? '这条已经置顶了' : '这条没有置顶');
        }
        const updated = this.opts.repo.setKept(tx, id, isKept, now);
        this.log(tx, updated, isKept ? 'owner_pin' : 'owner_unpin', null, null, now);
        return updated;
      },
      { behavior: 'immediate' },
    );
  }

  private activeEntry(id: string): MemoryEntryRow {
    const row = this.opts.repo.get(id);
    if (!row) throw new MemoryEntryError('not_found', '记忆条目不存在');
    if (row.status !== 'active') {
      throw new MemoryEntryError('conflict', '这条记忆已经不在当前记忆里，不能再修改');
    }
    return row;
  }

  /** Owner text is stored as typed, so text the sanitizer would change is refused. */
  private checkedContent(raw: string): string {
    if (raw.length === 0) throw new MemoryEntryError('invalid', '内容不能为空');
    if (sanitizeMemoryText(raw) !== raw) {
      throw new MemoryEntryError(
        'invalid',
        '内容只能是一行文字：不能换行，首尾和中间不能有多余的空白，也不能有控制字符',
      );
    }
    const max = this.opts.settings.get().memory.entryMaxChars;
    if (raw.length > max) throw new MemoryEntryError('invalid', `内容太长，最多 ${max} 字`);
    return raw;
  }

  /**
   * The about columns of an owner entry. Every person must be a member of the group; one named
   * in `kept` keeps that stored name, anyone else is stored under the current name.
   */
  private aboutOf(groupId: string, about: OwnerAbout, kept: Readonly<Record<string, string>>) {
    if ('group' in about) return aboutColumns({ group: true }, new Map());
    const members = new Set(
      this.opts.handle.db
        .select({ userId: groupMemberProfiles.userId })
        .from(groupMemberProfiles)
        .where(
          and(
            eq(groupMemberProfiles.groupId, groupId),
            inArray(groupMemberProfiles.userId, about.userIds),
          ),
        )
        .all()
        .map((r) => r.userId),
    );
    const outsider = about.userIds.find((id) => !members.has(id));
    if (outsider !== undefined) {
      throw new MemoryEntryError('invalid', `用户 ${outsider} 不是这个聊天的成员`);
    }
    const people = loadPeople(this.opts.handle, { groupId, accountId: null }, about.userIds, []);
    const columns = aboutColumns({ group: false, userIds: about.userIds }, people);
    const names: Record<string, string> = {};
    for (const id of about.userIds) {
      names[id] = kept[id] ?? personOf(people, id).name;
    }
    return { ...columns, aboutNamesJson: JSON.stringify(names) };
  }

  private log(
    tx: Tx,
    entry: MemoryEntryRow,
    action: 'owner_create' | 'owner_edit' | 'owner_pin' | 'owner_unpin' | 'owner_delete',
    before: string | null,
    after: string | null,
    now: number,
  ): void {
    this.opts.repo.insertLog(tx, {
      key: { groupId: entry.groupId, personaId: entry.personaId },
      entityId: null,
      detail: { action, memoryId: entry.id, before, after },
      now,
    });
  }
}
