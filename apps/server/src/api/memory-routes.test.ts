import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSandboxApp, createUnavailableRunner } from '@eku-pi/sandbox';
import {
  DEFAULT_PERSONA_MEMORY_CONFIG,
  type MemoryBookDto,
  type MemoryEntryDetailDto,
  type MemoryEntryDto,
  type MemoryLogDetail,
  type MemoryLogDto,
  type MemoryPersonDto,
} from '@eku-pi/shared';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import {
  accounts,
  groupMappings,
  groupMemberProfiles,
  memories,
  memoryLogs,
  memorySpans,
  messages,
  modelGroups,
  personas,
  providerModels,
  providers,
} from '../db/schema.js';
import { forgetAt, MS_PER_DAY } from '../memory/forgetting.js';
import { MemoryRepository } from '../memory/repository.js';
import type { MemoryBookKey } from '../memory/types.js';
import { createFakeLLMProvider } from '../test-harness/fake-llm.js';
import { JudgmentFixture, shanghai } from '../test-harness/judgment-fixture.js';
import { seedMemoryChat, seedMemoryEntries } from '../test-harness/memory-seed.js';
import {
  createServerHarness,
  type ServerHarness,
  type ServerHarnessOptions,
  TEST_SANDBOX_TOKEN,
} from '../test-harness/server-harness.js';
import { VirtualClock } from '../util/virtual-clock.js';

const NOW = shanghai('21:30');
const HALF_LIFE_DAYS = DEFAULT_PERSONA_MEMORY_CONFIG.halfLifeDays;
const FAKE_PROVIDER = 'prv_memory';

let tmpDir: string;
const harnesses: ServerHarness[] = [];

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-memory-api-'));
});

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** The server over the fixture's database at NOW, logged in. */
async function serve(
  fx: JudgmentFixture,
  opts: Omit<ServerHarnessOptions, 'dataDir' | 'sandboxFetch' | 'handle' | 'clock'> = {},
): Promise<ServerHarness> {
  const workspacesRoot = path.join(tmpDir, 'workspaces');
  fs.mkdirSync(workspacesRoot, { recursive: true });
  const sandbox = createSandboxApp({
    workspacesRoot,
    authToken: TEST_SANDBOX_TOKEN,
    runner: createUnavailableRunner('no isolation in tests'),
    maxReadBytes: 1_000_000,
  });
  const h = await createServerHarness({
    dataDir: tmpDir,
    sandboxFetch: async (url, init) => sandbox.request(url, init),
    handle: fx.handle,
    clock: new VirtualClock(NOW, { autoAdvanceSleep: true }),
    ...opts,
  });
  harnesses.push(h);
  await h.login();
  return h;
}

function fixture(): JudgmentFixture {
  return JudgmentFixture.create({ now: NOW, capabilities: { memoryEnabled: true } });
}

function bookOf(fx: JudgmentFixture): MemoryBookKey {
  return { groupId: fx.view.groupId, personaId: fx.personaId };
}

/** memory_extract and memory_recall on a fake provider that answers 无 to everything. */
function configureMemoryModels(
  fx: JudgmentFixture,
  fake = createFakeLLMProvider({
    providerId: FAKE_PROVIDER,
    modelId: 'm1',
    script: Array.from({ length: 20 }, () => ({ text: '无' })),
  }),
): ServerHarnessOptions['fakes'] {
  fx.handle.db
    .insert(providers)
    .values({
      id: FAKE_PROVIDER,
      name: FAKE_PROVIDER,
      kind: 'openai_compat',
      createdAt: 0,
      updatedAt: 0,
    })
    .run();
  fx.handle.db
    .insert(providerModels)
    .values({
      id: newId('pm'),
      providerId: FAKE_PROVIDER,
      modelId: 'm1',
      displayName: 'm1',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
    })
    .run();
  const step = [{ providerId: FAKE_PROVIDER, modelId: 'm1' }];
  fx.handle.db
    .update(modelGroups)
    .set({ rolesJson: JSON.stringify({ memory_extract: step, memory_recall: step }) })
    .where(eq(modelGroups.id, fx.entity().modelGroupId))
    .run();
  return [fake.registration];
}

function setMemoryEnabled(fx: JudgmentFixture, personaId: string, enabled: boolean): void {
  fx.handle.db
    .update(personas)
    .set({ capabilitiesJson: JSON.stringify({ memoryEnabled: enabled }) })
    .where(eq(personas.id, personaId))
    .run();
}

function addPersona(fx: JudgmentFixture, name: string): string {
  const id = newId('per');
  fx.handle.db
    .insert(personas)
    .values({
      id,
      name,
      capabilitiesJson: JSON.stringify({ memoryEnabled: true }),
      createdAt: 0,
      updatedAt: 0,
    })
    .run();
  return id;
}

function entriesUrl(book: MemoryBookKey, query: Record<string, string> = {}): string {
  return `/api/memory/entries?${new URLSearchParams({ ...book, ...query })}`;
}

function logsUrl(book: MemoryBookKey, query: Record<string, string> = {}): string {
  return `/api/memory/logs?${new URLSearchParams({ ...book, ...query })}`;
}

async function books(h: ServerHarness): Promise<MemoryBookDto[]> {
  const res = await h.json<{ books: MemoryBookDto[] }>('/api/memory/books');
  expect(res.status).toBe(200);
  return res.body.books;
}

async function logs(h: ServerHarness, book: MemoryBookKey, query: Record<string, string> = {}) {
  const res = await h.json<{ items: MemoryLogDto[]; nextBefore: string | null }>(
    logsUrl(book, query),
  );
  expect(res.status).toBe(200);
  return res.body;
}

