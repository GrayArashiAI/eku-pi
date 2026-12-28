import { DEFAULT_PERSONA_MEMORY_CONFIG } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { newId } from '../db/ids.js';
import type { MessageRow } from '../db/messages.js';
import { entities, systemPromptVersions, turnSnapshots } from '../db/schema.js';
import type { JudgmentTrigger } from '../judgment/engine.js';
import type { CapturedLLMRequest } from '../test-harness/fake-llm.js';
import { shanghai } from '../test-harness/judgment-fixture.js';
import {
  MemoryRig,
  type MemoryRigOptions,
  memoryPromptOf,
  seedMemoryEntries,
  shanghaiOn,
  userTextOf,
} from '../test-harness/memory-seed.js';
import { createRecallMemoryTool, type MemoryToolTurn } from '../tools/recall-memory.js';
import { createRememberTool } from '../tools/remember.js';
import { MS_PER_DAY, review } from './forgetting.js';

const rigs: MemoryRig[] = [];
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.close();
});

function rig(opts: MemoryRigOptions = {}): MemoryRig {
  const r = new MemoryRig({ extractProviders: [], recallProviders: ['prvR'], ...opts });
  rigs.push(r);
  return r;
}

const NOW = shanghai('21:30');
const DAY = MS_PER_DAY;

function trigger(row: MessageRow): JudgmentTrigger {
  return { messageId: row.id, seq: row.seq, reason: 'at' };
}

/**
 * 小明 (u1) asks about ramen in Tokyo; 阿光 (u2) spoke before him and mentioned 琪琪 (u4); 老王
 * (u3) is in the group but not in the chat; 阿紫 (u5) spoke earlier and has only faded memories.
 */
function seedChat(r: MemoryRig) {
  const xiaoming = r.fx.member({ nickname: '小明' });
  const aguang = r.fx.member({ nickname: '阿光' });
  const laowang = r.fx.member({ nickname: '老王' });
  const qiqi = r.fx.member({ nickname: '琪琪' });
  const azi = r.fx.member({ nickname: '阿紫' });
  r.fx.say(azi, { at: NOW - 180_000, text: '我先下了' });
  const greeting = r.fx.say(aguang, { at: NOW - 120_000, text: '晚上好', mentions: [qiqi] });
  const ask = r.fx.say(xiaoming, { at: NOW - 60_000, text: '东京的拉面好吃吗', signal: 'at' });
  const [nagoya, spicy, ramen, cat, meme, nickname, exam, aziFaded] = seedMemoryEntries(
    r.handle,
    r.book,
    [
      {
        category: 'personal',
        content: '小明住在名古屋',
        about: { [xiaoming]: '明明' },
        sourceAt: NOW - 30 * DAY,
      },
      {
        category: 'personal',
        content: '阿光不吃辣',
        about: { [aguang]: '阿光' },
        sourceAt: NOW - 10 * DAY,
      },
      {
        category: 'personal',
        content: '老王去过东京吃拉面',
        about: { [laowang]: '老王' },
        sourceAt: NOW - 5 * DAY,
      },
      {
        category: 'personal',
        content: '老王养了一只猫',
        about: { [laowang]: '老王' },
        sourceAt: NOW - 5 * DAY,
      },
      {
        category: 'group_meme',
        content: '大家管拉面叫「面面」',
        about: 'group',
        sourceAt: NOW - 5 * DAY,
      },
      {
        category: 'group_meme',
        content: '琪琪的外号是「小七」',
        about: { [qiqi]: '琪琪' },
        sourceAt: NOW - 3 * DAY,
      },
      // Faded: two-day half-life, a month old.
      {
        category: 'news',
        content: '小明明天考试',
        about: { [xiaoming]: '小明' },
        sourceAt: NOW - 30 * DAY,
      },
      {
        category: 'news',
        content: '阿紫在搬家',
        about: { [azi]: '阿紫' },
        sourceAt: NOW - 30 * DAY,
      },
    ],
  );
  if (!nagoya || !spicy || !ramen || !cat || !meme || !nickname || !exam || !aziFaded) {
    throw new Error('Seeded entries are missing');
  }
  return {
    users: { xiaoming, aguang, laowang, qiqi, azi },
    greeting,
    ask,
    entries: { nagoya, spicy, ramen, cat, meme, nickname, exam, aziFaded },
  };
}

