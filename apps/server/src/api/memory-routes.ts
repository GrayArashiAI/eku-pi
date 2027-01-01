import {
  createMemoryEntrySchema,
  type MemoryBookDto,
  type MemoryEntryDetailDto,
  type MemoryEntryDto,
  type MemoryLogAction,
  type MemoryLogDetail,
  type MemoryLogDto,
  type MemoryOrigin,
  type MemoryPersonDto,
  type MemorySpanDto,
  type MemoryStatus,
  memoryCategorySchema,
  memoryEndReasonSchema,
  type PersonaMemoryConfig,
  parsePersonaMemoryConfig,
  updateMemoryEntrySchema,
} from '@eku-pi/shared';
import { asc, eq, inArray } from 'drizzle-orm';
import type { Env, Hono } from 'hono';
import { z } from 'zod';
import { chatNameOf } from '../db/chat-name.js';
import type { DatabaseHandle } from '../db/database.js';
import {
  accounts,
  groupMemberProfiles,
  groups,
  memories,
  messages,
  personas,
  userMappings,
  users,
} from '../db/schema.js';
import { clarity, curveOf, forgetAt } from '../memory/forgetting.js';
import { MemoryEntryError } from '../memory/owner-entries.js';
import { loadPeople, renameHints } from '../memory/render.js';
import {
  type MemoryLogRow,
  MemoryRepository,
  PAGE_CURSOR_RE,
  parsePageCursor,
} from '../memory/repository.js';
import type { BookState, ManualRunRefusal, MemoryService } from '../memory/service.js';
import {
  aboutUserIdsOf,
  categoryOf,
  type MemoryBookKey,
  type MemoryEntryRow,
  sourceMessageIdsOf,
} from '../memory/types.js';
import { messageLine } from '../messages/message-line.js';
import {
  formatUserShortId,
  type MessageViewBuilder,
  memberDisplayName,
} from '../messages/message-view.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock } from '../util/clock.js';
import { HttpError } from '../util/http-error.js';
import { positiveIntParam, readJson, readQuery } from './http.js';

export interface MemoryRouteDeps {
  handle: DatabaseHandle;
  settings: AppSettingsService;
  messageViews: MessageViewBuilder;
  memory: MemoryService;
  clock: Clock;
}

const ENTRIES_DEFAULT_LIMIT = 100;
const LOGS_DEFAULT_LIMIT = 50;
const PAGE_MAX_LIMIT = 200;

const memoryStatusSchema = z.enum([
  'active',
  'forgotten',
  'merged',
  'deleted',
]) satisfies z.ZodType<MemoryStatus>;

const memoryOriginSchema = z.enum([
  'extracted',
  'remember_tool',
  'owner',
]) satisfies z.ZodType<MemoryOrigin>;

const memoryLogActionSchema = z.enum([
  'position',
  'gate',
  'extract',
  'extract_failed',
  'batch_skipped',
  'age_skipped',
  'compact',
  'trim',
  'forget',
  'recall_tool',
  'remember',
  'owner_create',
  'owner_edit',
  'owner_pin',
  'owner_unpin',
  'owner_delete',
]) satisfies z.ZodType<MemoryLogAction>;

/** "{createdAt}:{id}" of the last item of the previous page. */
const pageCursorParam = z.string().regex(PAGE_CURSOR_RE, '翻页位置无效').transform(parsePageCursor);

const pageLimit = positiveIntParam.pipe(z.number().max(PAGE_MAX_LIMIT));

const entryQuerySchema = z
  .strictObject({
    groupId: z.string().min(1),
    personaId: z.string().min(1),
    status: memoryStatusSchema.optional(),
    category: memoryCategorySchema.optional(),
    aboutUserId: z.string().min(1).optional(),
    aboutGroup: z.enum(['true', 'false']).optional(),
    /** Substring of the content. */
    q: z.string().min(1).max(100).optional(),
    before: pageCursorParam.optional(),
    limit: pageLimit.optional(),
  })
  .refine((q) => q.aboutUserId === undefined || q.aboutGroup === undefined, {
    message: 'aboutUserId 和 aboutGroup 只能选一个',
  });

const logQuerySchema = z.strictObject({
  groupId: z.string().min(1),
  personaId: z.string().min(1),
  action: memoryLogActionSchema.optional(),
  memoryId: z.string().min(1).optional(),
  before: pageCursorParam.optional(),
  limit: pageLimit.optional(),
});

const peopleQuerySchema = z.strictObject({ groupId: z.string().min(1) });

const RUN_REFUSALS: Readonly<Record<ManualRunRefusal, string>> = {
  disabled: '记忆已关闭',
  unconfigured: '没有可用的记忆整理模型',
  nothing: '这个记忆本没有可整理的消息',
};