describe('memory books', () => {
  it('lists a chat with no span and no entries as a book that accepts an owner entry', async () => {
    const fx = fixture();
    const xiaoming = fx.member({ nickname: '小明' });
    const h = await serve(fx);

    expect(await books(h)).toEqual([
      {
        groupId: fx.view.groupId,
        groupName: '群 g1',
        personaId: fx.personaId,
        personaName: '艾可',
        chatType: 'group',
        memoryEnabled: true,
        hasEntity: true,
        account: { id: fx.view.accountId, name: 'bot' },
        extractConfigured: false,
        recallConfigured: false,
        spans: [],
        activeCount: 0,
        keptCount: 0,
        cap: 300,
        running: false,
      },
    ]);

    const created = await h.json<MemoryEntryDto>('/api/memory/entries', 'POST', {
      ...bookOf(fx),
      category: 'personal',
      content: '小明住在名古屋',
      about: { userIds: [xiaoming] },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      category: 'personal',
      content: '小明住在名古屋',
      about: {
        group: false,
        users: [{ userId: xiaoming, uid: 'u1', name: '小明', nameAtWrite: null }],
      },
      origin: 'owner',
      isKept: true,
      status: 'active',
      clarity: null,
      forgetAt: null,
      halfLifeDays: HALF_LIFE_DAYS.personal,
      lastReviewedAt: NOW,
      sourceLastMsgAt: NOW,
      reviewCount: 0,
      sourceCount: 0,
      createdAt: NOW,
    });
    expect((await books(h))[0]).toMatchObject({ activeCount: 1, keptCount: 1 });
    expect((await logs(h, bookOf(fx))).items.map((l) => l.detail)).toEqual([
      { action: 'owner_create', memoryId: created.body.id, before: null, after: '小明住在名古屋' },
    ]);
  });

  it('reports the switch, the configured models and the counts', async () => {
    const fx = fixture();
    const fakes = configureMemoryModels(fx);
    const xiaoming = fx.member({ nickname: '小明' });
    const book = bookOf(fx);
    const [, , forgotten] = seedMemoryEntries(fx.handle, book, [
      {
        category: 'personal',
        content: '小明住在大阪',
        about: { [xiaoming]: '小明' },
        sourceAt: NOW,
      },
      { category: 'group_meme', content: '周五打本', about: 'group', sourceAt: NOW, isKept: true },
      { category: 'news', content: '旧新闻', about: 'group', sourceAt: NOW - 30 * MS_PER_DAY },
    ]);
    if (!forgotten) throw new Error('Seed failed');
    new MemoryRepository(fx.handle).markEnded(null, [forgotten.id], 'forgotten', 'faded', NOW);
    const h = await serve(fx, { fakes });

    expect((await books(h))[0]).toMatchObject({
      memoryEnabled: true,
      extractConfigured: true,
      recallConfigured: true,
      activeCount: 2,
      keptCount: 1,
    });
    setMemoryEnabled(fx, fx.personaId, false);
    expect((await books(h))[0]).toMatchObject({ memoryEnabled: false });
  });

  it('shows open spans and closed spans with rows left, each read from its own view', async () => {
    const fx = fixture();
    const fakes = configureMemoryModels(fx);
    const personaB = addPersona(fx, '小艾');
    const xiaoming = fx.member({ nickname: '小明' });
    for (let i = 1; i <= 6; i += 1) fx.say(xiaoming, { at: NOW - 600_000 + i, text: `第${i}句` });
    const repo = new MemoryRepository(fx.handle);
    // A's first span is extracted to its end, B read m3–m4, A reads again from m4.
    const first = repo.ensureOpenSpan(fx.view, fx.personaId, NOW);
    fx.handle.db
      .update(memorySpans)
      .set({ extractedToSeq: 2, releaseToSeq: 2 })
      .where(eq(memorySpans.id, first.id))
      .run();
    repo.switchPersona(null, fx.view, personaB, 2, NOW);
    const closedB = repo.switchPersona(null, fx.view, fx.personaId, 4, NOW);
    if (!closedB) throw new Error('No span was closed');
    // A second account's view of the group, with no entity.
    const otherAccount = newId('acc');
    fx.handle.db
      .insert(accounts)
      .values({
        id: otherAccount,
        platform: 'mock',
        name: '备用号',
        credentialsEnc: 'x',
        createdAt: 0,
        updatedAt: 0,
      })
      .run();
    seedMemoryChat(fx.handle, {
      groupId: fx.view.groupId,
      accountId: otherAccount,
      rows: [
        { from: xiaoming, text: '另一个号看到的', at: NOW - 1000 },
        { from: xiaoming, text: '又一句', at: NOW - 500 },
      ],
    });
    const otherSpan = repo.ensureOpenSpan(
      { groupId: fx.view.groupId, accountId: otherAccount },
      fx.personaId,
      NOW,
    );
    const h = await serve(fx, { fakes });

    const all = await books(h);
    const bookA = all.find((b) => b.personaId === fx.personaId);
    const bookB = all.find((b) => b.personaId === personaB);
    expect(bookA?.spans).toEqual([
      expect.objectContaining({
        id: otherSpan.id,
        accountId: otherAccount,
        accountName: '备用号',
        open: true,
        hasEntity: false,
        startAfterSeq: 0,
        extractedToSeq: 0,
        pendingRows: 2,
      }),
      expect.objectContaining({
        accountName: 'bot',
        open: true,
        hasEntity: true,
        startAfterSeq: 4,
        extractedToSeq: 4,
        releaseToSeq: 4,
        pendingRows: 2,
      }),
    ]);
    // B's span is extracted on the view's entity, which uses A now.
    expect(bookB).toMatchObject({
      personaName: '小艾',
      hasEntity: true,
      extractConfigured: true,
      recallConfigured: false,
      spans: [
        expect.objectContaining({
          id: closedB.id,
          open: false,
          hasEntity: true,
          startAfterSeq: 2,
          extractedToSeq: 2,
          releaseToSeq: 4,
          pendingRows: 2,
        }),
      ],
    });
  });

  it('says when no chat is connected to the book', async () => {
    const fx = fixture();
    const fakes = configureMemoryModels(fx);
    const xiaoming = fx.member({ nickname: '小明' });
    // A persona no entity uses, with entries only.
    const lonely = addPersona(fx, '小艾');
    seedMemoryEntries(fx.handle, { groupId: fx.view.groupId, personaId: lonely }, [
      {
        category: 'personal',
        content: '小明住在大阪',
        about: { [xiaoming]: '小明' },
        sourceAt: NOW,
      },
    ]);
    // A persona whose only span reads a view no entity is on.
    const stray = addPersona(fx, '小可');
    const otherAccount = newId('acc');
    fx.handle.db
      .insert(accounts)
      .values({
        id: otherAccount,
        platform: 'mock',
        name: '备用号',
        credentialsEnc: 'x',
        createdAt: 0,
        updatedAt: 0,
      })
      .run();
    seedMemoryChat(fx.handle, {
      groupId: fx.view.groupId,
      accountId: otherAccount,
      rows: [{ from: xiaoming, text: '另一个号看到的', at: NOW - 500 }],
    });
    new MemoryRepository(fx.handle).ensureOpenSpan(
      { groupId: fx.view.groupId, accountId: otherAccount },
      stray,
      NOW,
    );
    const h = await serve(fx, { fakes });

    const byPersona = new Map((await books(h)).map((b) => [b.personaId, b]));
    expect(byPersona.get(fx.personaId)).toMatchObject({ hasEntity: true, extractConfigured: true });
    for (const personaId of [lonely, stray]) {
      expect(byPersona.get(personaId)).toMatchObject({
        hasEntity: false,
        extractConfigured: false,
        recallConfigured: false,
      });
    }
    expect(byPersona.get(stray)?.spans).toEqual([
      expect.objectContaining({ accountName: '备用号', hasEntity: false, pendingRows: 1 }),
    ]);
  });
});