/** A turn snapshot of the fixture entity whose context held these memory ids. */
function snapshot(r: MemoryRig, createdAt: number, ids: readonly string[]): void {
  r.handle.db
    .insert(systemPromptVersions)
    .values({ hash: 'h', text: 's', createdAt: 0 })
    .onConflictDoNothing()
    .run();
  r.handle.db
    .insert(turnSnapshots)
    .values({
      id: newId('trn'),
      entityId: r.fx.entityId,
      groupId: r.fx.view.groupId,
      triggerType: 'at',
      outcome: 'completed',
      providerId: 'p',
      modelId: 'm',
      systemPromptHash: 'h',
      turnEntriesJson: '[]',
      recalledMemoryIdsJson: JSON.stringify(ids),
      createdAt,
    })
    .run();
}

function startContext(r: MemoryRig, at: number): void {
  r.handle.db
    .update(entities)
    .set({ contextStartedAt: at })
    .where(eq(entities.id, r.fx.entityId))
    .run();
}

/** The number the recall request gave the notebook line holding `content`. */
function entryNumber(req: CapturedLLMRequest, content: string): number {
  const line = userTextOf(req)
    .split('\n')
    .find((l) => l.endsWith(`｜${content}`));
  const n = /^\[(\d+)\] /.exec(line ?? '')?.[1];
  if (n === undefined) throw new Error(`${content} is not numbered in the notebook`);
  return Number(n);
}

/** A turn whose batch delivered the rows from `deliveredFromSeq` (by default its last row only). */
function turnOf(seenToSeq: number, deliveredFromSeq: number | null = seenToSeq) {
  const recalled: string[] = [];
  const turn: MemoryToolTurn = {
    turnId: 'trn_tool',
    seenToSeq,
    deliveredFromSeq,
    addRecalled: (ids) => {
      recalled.push(...ids);
    },
  };
  return { turn, recalled };
}

function recallTool(r: MemoryRig, turn: MemoryToolTurn) {
  const tool = createRecallMemoryTool({
    entity: r.fx.entity(),
    memory: r.service.recall,
    maxChars: 200,
    getTurn: () => turn,
  });
  type Ctx = Parameters<typeof tool.execute>[4];
  return async (query: string, signal = new AbortController().signal) => {
    const res = await tool.execute('call_1', { query }, signal, undefined, {} as Ctx);
    const [block] = res.content;
    if (block?.type !== 'text' || res.content.length !== 1) throw new Error('expected one text');
    return {
      text: block.text,
      isError: (res as { isError?: boolean }).isError ?? false,
      memoryIds: res.details.memoryIds,
    };
  };
}

function rememberTool(r: MemoryRig, turn: MemoryToolTurn) {
  const tool = createRememberTool({
    entity: r.fx.entity(),
    memory: r.service.recall,
    maxChars: 200,
    getTurn: () => turn,
  });
  type Ctx = Parameters<typeof tool.execute>[4];
  return async (params: { uid: string; category: string; text: string }) => {
    const res = await tool.execute('call_1', params, undefined, undefined, {} as Ctx);
    const [block] = res.content;
    if (block?.type !== 'text' || res.content.length !== 1) throw new Error('expected one text');
    return {
      text: block.text,
      isError: (res as { isError?: boolean }).isError ?? false,
      memoryId: res.details.memoryId,
    };
  };
}