const ENTRY_ERROR_STATUS = { not_found: 404, conflict: 409, invalid: 400 } as const;

/** Runs an owner operation, turning its refusal into the matching HTTP error. */
function owner<T>(op: () => T): T {
  try {
    return op();
  } catch (err) {
    if (err instanceof MemoryEntryError)
      throw new HttpError(ENTRY_ERROR_STATUS[err.kind], err.message);
    throw err;
  }
}

/** The entries whose text a log row shows: the one entry of a single-entry log, a recall's picks. */
function shownEntryIdsOf(detail: MemoryLogDetail): string[] {
  switch (detail.action) {
    case 'forget':
    case 'remember':
    case 'owner_create':
    case 'owner_edit':
    case 'owner_pin':
    case 'owner_unpin':
    case 'owner_delete':
      return [detail.memoryId];
    case 'recall_tool':
      return [...new Set(detail.picked)];
    default:
      return [];
  }
}

function logDto(
  row: MemoryLogRow,
  contents: ReadonlyMap<string, string>,
  accountNames: ReadonlyMap<string, string>,
): MemoryLogDto {
  const { detail } = row;
  return {
    id: row.id,
    status: row.status,
    createdAt: row.createdAt,
    turnId: row.turnId,
    modelUsed: row.modelUsed,
    durationMs: row.durationMs,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    error: row.error,
    detail,
    entries: shownEntryIdsOf(detail).map((id) => {
      const content = contents.get(id);
      // Entry rows go only with their persona, whose logs are then not listed, and
      // memory_log_entries keeps every id a log names.
      if (content === undefined) throw new Error(`Log ${row.id} names entry ${id}, which is gone`);
      return { id, content };
    }),
    accountName: detail.action === 'position' ? (accountNames.get(detail.accountId) ?? null) : null,
  };
}