describe('立即整理', () => {
  it('releases the book below the rows that can still be in her context and runs it', async () => {
    const fx = fixture();
    const fakes = configureMemoryModels(fx);
    const xiaoming = fx.member({ nickname: '小明' });
    fx.say(xiaoming, { at: NOW - 200_000, text: '我搬到大阪了' });
    const last = fx.say(xiaoming, { at: NOW - 199_000, text: '下周去东京' });
    const recent = DEFAULT_PERSONA_MEMORY_CONFIG.keepRecentUnextracted;
    seedMemoryChat(fx.handle, {
      ...fx.view,
      rows: Array.from({ length: recent }, (_, i) => ({
        from: xiaoming,
        text: `第${i + 1}句`,
        at: NOW - 100_000 + i * 1000,
      })),
    });
    const h = await serve(fx, { fakes });

    const res = await h.json(`/api/memory/books/${fx.view.groupId}/${fx.personaId}/run`, 'POST');
    expect(res).toEqual({ status: 202, body: { queued: true } });
    await h.services.memory.whenIdle();
    // Both logs are written at the same virtual moment, so their order is the ids'.
    const details = (await logs(h, bookOf(fx))).items
      .map((l) => l.detail)
      .sort((a, b) => a.action.localeCompare(b.action));
    expect(details).toEqual([
      expect.objectContaining({ action: 'extract', fromSeq: 1, toSeq: last.seq, answer: '无' }),
      expect.objectContaining({
        action: 'position',
        reason: 'manual',
        leftToSeq: last.seq + recent,
        releaseToSeq: last.seq,
      }),
    ]);
  });

  it('refuses a book whose memory is off, has no extraction model, or has nothing to extract', async () => {
    const fx = fixture();
    const xiaoming = fx.member({ nickname: '小明' });
    fx.say(xiaoming, { at: NOW - 1000, text: '你好' });
    const lonely = addPersona(fx, '小艾');
    seedMemoryEntries(fx.handle, { groupId: fx.view.groupId, personaId: lonely }, [
      {
        category: 'personal',
        content: '小明住在大阪',
        about: { [xiaoming]: '小明' },
        sourceAt: NOW,
      },
    ]);
    const h = await serve(fx);
    const run = (personaId: string) =>
      h.json<{ error: string }>(`/api/memory/books/${fx.view.groupId}/${personaId}/run`, 'POST');

    expect(await run(fx.personaId)).toEqual({
      status: 409,
      body: { error: '没有可用的记忆整理模型' },
    });
    expect(await run(lonely)).toEqual({
      status: 409,
      body: { error: '这个记忆本没有可整理的消息' },
    });
    setMemoryEnabled(fx, fx.personaId, false);
    expect(await run(fx.personaId)).toEqual({ status: 409, body: { error: '记忆已关闭' } });
    expect(await run(newId('per'))).toEqual({ status: 404, body: { error: '记忆本不存在' } });
    expect((await logs(h, bookOf(fx))).items).toEqual([]);
  });

  /** A chat whose open span failed its last request and waits an hour to retry. */
  function waitingSpan(fx: JudgmentFixture) {
    const xiaoming = fx.member({ nickname: '小明' });
    fx.say(xiaoming, { at: NOW - 2000, text: '我搬到大阪了' });
    const last = fx.say(xiaoming, { at: NOW - 1000, text: '下周去东京' });
    const repo = new MemoryRepository(fx.handle);
    const span = repo.ensureOpenSpan(fx.view, fx.personaId, NOW);
    repo.raiseRelease(null, span.id, last.seq, NOW);
    repo.setRunState(
      null,
      span.id,
      { failureStreak: 1, nextAttemptAt: NOW + 3_600_000, lastError: '503 status code (no body)' },
      NOW,
    );
    return { repo, spanId: span.id, last };
  }

  it("clears the span's retry wait, so the run goes now", async () => {
    const fx = fixture();
    const fake = createFakeLLMProvider({
      providerId: FAKE_PROVIDER,
      modelId: 'm1',
      script: [{ text: '无' }],
    });
    const fakes = configureMemoryModels(fx, fake);
    const { repo, spanId, last } = waitingSpan(fx);
    const h = await serve(fx, { fakes });

    const res = await h.json(`/api/memory/books/${fx.view.groupId}/${fx.personaId}/run`, 'POST');
    expect(res).toEqual({ status: 202, body: { queued: true } });
    await h.services.memory.whenIdle();
    expect(fake.capturedRequests).toHaveLength(1);
    expect(repo.getSpan(spanId)).toMatchObject({
      extractedToSeq: last.seq,
      nextAttemptAt: null,
      failureStreak: 0,
      lastError: null,
    });
  });

  it('sets a new retry wait when the run it starts fails again', async () => {
    const fx = fixture();
    const fake = createFakeLLMProvider({
      providerId: FAKE_PROVIDER,
      modelId: 'm1',
      script: [{ status: 503 }],
    });
    const fakes = configureMemoryModels(fx, fake);
    const { repo, spanId } = waitingSpan(fx);
    const h = await serve(fx, { fakes });

    const res = await h.json(`/api/memory/books/${fx.view.groupId}/${fx.personaId}/run`, 'POST');
    expect(res.status).toBe(202);
    await h.services.memory.whenIdle();
    expect(fake.capturedRequests).toHaveLength(1);
    const retryMs = h.services.settings.get().memory.retryDelaySec * 1000;
    expect(repo.getSpan(spanId)).toMatchObject({
      extractedToSeq: 0,
      failureStreak: 2,
      nextAttemptAt: h.clock.now() + retryMs,
    });
  });

  it('refuses when no span has rows a run would extract after the release', async () => {
    const fx = fixture();
    const fake = createFakeLLMProvider({ providerId: FAKE_PROVIDER, modelId: 'm1', script: [] });
    const fakes = configureMemoryModels(fx, fake);
    const xiaoming = fx.member({ nickname: '小明' });
    fx.say(xiaoming, { at: NOW - 2000, text: '我搬到大阪了' });
    const last = fx.say(xiaoming, { at: NOW - 1000, text: '下周去东京' });
    // Rows of a second account's view, which no entity reads.
    const otherAccount = newId('acc');
    fx.handle.db
      .insert(accounts)
      .values({
        id: otherAccount,
        platform: 'mock',
        name: '备用号',
        credentialsEnc: 'x',
        createdAt: 0,
        updatedAt: 0,
      })
      .run();
    seedMemoryChat(fx.handle, {
      groupId: fx.view.groupId,
      accountId: otherAccount,
      rows: [{ from: xiaoming, text: '另一个号看到的', at: NOW - 500 }],
    });
    const repo = new MemoryRepository(fx.handle);
    const otherSpan = repo.ensureOpenSpan(
      { groupId: fx.view.groupId, accountId: otherAccount },
      fx.personaId,
      NOW,
    );
    repo.raiseRelease(null, otherSpan.id, last.seq + 1, NOW);
    const h = await serve(fx, { fakes });

    // All rows of the chat can still be in her context, and no entity reads the second view's.
    const res = await h.json(`/api/memory/books/${fx.view.groupId}/${fx.personaId}/run`, 'POST');
    expect(res).toEqual({ status: 409, body: { error: '这个记忆本没有可整理的消息' } });
    await h.services.memory.whenIdle();
    expect(fake.capturedRequests).toEqual([]);
  });
});