describe('recall candidates', () => {
  it('ranks unfaded entries by whom they are about, then by topic, quoting the memory only', () => {
    const r = rig();
    const { ask, entries } = seedChat(r);
    const out = r.service.recall.candidatesFor({
      entity: r.fx.entity(),
      triggers: [trigger(ask)],
      toSeq: ask.seq,
    });
    expect(out).toEqual({
      maxItems: 3,
      items: [
        // About the trigger sender; stored under an old name, and no name is added.
        { memoryId: entries.nagoya.id, text: '小明住在名古屋' },
        // About people present: 琪琪 only mentioned, the clearer one first.
        { memoryId: entries.nickname.id, text: '琪琪的外号是『小七』' },
        { memoryId: entries.spicy.id, text: '阿光不吃辣' },
        // About someone absent, sharing 东京 and 拉面 with the question.
        { memoryId: entries.ramen.id, text: '老王去过东京吃拉面' },
      ],
    });
  });

  it('leaves out what her context still holds, however many turns ago it came', () => {
    const r = rig();
    const { ask, entries } = seedChat(r);
    const ids = () =>
      r.service.recall
        .candidatesFor({ entity: r.fx.entity(), triggers: [trigger(ask)], toSeq: ask.seq })
        .items.map((i) => i.memoryId);
    startContext(r, NOW - DAY);
    // Before her context started: no longer in it.
    snapshot(r, NOW - 2 * DAY, [entries.spicy.id]);
    // Recalled by pre_reply, then returned by recall_memory.
    snapshot(r, NOW - 1000, [entries.nagoya.id]);
    snapshot(r, NOW - 900, [entries.ramen.id]);
    for (let i = 0; i < 20; i += 1) snapshot(r, NOW - 800 + i, []);
    expect(ids()).toEqual([entries.nickname.id, entries.spicy.id]);

    // A compaction that keeps the turn of the tool pick, but not the one before it.
    startContext(r, NOW - 900);
    expect(ids()).toEqual([entries.nagoya.id, entries.nickname.id, entries.spicy.id]);

    // A new session.
    startContext(r, NOW - 10);
    expect(ids()).toEqual([
      entries.nagoya.id,
      entries.nickname.id,
      entries.spicy.id,
      entries.ramen.id,
    ]);
  });

  it('offers an entry again once it was changed, since her context holds its old text', () => {
    const r = rig();
    const { ask, entries } = seedChat(r);
    const items = () =>
      r.service.recall.candidatesFor({
        entity: r.fx.entity(),
        triggers: [trigger(ask)],
        toSeq: ask.seq,
      }).items;
    startContext(r, NOW - DAY);
    snapshot(r, NOW - 1000, [entries.nagoya.id]);
    expect(items().map((i) => i.memoryId)).not.toContain(entries.nagoya.id);

    r.service.owner.edit(entries.nagoya.id, { content: '小明搬到了大阪' }, NOW - 500);
    expect(items()).toContainEqual({ memoryId: entries.nagoya.id, text: '小明搬到了大阪' });

    // The turn that was given the new text.
    snapshot(r, NOW - 400, [entries.nagoya.id]);
    expect(items().map((i) => i.memoryId)).not.toContain(entries.nagoya.id);
  });

  it('has nothing to offer with memory off or proactive recall turned off', () => {
    const r = rig();
    const { ask } = seedChat(r);
    const candidates = () =>
      r.service.recall.candidatesFor({
        entity: r.fx.entity(),
        triggers: [trigger(ask)],
        toSeq: ask.seq,
      });
    r.setMemoryConfig({ proactiveRecallCandidates: 0 });
    expect(candidates()).toEqual({ items: [], maxItems: 3 });
    r.setMemoryConfig({ proactiveRecallMaxItems: 0 });
    expect(candidates()).toEqual({ items: [], maxItems: 0 });
    r.setMemoryConfig({});
    r.setPersonaMemory(false);
    expect(candidates()).toEqual({ items: [], maxItems: 0 });
  });

  it('throws for a trigger outside the view', () => {
    const r = rig();
    const { ask } = seedChat(r);
    expect(() =>
      r.service.recall.candidatesFor({
        entity: r.fx.entity(),
        triggers: [trigger(ask), { messageId: 'msg_missing', seq: ask.seq + 1, reason: 'at' }],
        toSeq: ask.seq + 1,
      }),
    ).toThrow(/not in its view/);
  });
});