/** The 记忆 page: books, entries and the owner's edits, logs, the about picker, 立即整理. */
export function registerMemoryRoutes<E extends Env>(app: Hono<E>, deps: MemoryRouteDeps): void {
  const { handle, settings, messageViews, memory, clock } = deps;
  const db = handle.db;
  const repo = new MemoryRepository(handle);

  const personaOf = (personaId: string) => {
    const row = db
      .select({ name: personas.name, memoryConfigJson: personas.memoryConfigJson })
      .from(personas)
      .where(eq(personas.id, personaId))
      .get();
    if (!row) throw new Error(`Persona ${personaId} not found`);
    return { name: row.name, cfg: parsePersonaMemoryConfig(row.memoryConfigJson) };
  };

  const accountNames = () =>
    new Map(
      db
        .select({ id: accounts.id, name: accounts.name })
        .from(accounts)
        .all()
        .map((a) => [a.id, a.name]),
    );

  const bookDto = (key: MemoryBookKey, names: Map<string, string>): MemoryBookDto => {
    const state: BookState = memory.bookState(key);
    const chat = chatNameOf(deps.handle, key.groupId);
    const spans: MemorySpanDto[] = state.spans.map(({ span, pendingRows, entity }) => {
      const accountName = names.get(span.accountId);
      if (accountName === undefined) throw new Error(`Account ${span.accountId} not found`);
      return {
        id: span.id,
        accountId: span.accountId,
        accountName,
        open: span.endSeq === null,
        hasEntity: entity !== undefined,
        startAfterSeq: span.startAfterSeq,
        extractedToSeq: span.extractedToSeq,
        releaseToSeq: span.releaseToSeq,
        pendingRows,
        lastRunAt: span.lastRunAt,
        nextAttemptAt: span.nextAttemptAt,
        lastError: span.lastError,
      };
    });
    const accountId = state.entities[0]?.accountId ?? spans.at(-1)?.accountId;
    return {
      groupId: key.groupId,
      groupName: chat.name,
      personaId: key.personaId,
      personaName: personaOf(key.personaId).name,
      chatType: chat.chatType,
      memoryEnabled: state.memoryEnabled,
      hasEntity: state.entities.length > 0 || spans.some((s) => s.hasEntity),
      account: accountId === undefined ? null : { id: accountId, name: names.get(accountId) ?? '' },
      extractConfigured: state.extractConfigured,
      recallConfigured: state.recallConfigured,
      spans,
      activeCount: state.activeCount,
      keptCount: state.keptCount,
      cap: state.cap,
      running: state.running,
    };
  };

  const requireBook = (key: MemoryBookKey): void => {
    if (!repo.hasBook(key)) throw new HttpError(404, '记忆本不存在');
  };

  /** Entries of one book; people are named as the newest mapping names them. */
  const entryDtos = (
    key: MemoryBookKey,
    rows: readonly MemoryEntryRow[],
    cfg: PersonaMemoryConfig,
  ): MemoryEntryDto[] => {
    const people = loadPeople(handle, { groupId: key.groupId, accountId: null }, [], rows);
    const now = clock.now();
    return rows.map((row) => {
      if (row.groupId !== key.groupId || row.personaId !== key.personaId) {
        throw new Error(`Entry ${row.id} is not in the book`);
      }
      const renamed = renameHints(row, people);
      const curve = curveOf(row, cfg);
      return {
        id: row.id,
        category: categoryOf(row),
        content: row.content,
        about: {
          group: row.aboutGroup,
          users: aboutUserIdsOf(row).map((userId) => {
            const person = people.get(userId);
            if (!person) throw new Error(`User ${userId} was not loaded`);
            return {
              userId,
              uid: person.uid,
              name: person.name,
              nameAtWrite: renamed.find((h) => h.uid === person.uid)?.old ?? null,
            };
          }),
        },
        origin: memoryOriginSchema.parse(row.origin),
        isKept: row.isKept,
        status: memoryStatusSchema.parse(row.status),
        endReason: row.endReason === null ? null : memoryEndReasonSchema.parse(row.endReason),
        clarity: row.isKept ? null : clarity(curve, now),
        forgetAt: row.isKept ? null : forgetAt(curve, cfg.forgetClarityThreshold),
        halfLifeDays: curve.halfLifeDays,
        lastReviewedAt: row.lastReviewedAt,
        sourceLastMsgAt: row.sourceLastMsgAt,
        reviewCount: row.reviewCount,
        sourceCount: sourceMessageIdsOf(row).length,
        endedAt: row.endedAt,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
    });
  };

  const entryDto = (row: MemoryEntryRow): MemoryEntryDto => {
    const key = { groupId: row.groupId, personaId: row.personaId };
    const [dto] = entryDtos(key, [row], personaOf(row.personaId).cfg);
    if (!dto) throw new Error(`Entry ${row.id} was not converted`);
    return dto;
  };

  /** The entry's source messages as the main session renders them, oldest first. */
  const sourcesOf = (row: MemoryEntryRow, selfDisplayName: string) => {
    const ids = sourceMessageIdsOf(row);
    if (ids.length === 0) return [];
    const rows = db.select().from(messages).where(inArray(messages.id, ids)).all();
    // Messages are never deleted, and a group merge moves them with the book's entries.
    const missing = ids.find((id) => !rows.some((r) => r.id === id && r.groupId === row.groupId));
    if (missing !== undefined) {
      throw new Error(`Entry ${row.id} names source ${missing}, which is not in its group`);
    }
    const { timeZone, media } = settings.get();
    const out: MemoryEntryDetailDto['sources'] = [];
    for (const r of rows) {
      if (r.accountId === null) out.push({ messageId: r.id, seq: r.seq, xml: null });
    }
    const accountIds = new Set(rows.flatMap((r) => (r.accountId === null ? [] : [r.accountId])));
    for (const accountId of accountIds) {
      const viewRows = rows.filter((r) => r.accountId === accountId).sort((a, b) => a.seq - b.seq);
      const rendered = messageViews.build(
        { view: { groupId: row.groupId, accountId }, selfDisplayName },
        viewRows,
      );
      rendered.forEach((message, i) => {
        const source = viewRows[i];
        if (source?.seq !== message.seq) throw new Error(`No rendered message for m${message.seq}`);
        out.push({
          messageId: source.id,
          seq: source.seq,
          xml: messageLine(message, selfDisplayName, { timeZone, maxOcrChars: media.maxOcrChars }),
        });
      });
    }
    return out.sort((a, b) => a.seq - b.seq);
  };

  app.get('/api/memory/books', (c) => {
    const names = accountNames();
    const books = repo
      .listBooks()
      .map((key) => bookDto(key, names))
      .sort(
        (a, b) =>
          a.groupName.localeCompare(b.groupName, 'zh') ||
          a.personaName.localeCompare(b.personaName, 'zh'),
      );
    return c.json({ books });
  });

  app.post('/api/memory/books/:groupId/:personaId/run', (c) => {
    const key = { groupId: c.req.param('groupId'), personaId: c.req.param('personaId') };
    requireBook(key);
    const refusal = memory.runNow(key);
    if (refusal !== null) throw new HttpError(409, RUN_REFUSALS[refusal]);
    return c.json({ queued: true }, 202);
  });

  app.get('/api/memory/entries', (c) => {
    const q = entryQuerySchema.parse(readQuery(c));
    const key = { groupId: q.groupId, personaId: q.personaId };
    requireBook(key);
    const page = repo.listEntries({
      key,
      ...(q.status !== undefined ? { status: q.status } : {}),
      ...(q.category !== undefined ? { category: q.category } : {}),
      ...(q.aboutUserId !== undefined ? { aboutUserId: q.aboutUserId } : {}),
      ...(q.aboutGroup !== undefined ? { aboutGroup: q.aboutGroup === 'true' } : {}),
      ...(q.q !== undefined ? { q: q.q } : {}),
      ...(q.before !== undefined ? { before: q.before } : {}),
      limit: q.limit ?? ENTRIES_DEFAULT_LIMIT,
    });
    return c.json({
      items: entryDtos(key, page.items, personaOf(key.personaId).cfg),
      nextBefore: page.nextBefore,
    });
  });

  app.get('/api/memory/entries/:id', (c) => {
    const row = repo.get(c.req.param('id'));
    if (!row) return c.json({ error: '记忆条目不存在' }, 404);
    const key = { groupId: row.groupId, personaId: row.personaId };
    const persona = personaOf(row.personaId);
    const [dto, ...mergedFrom] = entryDtos(key, [row, ...repo.listMergedInto(row.id)], persona.cfg);
    if (!dto) throw new Error(`Entry ${row.id} was not converted`);
    const detail: MemoryEntryDetailDto = {
      ...dto,
      sources: sourcesOf(row, persona.name),
      mergedFrom,
    };
    return c.json(detail);
  });

  app.post('/api/memory/entries', async (c) => {
    const body = createMemoryEntrySchema.parse(await readJson(c));
    const key = { groupId: body.groupId, personaId: body.personaId };
    const row = owner(() =>
      memory.owner.create(
        { key, category: body.category, content: body.content, about: body.about },
        clock.now(),
      ),
    );
    return c.json(entryDto(row), 201);
  });

  app.patch('/api/memory/entries/:id', async (c) => {
    const body = updateMemoryEntrySchema.parse(await readJson(c));
    const row = owner(() =>
      memory.owner.edit(
        c.req.param('id'),
        {
          ...(body.content !== undefined ? { content: body.content } : {}),
          ...(body.category !== undefined ? { category: body.category } : {}),
          ...(body.about !== undefined ? { about: body.about } : {}),
        },
        clock.now(),
      ),
    );
    return c.json(entryDto(row));
  });

  app.post('/api/memory/entries/:id/pin', (c) =>
    c.json(entryDto(owner(() => memory.owner.pin(c.req.param('id'), clock.now())))),
  );

  app.post('/api/memory/entries/:id/unpin', (c) =>
    c.json(entryDto(owner(() => memory.owner.unpin(c.req.param('id'), clock.now())))),
  );

  app.delete('/api/memory/entries/:id', (c) => {
    owner(() => memory.owner.delete(c.req.param('id'), clock.now()));
    return c.body(null, 204);
  });

  app.get('/api/memory/logs', (c) => {
    const q = logQuerySchema.parse(readQuery(c));
    const key = { groupId: q.groupId, personaId: q.personaId };
    requireBook(key);
    const page = repo.listLogs({
      key,
      ...(q.action !== undefined ? { action: q.action } : {}),
      ...(q.memoryId !== undefined ? { memoryId: q.memoryId } : {}),
      ...(q.before !== undefined ? { before: q.before } : {}),
      limit: q.limit ?? LOGS_DEFAULT_LIMIT,
    });
    const ids = [...new Set(page.items.flatMap((row) => shownEntryIdsOf(row.detail)))];
    const contents = new Map(
      ids.length > 0
        ? db
            .select({ id: memories.id, content: memories.content })
            .from(memories)
            .where(inArray(memories.id, ids))
            .all()
            .map((m) => [m.id, m.content])
        : [],
    );
    const names = accountNames();
    return c.json({
      items: page.items.map((row) => logDto(row, contents, names)),
      nextBefore: page.nextBefore,
    });
  });

  app.get('/api/memory/people', (c) => {
    const { groupId } = peopleQuerySchema.parse(readQuery(c));
    if (!db.select({ id: groups.id }).from(groups).where(eq(groups.id, groupId)).get()) {
      return c.json({ error: `群组 ${groupId} 不存在` }, 404);
    }
    const profiles = db
      .select()
      .from(groupMemberProfiles)
      .where(eq(groupMemberProfiles.groupId, groupId))
      .orderBy(asc(groupMemberProfiles.shortId))
      .all();
    const ids = profiles.map((p) => p.userId);
    const userRows =
      ids.length > 0 ? db.select().from(users).where(inArray(users.id, ids)).all() : [];
    const mappingRows =
      ids.length > 0
        ? db.select().from(userMappings).where(inArray(userMappings.userId, ids)).all()
        : [];
    const people: MemoryPersonDto[] = profiles.map((profile) => ({
      userId: profile.userId,
      uid: formatUserShortId(profile.shortId),
      name: memberDisplayName({
        user: userRows.find((u) => u.id === profile.userId),
        profile,
        mappings: mappingRows.filter((m) => m.userId === profile.userId),
        accountId: null,
      }),
    }));
    return c.json({ people });
  });
}