describe('memory entries', () => {
  async function seedBook() {
    const fx = fixture();
    const xiaoming = fx.member({ nickname: '小明' });
    const aguang = fx.member({ nickname: '阿光' });
    const book = bookOf(fx);
    const at = (minutes: number) => NOW - 60 * 60_000 + minutes * 60_000;
    const entries = seedMemoryEntries(fx.handle, book, [
      {
        category: 'personal',
        content: '小明住在大阪',
        about: { [xiaoming]: '小明' },
        sourceAt: at(1),
      },
      {
        category: 'group_meme',
        content: '大家管老光叫「闪退王」',
        about: { [aguang]: '老光' },
        sourceAt: at(2),
      },
      { category: 'group_meme', content: '周五晚上打本', about: 'group', sourceAt: at(3) },
      { category: 'news', content: '100% 会下雨', about: 'group', sourceAt: at(4) },
      {
        category: 'personal',
        content: '小明养了一只猫',
        about: { [xiaoming]: '小明' },
        sourceAt: at(5),
      },
    ]);
    const h = await serve(fx);
    return { fx, h, book, xiaoming, aguang, entries: entries.map((e) => e.id) };
  }

  async function page(h: ServerHarness, url: string) {
    const res = await h.json<{ items: MemoryEntryDto[]; nextBefore: string | null }>(url);
    expect(res.status).toBe(200);
    return res.body;
  }

  it('pages by creation time, so an entry updated between pages is neither skipped nor repeated', async () => {
    const { h, book, entries } = await seedBook();
    const first = await page(h, entriesUrl(book, { limit: '2' }));
    expect(first.items.map((e) => e.id)).toEqual([entries[4], entries[3]]);
    expect(first.nextBefore).not.toBeNull();
    // An edit of an entry on a later page moves its updated_at, never its place.
    const edited = await h.json<MemoryEntryDto>(`/api/memory/entries/${entries[1]}`, 'PATCH', {
      content: '大家管老光叫「闪退大王」',
    });
    expect(edited.status).toBe(200);
    const second = await page(h, entriesUrl(book, { limit: '2', before: first.nextBefore ?? '' }));
    const third = await page(h, entriesUrl(book, { limit: '2', before: second.nextBefore ?? '' }));
    expect([...second.items, ...third.items].map((e) => e.id)).toEqual([
      entries[2],
      entries[1],
      entries[0],
    ]);
    expect(third.nextBefore).toBeNull();
    expect(second.items[1]?.updatedAt).toBe(NOW);
  });

  it('breaks ties on creation time by id, so a page ending inside a moment loses nothing', async () => {
    const { fx, h, book, entries } = await seedBook();
    // One extraction batch writes its entries, and one forget sweep its logs, at the same moment.
    seedMemoryEntries(
      fx.handle,
      book,
      Array.from({ length: 5 }, (_, i) => ({
        category: 'news' as const,
        content: `同一批第${i + 1}条`,
        about: 'group' as const,
        sourceAt: NOW,
      })),
    );
    const repo = new MemoryRepository(fx.handle);
    const trim = (id: string, now: number) =>
      repo.insertLog(null, {
        key: book,
        entityId: null,
        detail: { action: 'trim', removed: [id], reason: 'over_target' },
        now,
      });
    trim(entries[0] ?? '', NOW - 1);
    for (const id of entries) {
      repo.insertLog(null, {
        key: book,
        entityId: null,
        detail: {
          action: 'forget',
          memoryId: id,
          category: 'news',
          halfLifeDays: 7,
          lastReviewedAt: NOW - 30 * MS_PER_DAY,
          forgetAt: NOW,
        },
        now: NOW,
      });
    }
    trim(entries[1] ?? '', NOW + 1);
    const newestFirst = (rows: Array<{ id: string; createdAt: number }>) =>
      rows.sort((x, y) => y.createdAt - x.createdAt || (y.id < x.id ? -1 : 1)).map((r) => r.id);
    const allEntries = newestFirst(
      fx.handle.db
        .select({ id: memories.id, createdAt: memories.createdAt })
        .from(memories)
        .where(and(eq(memories.groupId, book.groupId), eq(memories.personaId, book.personaId)))
        .all(),
    );
    const allLogs = newestFirst(
      fx.handle.db
        .select({ id: memoryLogs.id, createdAt: memoryLogs.createdAt })
        .from(memoryLogs)
        .where(and(eq(memoryLogs.groupId, book.groupId), eq(memoryLogs.personaId, book.personaId)))
        .all(),
    );
    expect(allEntries).toHaveLength(10);
    expect(allLogs).toHaveLength(7);

    // Pages of two end inside the five entries and the five logs that share a moment.
    type IdPage = { items: Array<{ id: string }>; nextBefore: string | null };
    const pageAll = async (url: (before: string | null) => string) => {
      const ids: string[] = [];
      let before: string | null = null;
      do {
        const res: { status: number; body: IdPage } = await h.json<IdPage>(url(before));
        expect(res.status).toBe(200);
        expect(res.body.items.length).toBeLessThanOrEqual(2);
        ids.push(...res.body.items.map((i) => i.id));
        before = res.body.nextBefore;
      } while (before !== null && ids.length <= 20);
      return ids;
    };
    const query = (before: string | null) => ({ limit: '2', ...(before ? { before } : {}) });
    expect(await pageAll((before) => entriesUrl(book, query(before)))).toEqual(allEntries);
    expect(await pageAll((before) => logsUrl(book, query(before)))).toEqual(allLogs);
  });

  it('filters by status, category, person, the whole chat and text', async () => {
    const { h, book, xiaoming, entries } = await seedBook();
    expect(await h.request(`/api/memory/entries/${entries[0]}`, 'DELETE')).toHaveProperty(
      'status',
      204,
    );
    const ids = async (query: Record<string, string>) =>
      (await page(h, entriesUrl(book, query))).items.map((e) => e.id);

    expect(await ids({ status: 'active' })).toEqual([
      entries[4],
      entries[3],
      entries[2],
      entries[1],
    ]);
    expect(await ids({ status: 'deleted' })).toEqual([entries[0]]);
    expect(await ids({ category: 'group_meme' })).toEqual([entries[2], entries[1]]);
    expect(await ids({ aboutUserId: xiaoming })).toEqual([entries[4], entries[0]]);
    expect(await ids({ aboutGroup: 'true' })).toEqual([entries[3], entries[2]]);
    expect(await ids({ aboutGroup: 'false', status: 'active' })).toEqual([entries[4], entries[1]]);
    // % is a literal character, not a LIKE wildcard.
    expect(await ids({ q: '0%' })).toEqual([entries[3]]);
    expect(await ids({ q: '小明%' })).toEqual([]);
  });

  it('refuses malformed queries and unknown books', async () => {
    const { h, book, xiaoming } = await seedBook();
    for (const url of [
      entriesUrl(book, { limit: ' 5' }),
      entriesUrl(book, { limit: '1e3' }),
      entriesUrl(book, { limit: '201' }),
      entriesUrl(book, { before: 'yesterday' }),
      entriesUrl(book, { status: 'gone' }),
      entriesUrl(book, { aboutGroup: 'yes' }),
      entriesUrl(book, { aboutGroup: 'true', aboutUserId: xiaoming }),
      `${entriesUrl(book)}&status=active&status=deleted`,
      logsUrl(book, { action: 'nothing' }),
      `/api/memory/entries?groupId=${book.groupId}`,
    ]) {
      expect((await h.request(url)).status, url).toBe(400);
    }
    expect((await h.request(entriesUrl({ ...book, personaId: 'per_x' }))).status).toBe(404);
    expect((await h.request(logsUrl({ ...book, personaId: 'per_x' }))).status).toBe(404);
    expect((await h.request('/api/memory/entries/mem_x')).status).toBe(404);
  });

  it('validates owner entries: the book, the members, the length and the stored form', async () => {
    const { fx, h, book, xiaoming } = await seedBook();
    const stranger = fx.otherGroup({ members: ['外人'], messages: 0, at: NOW });
    const outsider =
      fx.handle.db
        .select({ userId: groupMemberProfiles.userId })
        .from(groupMemberProfiles)
        .where(eq(groupMemberProfiles.groupId, stranger))
        .get()?.userId ?? '';
    const create = (body: Record<string, unknown>) =>
      h.json<{ error: string }>('/api/memory/entries', 'POST', {
        ...book,
        category: 'personal',
        content: '小明喜欢猫',
        about: { userIds: [xiaoming] },
        ...body,
      });

    expect(await create({ about: { userIds: [outsider] } })).toEqual({
      status: 400,
      body: { error: `用户 ${outsider} 不是这个聊天的成员` },
    });
    expect(await create({ groupId: stranger, personaId: newId('per') })).toEqual({
      status: 400,
      body: { error: '这个记忆本不存在' },
    });
    expect(await create({ content: '猫'.repeat(201) })).toEqual({
      status: 400,
      body: { error: '内容太长，最多 200 字' },
    });
    for (const content of ['小明喜欢猫\n也喜欢狗', ' 小明喜欢猫', '小明  喜欢猫']) {
      expect((await create({ content })).status, content).toBe(400);
    }
    for (const about of [{ group: true, userIds: [xiaoming] }, { userIds: [] }, { group: false }]) {
      expect((await create({ about })).status, JSON.stringify(about)).toBe(400);
    }
    expect((await create({ content: '' })).status).toBe(400);
    expect((await create({ content: '猫'.repeat(200) })).status).toBe(201);
    expect((await create({ about: { group: true } })).status).toBe(201);
  });

  it('edits text, category and people without touching what reviews added', async () => {
    const { fx, h, book, xiaoming, aguang } = await seedBook();
    const [entry] = seedMemoryEntries(fx.handle, book, [
      {
        category: 'group_meme',
        content: '老光总是闪退',
        about: { [aguang]: '老光' },
        sourceAt: NOW - 10 * MS_PER_DAY,
        lastReviewedAt: NOW - 5 * MS_PER_DAY,
        halfLifeFactor: 1.5,
        reviewCount: 2,
      },
    ]);
    if (!entry) throw new Error('Seed failed');
    h.clock.setNow(NOW + 60_000);

    const res = await h.json<MemoryEntryDto>(`/api/memory/entries/${entry.id}`, 'PATCH', {
      content: '老光和小明总是闪退',
      category: 'personal',
      about: { userIds: [aguang, xiaoming] },
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      content: '老光和小明总是闪退',
      category: 'personal',
      about: {
        group: false,
        users: [
          { userId: aguang, name: '阿光', nameAtWrite: '老光' },
          { userId: xiaoming, name: '小明', nameAtWrite: null },
        ],
      },
      // It fades as an entry of its new category from here on.
      halfLifeDays: HALF_LIFE_DAYS.personal * 1.5,
      lastReviewedAt: NOW - 5 * MS_PER_DAY,
      reviewCount: 2,
      isKept: false,
      origin: 'extracted',
      updatedAt: NOW + 60_000,
    });
    expect((await logs(h, book, { memoryId: entry.id })).items.map((l) => l.detail)).toEqual([
      {
        action: 'owner_edit',
        memoryId: entry.id,
        before: '老光总是闪退',
        after: '老光和小明总是闪退',
      },
    ]);

    expect(await h.json(`/api/memory/entries/${entry.id}`, 'PATCH', {})).toEqual({
      status: 400,
      body: { error: '没有要修改的内容' },
    });
    expect(
      (await h.request(`/api/memory/entries/${entry.id}`, 'PATCH', { halfLifeDays: 9 })).status,
    ).toBe(400);
    expect(
      (await h.request('/api/memory/entries/mem_x', 'PATCH', { content: '新的' })).status,
    ).toBe(404);
    await h.request(`/api/memory/entries/${entry.id}`, 'DELETE');
    expect(await h.json(`/api/memory/entries/${entry.id}`, 'PATCH', { content: '新的' })).toEqual({
      status: 409,
      body: { error: '这条记忆已经不在当前记忆里，不能再修改' },
    });
  });

  it('shows how long entries last by the settings as they are now', async () => {
    const { h, book, entries } = await seedBook();
    const id = entries[0] ?? '';
    const curve = async () => {
      const res = await h.json<MemoryEntryDetailDto>(`/api/memory/entries/${id}`);
      expect(res.status).toBe(200);
      return res.body;
    };
    expect((await curve()).halfLifeDays).toBe(HALF_LIFE_DAYS.personal);
    const res = await h.request(`/api/personas/${book.personaId}`, 'PATCH', {
      memoryConfig: { forgetAfterDays: { personal: 21 } },
    });
    expect(res.status).toBe(200);
    const after = await curve();
    expect(after.halfLifeDays).toBeCloseTo(HALF_LIFE_DAYS.personal / 10, 9);
    expect((after.forgetAt ?? 0) - after.lastReviewedAt).toBeCloseTo(21 * MS_PER_DAY, -1);
  });

  it('pins an entry so it never fades, and unpinning restarts its curve', async () => {
    const { h, book, entries } = await seedBook();
    const id = entries[0] ?? '';
    const pinned = await h.json<MemoryEntryDto>(`/api/memory/entries/${id}/pin`, 'POST');
    expect(pinned.body).toMatchObject({ isKept: true, clarity: null, forgetAt: null });
    expect(await h.json(`/api/memory/entries/${id}/pin`, 'POST')).toEqual({
      status: 409,
      body: { error: '这条已经置顶了' },
    });
    h.clock.setNow(NOW + 400 * MS_PER_DAY);
    // The session expired meanwhile.
    await h.login();
    const unpinned = await h.json<MemoryEntryDto>(`/api/memory/entries/${id}/unpin`, 'POST');
    expect(unpinned.body).toMatchObject({
      isKept: false,
      clarity: 1,
      lastReviewedAt: NOW + 400 * MS_PER_DAY,
      halfLifeDays: HALF_LIFE_DAYS.personal,
      forgetAt: forgetAt(
        { lastReviewedAt: NOW + 400 * MS_PER_DAY, halfLifeDays: HALF_LIFE_DAYS.personal },
        DEFAULT_PERSONA_MEMORY_CONFIG.forgetClarityThreshold,
      ),
    });
    expect(await h.json(`/api/memory/entries/${id}/unpin`, 'POST')).toEqual({
      status: 409,
      body: { error: '这条没有置顶' },
    });
    expect((await logs(h, book, { memoryId: id })).items.map((l) => l.detail.action)).toEqual([
      'owner_unpin',
      'owner_pin',
    ]);
  });

  it('deletes an entry as the owner', async () => {
    const { h, book, entries } = await seedBook();
    const id = entries[2] ?? '';
    expect((await h.request(`/api/memory/entries/${id}`, 'DELETE')).status).toBe(204);
    const detail = await h.json<MemoryEntryDetailDto>(`/api/memory/entries/${id}`);
    expect(detail.body).toMatchObject({
      status: 'deleted',
      endReason: 'owner_delete',
      endedAt: NOW,
    });
    expect((await h.request(`/api/memory/entries/${id}`, 'DELETE')).status).toBe(409);
    expect((await logs(h, book, { memoryId: id })).items.map((l) => l.detail)).toEqual([
      { action: 'owner_delete', memoryId: id, before: '周五晚上打本', after: null },
    ]);
  });

  it("lists an entry's logs through the entries each log names", async () => {
    const { fx, h, book, entries } = await seedBook();
    const [a = '', b = '', c = ''] = entries;
    const repo = new MemoryRepository(fx.handle);
    repo.insertLog(null, {
      key: book,
      entityId: fx.entityId,
      detail: { action: 'trim', removed: [a], reason: 'over_target' },
      now: NOW + 1,
    });
    repo.insertLog(null, {
      key: book,
      entityId: null,
      detail: {
        action: 'compact',
        before: 3,
        target: 2,
        answer: '合并｜1,2｜x',
        merged: [{ into: c, from: [a, b] }],
        rejected: [],
        attempts: [],
      },
      now: NOW + 2,
    });
    repo.insertLog(null, {
      key: book,
      entityId: null,
      detail: { action: 'trim', removed: [b], reason: 'over_target' },
      now: NOW + 3,
    });

    const forA = await logs(h, book, { memoryId: a });
    expect(forA.items.map((l) => [l.detail.action, l.createdAt])).toEqual([
      ['compact', NOW + 2],
      ['trim', NOW + 1],
    ]);
    expect(forA.items[1]).toMatchObject({ status: 'ok', modelUsed: null });
    expect((await logs(h, book, { memoryId: c })).items.map((l) => l.detail.action)).toEqual([
      'compact',
    ]);
    expect((await logs(h, book, { action: 'trim' })).items.map((l) => l.createdAt)).toEqual([
      NOW + 3,
      NOW + 1,
    ]);
    const first = await logs(h, book, { limit: '2' });
    const rest = await logs(h, book, { limit: '2', before: first.nextBefore ?? '' });
    expect([...first.items, ...rest.items].map((l) => l.createdAt)).toEqual([
      NOW + 3,
      NOW + 2,
      NOW + 1,
    ]);
    expect(rest.nextBefore).toBeNull();
  });

  it('names the entries a log row is about and the account of a release', async () => {
    const { fx, h, book, entries } = await seedBook();
    const [a = '', b = '', c = '', d = ''] = entries;
    const repo = new MemoryRepository(fx.handle);
    const insert = (detail: MemoryLogDetail, at: number) =>
      repo.insertLog(null, { key: book, entityId: null, detail, now: NOW + at });
    insert(
      {
        action: 'forget',
        memoryId: a,
        category: 'personal',
        halfLifeDays: 90,
        lastReviewedAt: NOW - 400 * MS_PER_DAY,
        forgetAt: NOW,
      },
      1,
    );
    insert(
      { action: 'recall_tool', query: '小明', picked: [c, b, c], answer: '3,2', attempts: [] },
      2,
    );
    insert({ action: 'trim', removed: [b], reason: 'over_target' }, 3);
    const release = (accountId: string, at: number) =>
      insert(
        {
          action: 'position',
          spanId: 'spn_x',
          accountId,
          reason: 'manual',
          leftToSeq: 4,
          releaseToSeq: 4,
        },
        at,
      );
    release(fx.view.accountId, 4);
    release('acc_gone', 5);
    h.clock.setNow(NOW + 6);
    expect((await h.request(`/api/memory/entries/${d}/pin`, 'POST')).status).toBe(200);

    const rows = (await logs(h, book)).items.map((l) => [
      l.detail.action,
      l.entries,
      l.accountName,
    ]);
    expect(rows).toEqual([
      ['owner_pin', [{ id: d, content: '100% 会下雨' }], null],
      ['position', [], null],
      ['position', [], 'bot'],
      ['trim', [], null],
      [
        'recall_tool',
        [
          { id: c, content: '周五晚上打本' },
          { id: b, content: '大家管老光叫「闪退王」' },
        ],
        null,
      ],
      ['forget', [{ id: a, content: '小明住在大阪' }], null],
    ]);
  });

  it('shows the source messages as the main session renders them, and the merged parts', async () => {
    const { fx, h, book, xiaoming } = await seedBook();
    const source = fx.say(xiaoming, { at: shanghai('21:00'), text: '我上个月搬到大阪了' });
    const mine = fx.say('self', { at: shanghai('21:01'), text: '大阪很好玩' });
    const orphan = fx.say(xiaoming, { at: shanghai('21:02'), text: '账号删了' });
    // What deleting the account that received it leaves of a message.
    fx.handle.db.update(messages).set({ accountId: null }).where(eq(messages.id, orphan.id)).run();
    const [partA, partB] = seedMemoryEntries(fx.handle, book, [
      {
        category: 'personal',
        content: '小明住在名古屋',
        about: { [xiaoming]: '小明' },
        sourceAt: NOW,
        createdAt: NOW + 1,
      },
      {
        category: 'personal',
        content: '小明要搬家',
        about: { [xiaoming]: '小明' },
        sourceAt: NOW,
        createdAt: NOW + 2,
      },
    ]);
    const [merged] = seedMemoryEntries(fx.handle, book, [
      {
        category: 'personal',
        content: '小明从名古屋搬到了大阪',
        about: { [xiaoming]: '小明' },
        sourceAt: shanghai('21:01'),
        sourceIds: [orphan.id, mine.id, source.id],
      },
    ]);
    if (!partA || !partB || !merged) throw new Error('Seed failed');
    new MemoryRepository(fx.handle).markEnded(
      null,
      [partA.id, partB.id],
      'merged',
      'merged',
      NOW,
      merged.id,
    );

    const res = await h.json<MemoryEntryDetailDto>(`/api/memory/entries/${merged.id}`);
    expect(res.status).toBe(200);
    expect(res.body.sources).toEqual([
      {
        messageId: source.id,
        seq: source.seq,
        xml: `<msg id="m${source.seq}" time="2026-12-19 21:00" from="小明" uid="u1">我上个月搬到大阪了</msg>`,
      },
      {
        messageId: mine.id,
        seq: mine.seq,
        xml: `<msg id="m${mine.seq}" time="2026-12-19 21:01" from="我" uid="u0">大阪很好玩</msg>`,
      },
      { messageId: orphan.id, seq: orphan.seq, xml: null },
    ]);
    expect(res.body.sourceCount).toBe(3);
    expect(res.body.mergedFrom.map((e) => [e.id, e.status])).toEqual([
      [partA.id, 'merged'],
      [partB.id, 'merged'],
    ]);
  });

  it('lists the members of the chat for the about picker', async () => {
    const { h, fx, xiaoming, aguang } = await seedBook();
    const res = await h.json<{ people: MemoryPersonDto[] }>(
      `/api/memory/people?groupId=${fx.view.groupId}`,
    );
    expect(res).toEqual({
      status: 200,
      body: {
        people: [
          { userId: xiaoming, uid: 'u1', name: '小明' },
          { userId: aguang, uid: 'u2', name: '阿光' },
        ],
      },
    });
    expect((await h.request('/api/memory/people?groupId=grp_x')).status).toBe(404);
    expect((await h.request('/api/memory/people')).status).toBe(400);
  });
});