describe('turn memory', () => {
  it('has the recalled entries without reviewing them, and the present people she remembers', () => {
    const r = rig();
    const { ask, users, entries } = seedChat(r);
    const before = r.repo.listActive(r.book);
    const memory = r.service.recall.turnMemory({
      entity: r.fx.entity(),
      toSeq: ask.seq,
      triggers: [{ seq: ask.seq, userId: users.xiaoming }],
      recallIds: [entries.meme.id, entries.nagoya.id],
      recallToolAvailable: true,
    });
    expect(memory).toEqual({
      chatType: 'group',
      recalled: [
        { content: '大家管拉面叫「面面」', date: '2026-12-14', renamed: [] },
        {
          content: '小明住在名古屋',
          date: '2026-11-19',
          renamed: [{ old: '明明', current: '小明', uid: 'u1' }],
        },
      ],
      // 老王 is not in the chat; 阿紫's memories have faded.
      known: {
        people: [
          { uid: 'u1', name: '小明' },
          { uid: 'u2', name: '阿光' },
          { uid: 'u4', name: '琪琪' },
        ],
        group: true,
      },
    });
    expect(r.repo.listActive(r.book)).toEqual(before);
    expect(r.logs()).toEqual([]);
  });

  it('caps the people, names nobody without the recall tool, and skips an entry ended meanwhile', () => {
    const r = rig();
    const { ask, users, entries } = seedChat(r);
    const memory = (recallToolAvailable: boolean) =>
      r.service.recall.turnMemory({
        entity: r.fx.entity(),
        toSeq: ask.seq,
        triggers: [{ seq: ask.seq, userId: users.xiaoming }],
        recallIds: [entries.spicy.id, entries.nagoya.id],
        recallToolAvailable,
      });
    r.setMemoryConfig({ noteKnownPeopleMax: 1 });
    expect(memory(true)?.known).toEqual({ people: [{ uid: 'u1', name: '小明' }], group: true });
    expect(memory(false)?.known).toBeNull();

    r.repo.markEnded(null, [entries.spicy.id], 'deleted', 'owner_delete', NOW);
    expect(memory(false)?.recalled.map((e) => e.content)).toEqual(['小明住在名古屋']);

    r.setPersonaMemory(false);
    expect(memory(true)).toBeNull();
  });

  it('names nobody when nobody present has memories and nothing is chat-wide', () => {
    const r = rig();
    const { ask } = seedChat(r);
    for (const e of r.repo.listActive(r.book)) {
      if (e.aboutGroup) r.repo.markEnded(null, [e.id], 'deleted', 'owner_delete', NOW);
    }
    const memory = r.service.recall.turnMemory({
      entity: r.fx.entity(),
      // Only 阿紫 is in the window: the rows up to hers.
      toSeq: ask.seq - 2,
      triggers: [],
      recallIds: [],
      recallToolAvailable: true,
    });
    expect(memory).toEqual({ chatType: 'group', recalled: [], known: null });
  });
});