describe('memory routes elsewhere', () => {
  it('reads every message of a chat whose context the owner cleared, the newest ones too', async () => {
    const fx = fixture();
    const h = await serve(fx, { fakes: configureMemoryModels(fx) });
    const xiaoming = fx.member({ nickname: '小明' });
    fx.say(xiaoming, { at: NOW - 3000, text: '我搬到大阪了' });
    const last = fx.say(xiaoming, { at: NOW - 2000, text: '下周去东京' });

    const res = await h.request(`/api/entities/${fx.entityId}/reset-session`, 'POST');
    expect(res.status).toBe(200);
    await h.services.memory.whenIdle();
    expect(new MemoryRepository(fx.handle).getOpenSpan(fx.view)).toMatchObject({
      releaseToSeq: last.seq,
      extractedToSeq: last.seq,
    });
    expect((await logs(h, bookOf(fx), { action: 'extract' })).items).toMatchObject([
      { status: 'ok', detail: { fromSeq: 1, toSeq: last.seq } },
    ]);
  });

  it("stops the chat's memory runs before an account switch, and extracts its span afterwards", async () => {
    const fx = fixture();
    const xiaoming = fx.member({ nickname: '小明' });
    fx.say(xiaoming, { at: NOW - 3000, text: '一' });
    fx.say(xiaoming, { at: NOW - 2000, text: '二' });
    const target = fx.otherGroup({ members: ['阿光'], messages: 3, at: NOW - 5000 });
    const other = fx.handle.db
      .select()
      .from(groupMappings)
      .where(eq(groupMappings.groupId, target))
      .get();
    if (!other) throw new Error('The other account has no chat');
    const fake = createFakeLLMProvider({
      providerId: FAKE_PROVIDER,
      modelId: 'm1',
      script: [{ hang: true }, ...Array.from({ length: 20 }, () => ({ text: '无' }))],
    });
    const h = await serve(fx, { fakes: configureMemoryModels(fx, fake) });
    const memory = h.services.memory;
    const source = bookOf(fx);
    memory.extract({
      scope: { ...fx.view, entityId: fx.entityId, personaId: fx.personaId },
      reason: 'reset',
      leftToSeq: 2,
    });
    await fake.waitForRequests(1);
    let runningAtSwitch: boolean | null = null;
    const merge = IdentityRepository.prototype.mergeGroups;
    const spy = vi.spyOn(IdentityRepository.prototype, 'mergeGroups').mockImplementation(function (
      this: IdentityRepository,
      ...args
    ) {
      runningAtSwitch = memory.isRunning(source);
      return merge.apply(this, args);
    });
    try {
      const res = await h.json(`/api/entities/${fx.entityId}/switch-account`, 'POST', {
        accountId: other.accountId,
        groupId: target,
      });
      expect(res).toEqual({ status: 200, body: { ok: true } });
    } finally {
      spy.mockRestore();
    }
    expect(runningAtSwitch).toBe(false);

    await memory.whenIdle();
    // The entity's chat keeps its book; the other account's three rows are joined in.
    const joined = { groupId: fx.view.groupId, accountId: other.accountId };
    expect(new MemoryRepository(fx.handle).getOpenSpan(joined)).toMatchObject({
      personaId: fx.personaId,
      releaseToSeq: 5,
      extractedToSeq: 5,
    });
    expect(fake.capturedRequests).toHaveLength(2);
    // The chat's own release, the switch's, and one run over all of it; none failed.
    const written = new MemoryRepository(fx.handle).listLogs({ key: source, limit: 10 }).items;
    expect(written.map((l) => [l.action, l.status]).sort()).toEqual([
      ['extract', 'ok'],
      ['position', 'ok'],
      ['position', 'ok'],
    ]);
    expect(written).toContainEqual(
      expect.objectContaining({
        entityId: fx.entityId,
        detail: expect.objectContaining({ reason: 'account_switch', releaseToSeq: 5 }),
      }),
    );
    expect(fx.handle.db.select().from(memoryLogs).all()).toHaveLength(3);
  });
});