describe('recall_memory', () => {
  it('returns the picked entries, reviewing the ones not kept with k 1, and logs the call', async () => {
    const r = rig();
    const { ask, users, entries } = seedChat(r);
    const [kept] = seedMemoryEntries(r.handle, r.book, [
      {
        category: 'bot_directive',
        content: '大家叫我小艾',
        about: 'group',
        sourceAt: shanghaiOn('2026-10-01', '20:00'),
        isKept: true,
      },
    ]);
    if (!kept) throw new Error('Seeded entry is missing');
    // Said after the turn's last seen row.
    r.fx.say(users.aguang, { at: NOW - 30_000, text: '这句她还没看到' });
    r.respond = (req) => {
      expect(memoryPromptOf(req)).toBe('recall');
      return {
        text: `${entryNumber(req, '小明住在名古屋')},${entryNumber(req, '大家叫我小艾')}`,
      };
    };
    const { turn, recalled } = turnOf(ask.seq);
    const res = await recallTool(r, turn)('小明住在哪');

    expect(res).toEqual({
      text: [
        '<recall>',
        '<memory date="2026-11-19" about="小明(u1)">小明住在名古屋</memory>',
        '<memory date="2026-10-01" about="这个群">大家叫我小艾</memory>',
        '</recall>',
        '记忆里的「明明」现在叫「小明」(u1)。',
      ].join('\n'),
      isError: false,
      memoryIds: [entries.nagoya.id, kept.id],
    });
    expect(recalled).toEqual([entries.nagoya.id, kept.id]);

    const [req] = r.requests;
    if (!req) throw new Error('No recall request');
    const text = userTextOf(req);
    expect(text).toContain('<query>小明住在哪</query>');
    expect(text).toContain('东京的拉面好吃吗');
    expect(text).not.toContain('这句她还没看到');
    expect(text).not.toContain('小明明天考试');

    const after = r.repo.get(entries.nagoya.id);
    expect(after).toMatchObject({
      ...review(entries.nagoya, NOW, 1, DEFAULT_PERSONA_MEMORY_CONFIG),
      lastReviewedAt: NOW,
      reviewCount: 1,
    });
    expect(after?.halfLifeFactor).toBeGreaterThan(entries.nagoya.halfLifeFactor);
    expect(r.repo.get(kept.id)).toEqual(kept);

    const logs = r.logs('recall_tool');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      status: 'ok',
      turnId: 'trn_tool',
      entityId: r.fx.entityId,
      modelUsed: 'prvR/m1',
      detail: {
        action: 'recall_tool',
        query: '小明住在哪',
        picked: [entries.nagoya.id, kept.id],
        answer: expect.stringMatching(/^\d+,\d+$/),
        attempts: [expect.objectContaining({ providerId: 'prvR', status: 'ok' })],
      },
    });
  });

  it('returns a pick rewritten while the request ran as it is now, naming its new people', async () => {
    const r = rig();
    const { ask, users, entries } = seedChat(r);
    // In the group, but neither in the chat nor in the notebook the request showed.
    const xiaoxin = r.fx.member({ nickname: '小新' });
    r.respond = (req) => {
      // A batch rewrites the picked entry before the answer comes back.
      r.handle.db.transaction((tx) => {
        r.repo.rewriteEntry(
          tx,
          entries.nagoya.id,
          {
            category: 'personal',
            content: '小明和小新住在名古屋',
            aboutGroup: false,
            aboutUserIdsJson: JSON.stringify([users.xiaoming, xiaoxin]),
            aboutNamesJson: JSON.stringify({ [users.xiaoming]: '明明', [xiaoxin]: '新新' }),
            sourceMessageIdsJson: entries.nagoya.sourceMessageIdsJson,
            sourceLastMsgAt: entries.nagoya.sourceLastMsgAt,
            lastReviewedAt: entries.nagoya.lastReviewedAt,
            halfLifeFactor: entries.nagoya.halfLifeFactor,
            reviewCount: entries.nagoya.reviewCount,
          },
          NOW,
        );
      });
      expect(userTextOf(req)).not.toContain('小新');
      return { text: String(entryNumber(req, '小明住在名古屋')) };
    };
    const { turn, recalled } = turnOf(ask.seq);
    expect(await recallTool(r, turn)('小明住在哪')).toEqual({
      text: [
        '<recall>',
        '<memory date="2026-11-19" about="小明(u1)、小新(u6)">小明和小新住在名古屋</memory>',
        '</recall>',
        '记忆里的「明明」现在叫「小明」(u1)。',
        '记忆里的「新新」现在叫「小新」(u6)。',
      ].join('\n'),
      isError: false,
      memoryIds: [entries.nagoya.id],
    });
    expect(recalled).toEqual([entries.nagoya.id]);
    expect(r.repo.get(entries.nagoya.id)).toMatchObject({ lastReviewedAt: NOW, reviewCount: 1 });
  });

  it('says nothing came up for 无 and reviews nothing', async () => {
    const r = rig();
    const { ask } = seedChat(r);
    const before = r.repo.listActive(r.book);
    const { turn, recalled } = turnOf(ask.seq);
    expect(await recallTool(r, turn)('小明喜欢什么')).toEqual({
      text: '没有想起相关的事。',
      isError: false,
      memoryIds: [],
    });
    expect(recalled).toEqual([]);
    expect(r.repo.listActive(r.book)).toEqual(before);
    expect(r.logs('recall_tool').map((l) => l.detail)).toMatchObject([
      { action: 'recall_tool', picked: [], answer: '无' },
    ]);
  });

  it('refuses an empty or too long query and says so when the book is empty', async () => {
    const r = rig();
    const ask = r.fx.say(r.fx.member({ nickname: '小明' }), { at: NOW, text: '你还记得我吗' });
    const { turn } = turnOf(ask.seq);
    const recall = recallTool(r, turn);
    expect(await recall(' \n ')).toEqual({
      text: 'query 不能为空。',
      isError: true,
      memoryIds: [],
    });
    expect(await recall('问'.repeat(201))).toEqual({
      text: 'query 太长，最多 200 字。',
      isError: true,
      memoryIds: [],
    });
    expect(await recall('小明住在哪')).toEqual({
      text: '你对这个聊天还没有长期记忆。',
      isError: false,
      memoryIds: [],
    });
    expect(r.requests).toEqual([]);
    expect(r.logs()).toEqual([]);
  });

  it('fails with a failed log, alerting once per failure streak', async () => {
    const r = rig();
    const { ask } = seedChat(r);
    const { turn } = turnOf(ask.seq);
    const recall = recallTool(r, turn);
    r.respond = () => ({ text: '我想起来了，小明住在名古屋' });
    const failed = { text: '回忆失败。', isError: true, memoryIds: [] };
    expect(await recall('小明住在哪')).toEqual(failed);
    expect(await recall('小明住在哪')).toEqual(failed);
    expect(r.alertCodes()).toEqual(['MEMORY_RECALL_FAILED']);
    const [log] = r.logs('recall_tool');
    expect(log).toMatchObject({
      status: 'failed',
      turnId: 'trn_tool',
      detail: {
        action: 'recall_tool',
        query: '小明住在哪',
        picked: [],
        answer: null,
        attempts: [
          expect.objectContaining({
            providerId: 'prvR',
            status: 'bad_answer',
            answer: '我想起来了，小明住在名古屋',
          }),
        ],
      },
    });
    expect(log?.error).toEqual(expect.any(String));

    // An answered request ends the streak; the next failure alerts again.
    r.respond = () => ({ text: '无' });
    await r.clock.advanceBy(1000);
    await recall('小明住在哪');
    r.respond = () => ({ text: '想不起来' });
    await r.clock.advanceBy(1000);
    expect(await recall('小明住在哪')).toEqual(failed);
    expect(r.alertCodes()).toEqual(['MEMORY_RECALL_FAILED', 'MEMORY_RECALL_FAILED']);
    expect(r.logs('recall_tool').map((l) => l.status)).toEqual([
      'failed',
      'failed',
      'ok',
      'failed',
    ]);
  });

  it('gives the whole call recallTimeoutSec, so the next step gets only what is left', async () => {
    const r = rig({ recallProviders: ['prvR', 'prvS'] });
    const { ask } = seedChat(r);
    const slowFailure = new Promise<void>((resolve) => r.clock.setTimeout(resolve, 20_000));
    let requests = 0;
    r.respond = () => {
      requests += 1;
      return requests === 1 ? { status: 503, waitFor: slowFailure } : { hang: true };
    };
    const { turn } = turnOf(ask.seq);
    let settled = false;
    const running = recallTool(
      r,
      turn,
    )('小明住在哪').finally(() => {
      settled = true;
    });
    await r.waitForRequests(1);
    await r.clock.advanceBy(20_000);
    await r.waitForRequests(2);
    await r.clock.advanceBy(9_999);
    expect(settled).toBe(false);
    await r.clock.advanceBy(1);
    expect(await running).toEqual({ text: '回忆失败。', isError: true, memoryIds: [] });
    const [log] = r.logs('recall_tool');
    expect(log?.detail).toMatchObject({
      attempts: [
        { providerId: 'prvR', category: 'transient' },
        {
          providerId: 'prvS',
          category: 'timeout',
          error: 'one-shot deadline passed after 30000 ms',
        },
      ],
    });
    expect(r.alertCodes()).toEqual(['MEMORY_RECALL_FAILED', 'PROVIDER_REQUEST_FAILED']);
  });

  it('ends with the turn when it is aborted, writing nothing', async () => {
    const r = rig();
    const { ask } = seedChat(r);
    r.respond = () => ({ hang: true });
    const { turn } = turnOf(ask.seq);
    const controller = new AbortController();
    const running = recallTool(r, turn)('小明住在哪', controller.signal);
    await r.waitForRequests(1);
    controller.abort(new Error('turn aborted'));
    await expect(running).rejects.toThrow('turn aborted');
    expect(r.logs()).toEqual([]);
    expect(r.alertCodes()).toEqual([]);
  });
});

describe('remember', () => {
  it('writes an entry about the member from their newest message she has seen', async () => {
    const r = rig();
    const { ask, users } = seedChat(r);
    // Said after the turn's last seen row.
    r.fx.say(users.xiaoming, { at: NOW - 30_000, text: '再说一句' });
    await r.clock.advanceBy(5000);
    const { turn, recalled } = turnOf(ask.seq);
    const res = await rememberTool(
      r,
      turn,
    )({ uid: 'u1', category: '个人', text: '我下周三  生日' });
    expect(res).toEqual({ text: '记下了。', isError: false, memoryId: expect.any(String) });
    // The call stays in her context, so the turn's snapshot holds the entry.
    expect(recalled).toEqual([res.memoryId]);
    const entry = r.repo.get(res.memoryId ?? '');
    expect(entry).toMatchObject({
      status: 'active',
      category: 'personal',
      content: '小明让我记下：我下周三 生日',
      aboutGroup: false,
      aboutUserIdsJson: JSON.stringify([users.xiaoming]),
      aboutNamesJson: JSON.stringify({ [users.xiaoming]: '小明' }),
      sourceMessageIdsJson: JSON.stringify([ask.id]),
      sourceLastMsgAt: ask.createdAt,
      lastReviewedAt: ask.createdAt,
      halfLifeFactor: 1,
      reviewCount: 0,
      isKept: false,
      origin: 'remember_tool',
      createdAt: NOW + 5000,
    });
    expect(r.logs('remember')).toMatchObject([
      {
        turnId: 'trn_tool',
        status: 'ok',
        detail: { action: 'remember', memoryId: res.memoryId, sourceMessageId: ask.id },
      },
    ]);
  });

  it('refuses an unknown uid, a member who has not spoken, empty text and too long content', async () => {
    const r = rig();
    const { ask, users } = seedChat(r);
    const { turn, recalled } = turnOf(ask.seq);
    const remember = rememberTool(r, turn);
    expect(await remember({ uid: 'u99', category: '个人', text: '住在大阪' })).toEqual({
      text: '这个聊天里没有 u99。',
      isError: true,
      memoryId: null,
    });
    // 老王 is a member, but said nothing she has seen.
    r.fx.say(users.laowang, { at: NOW - 30_000, text: '我来了' });
    expect(await remember({ uid: 'u3', category: '个人', text: '住在大阪' })).toEqual({
      text: 'u3 最近没有说过话，记不下来。',
      isError: true,
      memoryId: null,
    });
    expect(await remember({ uid: 'u1', category: '个人', text: ' \n ' })).toEqual({
      text: 'text 不能为空。',
      isError: true,
      memoryId: null,
    });
    // 「小明让我记下：」 takes 7 of the 200 characters.
    expect(await remember({ uid: 'u1', category: '个人', text: '长'.repeat(194) })).toEqual({
      text: '内容太长，最多 193 字。',
      isError: true,
      memoryId: null,
    });
    expect(r.logs()).toEqual([]);
    expect(recalled).toEqual([]);
    const ok = await remember({ uid: 'u1', category: '一时', text: '长'.repeat(193) });
    expect(ok.text).toBe('记下了。');
    expect(r.repo.get(ok.memoryId ?? '')).toMatchObject({
      category: 'ephemeral_event',
      halfLifeFactor: 1,
    });
  });

  it('refuses a member who spoke only before the rows the turn delivered', async () => {
    const r = rig();
    const { ask, greeting } = seedChat(r);
    const silent = { text: 'u2 最近没有说过话，记不下来。', isError: true, memoryId: null };
    // 阿光 spoke before 小明's question, the only row the batch delivered.
    expect(
      await rememberTool(r, turnOf(ask.seq).turn)({ uid: 'u2', category: '个人', text: '不吃辣' }),
    ).toEqual(silent);
    expect(
      await rememberTool(
        r,
        turnOf(ask.seq, null).turn,
      )({ uid: 'u1', category: '个人', text: '住在大阪' }),
    ).toEqual({ ...silent, text: 'u1 最近没有说过话，记不下来。' });
    expect(r.logs()).toEqual([]);

    const ok = await rememberTool(
      r,
      turnOf(ask.seq, greeting.seq).turn,
    )({ uid: 'u2', category: '个人', text: '不吃辣' });
    expect(ok.text).toBe('记下了。');
    expect(r.repo.get(ok.memoryId ?? '')?.sourceMessageIdsJson).toBe(JSON.stringify([greeting.id]));
  });

  it('refuses an entry that has faded by the time it would be written', async () => {
    const r = rig();
    const aguang = r.fx.member({ nickname: '阿光' });
    const xiaohong = r.fx.member({ nickname: '小红' });
    // A batch can deliver old rows, such as the context of a new session.
    const old = r.fx.say(aguang, { at: NOW - 20 * DAY, text: '下周五我生日' });
    const ask = r.fx.say(xiaohong, { at: NOW - 60_000, text: '帮我记一下', signal: 'at' });
    const remember = rememberTool(r, turnOf(ask.seq, old.seq).turn);
    // 0.5^(20/7) ≈ 0.14 is below the 0.2 forget line.
    expect(await remember({ uid: 'u1', category: '一时', text: '下周五生日' })).toEqual({
      text: 'u1 最近没有说过话，记不下来。',
      isError: true,
      memoryId: null,
    });
    expect(r.logs()).toEqual([]);
    // 0.5^(20/90) ≈ 0.86.
    const ok = await remember({ uid: 'u1', category: '个人', text: '下周五生日' });
    expect(ok.text).toBe('记下了。');
    expect(r.repo.get(ok.memoryId ?? '')).toMatchObject({
      lastReviewedAt: old.createdAt,
      halfLifeFactor: 1,
    });
  });
});
