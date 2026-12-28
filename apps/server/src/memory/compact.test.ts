import { readFileSync } from 'node:fs';
import { DEFAULT_PERSONA_MEMORY_CONFIG, type RejectReason } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { memories } from '../db/schema.js';
import type { CapturedLLMRequest, FakeLLMResponsePlan } from '../test-harness/fake-llm.js';
import { shanghai } from '../test-harness/judgment-fixture.js';
import {
  MemoryRig,
  type MemoryRigOptions,
  memoryPromptOf,
  type SyntheticChat,
  seedMemoryEntries,
  seedSyntheticChat,
  shanghaiOn,
  userTextOf,
} from '../test-harness/memory-seed.js';
import {
  buildCompactInput,
  COMPACT_EXAMPLE_CONTENTS,
  type CompactInput,
  compactSystemPrompt,
  parseCompactAnswer,
} from './compact.js';
import { curveOf, forgetAt } from './forgetting.js';
import { AnswerFormatError, aboutNamesOf, type MemoryEntryRow } from './types.js';

function fixture(name: string): string {
  return readFileSync(new URL(`./__fixtures__/${name}.txt`, import.meta.url), 'utf8');
}

const rigs: MemoryRig[] = [];
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.close();
});

function rig(opts: MemoryRigOptions = {}): MemoryRig {
  const r = new MemoryRig(opts);
  rigs.push(r);
  return r;
}

function never(): never {
  throw new Error('unreachable');
}

const CFG = DEFAULT_PERSONA_MEMORY_CONFIG;
const forgetAtOf = (e: MemoryEntryRow) => forgetAt(curveOf(e, CFG), CFG.forgetClarityThreshold);

interface CapBook {
  r: MemoryRig;
  chat: SyntheticChat;
  /** The entries outside the kept one, in the order the merge request numbers them (n[0] is [1]). */
  n: MemoryEntryRow[];
  entry: (id: string) => MemoryEntryRow;
  /** Answers merge requests with `compact` and extraction requests with 无. */
  answer: (compact: (req: CapturedLLMRequest) => FakeLLMResponsePlan) => void;
}

/**
 * The synthetic chat's book with fourteen entries outside its kept one, a cap of 12 (so a target
 * of 10) and an open span whose rows are not released, so a run only compacts.
 */
function capBook(opts: MemoryRigOptions = {}): CapBook {
  const r = rig({
    ...opts,
    memoryConfig: { maxEntriesPerNotebook: 12, ...opts.memoryConfig },
  });
  const chat = seedSyntheticChat(r.fx);
  const { xiaoming, aguang } = chat.users;
  const ming = { [xiaoming]: '小明' };
  const day = (date: string, hhmm = '20:00') => shanghaiOn(date, hhmm);
  const more = seedMemoryEntries(r.handle, r.book, [
    {
      category: 'personal',
      content: '小明 2026 年 11 月搬到了大阪',
      about: ming,
      sourceAt: day('2026-11-25'),
      // Newer than 小明住在名古屋 but fades sooner.
      halfLifeFactor: 1 / 3,
      reviewCount: 2,
    },
    { category: 'personal', content: '小明养了一只橘猫', about: ming, sourceAt: day('2026-11-28') },
    { category: 'personal', content: '小明家的猫叫年糕', about: ming, sourceAt: day('2026-12-01') },
    {
      category: 'group_meme',
      content: '大家把周五晚上叫「打本夜」',
      about: 'group',
      sourceAt: day('2026-11-10'),
    },
    {
      category: 'group_meme',
      content: '每周五晚上大家一起打本',
      about: 'group',
      sourceAt: day('2026-11-20', '10:00'),
    },
    {
      category: 'bot_directive',
      content: '阿光让我叫他光哥',
      about: { [aguang]: '阿光' },
      sourceAt: day('2026-12-10'),
    },
    {
      category: 'ephemeral_event',
      content: '群里 2026-12-12 办了线上猜谜',
      about: 'group',
      sourceAt: day('2026-12-12'),
    },
    {
      category: 'ephemeral_event',
      content: '小明 2026-12-18 加班到很晚',
      about: ming,
      sourceAt: day('2026-12-18'),
    },
    {
      category: 'ephemeral_event',
      content: '小明 2026-12-19 下午去了东京',
      about: ming,
      sourceAt: day('2026-12-19', '15:00'),
    },
    {
      category: 'news',
      content: '2026-12-18 东京下了初雪',
      about: 'group',
      sourceAt: day('2026-12-18', '09:00'),
    },
    {
      category: 'news',
      content: '2026-12-19 关东有大风预警',
      about: 'group',
      sourceAt: day('2026-12-19', '09:00'),
    },
    {
      category: 'news',
      content: '2026-12-19 新干线停运了半天',
      about: 'group',
      sourceAt: day('2026-12-19', '12:00'),
    },
  ]);
  const [moved, cat, catName, friday, raid, brother, quiz, late, tokyo, snow, wind, train] = more;
  const { nagoya, meme } = chat.entries;
  const n = [
    nagoya,
    moved,
    cat,
    catName,
    friday,
    raid,
    meme,
    brother,
    quiz,
    late,
    tokyo,
    snow,
    wind,
    train,
  ].map((e) => e ?? never());
  r.repo.ensureOpenSpan(r.fx.view, r.fx.personaId, r.clock.now());
  const entry = (id: string) => r.repo.get(id) ?? never();
  const answer = (compact: (req: CapturedLLMRequest) => FakeLLMResponsePlan) => {
    r.respond = (req) => (memoryPromptOf(req) === 'compact' ? compact(req) : { text: '无' });
  };
  return { r, chat, n, entry, answer };
}

function compactRequests(r: MemoryRig): CapturedLLMRequest[] {
  return r.requests.filter((req) => memoryPromptOf(req) === 'compact');
}

function activeCapped(r: MemoryRig): MemoryEntryRow[] {
  return r.repo.listActive(r.book).filter((e) => !e.isKept);
}

describe('the merge request', () => {
  it('shows every entry but the kept ones, numbered, with the people they are about', async () => {
    const { r, chat, answer } = capBook();
    answer(() => ({ text: '无' }));
    await r.run();
    const [req] = compactRequests(r);
    if (!req) never();
    expect(req.systemPrompt).toBe(compactSystemPrompt('艾可'));
    expect(userTextOf(req)).toBe(
      [
        '<people>',
        '<person uid="u3">小明</person>',
        '<person uid="u7" old_names="老光">阿光</person>',
        '</people>',
        '<notebook>',
        '[1] 个人｜u3｜2026-11-02｜小明住在名古屋',
        '[2] 个人｜u3｜2026-11-25｜小明 2026 年 11 月搬到了大阪',
        '[3] 个人｜u3｜2026-11-28｜小明养了一只橘猫',
        '[4] 个人｜u3｜2026-12-01｜小明家的猫叫年糕',
        '[5] 群梗｜群｜2026-11-10｜大家把周五晚上叫「打本夜」',
        '[6] 群梗｜群｜2026-11-20｜每周五晚上大家一起打本',
        '[7] 群梗｜u7｜2026-11-20｜大家管老光叫「闪退王」',
        '[8] 对我｜u7｜2026-12-10｜阿光让我叫他光哥',
        '[9] 一时｜群｜2026-12-12｜群里 2026-12-12 办了线上猜谜',
        '[10] 一时｜u3｜2026-12-18｜小明 2026-12-18 加班到很晚',
        '[11] 一时｜u3｜2026-12-19｜小明 2026-12-19 下午去了东京',
        '[12] 新闻｜群｜2026-12-18｜2026-12-18 东京下了初雪',
        '[13] 新闻｜群｜2026-12-19｜2026-12-19 关东有大风预警',
        '[14] 新闻｜群｜2026-12-19｜2026-12-19 新干线停运了半天',
        '</notebook>',
      ].join('\n'),
    );
    expect(userTextOf(req)).not.toContain(chat.entries.kept.content);
  });

  it('refuses a kept or ended entry', () => {
    const { r, chat } = capBook();
    const args = { personaName: '艾可', groupId: r.book.groupId, timeZone: 'Asia/Shanghai' };
    expect(() =>
      buildCompactInput({ ...args, notebook: [chat.entries.kept], handle: r.handle }),
    ).toThrow(/not kept/);
    const ended = { ...chat.entries.nagoya, status: 'merged' };
    expect(() => buildCompactInput({ ...args, notebook: [ended], handle: r.handle })).toThrow(
      /only active/,
    );
  });
});

describe('parseCompactAnswer', () => {
  function setup(): CompactInput {
    const { r } = capBook();
    return buildCompactInput({
      personaName: '艾可',
      groupId: r.book.groupId,
      notebook: activeCapped(r),
      timeZone: 'Asia/Shanghai',
      handle: r.handle,
    });
  }
  const rules = { maxChars: 200, examples: COMPACT_EXAMPLE_CONTENTS, personaName: '艾可' };
  const VALID = '合并｜3,4｜小明养了一只叫年糕的橘猫';

  it('rejects every line that breaks the grammar or the merge rules, with its reason', () => {
    const input = setup();
    const cases: Array<[string, RejectReason]> = [
      ['改写｜1｜个人｜u3｜m4600｜小明搬到了大阪', 'unknown_op'],
      ['合并 1,2 小明搬到了大阪', 'unknown_op'],
      ['合并｜1,2', 'field_count'],
      ['合并｜1,99｜小明搬到了大阪', 'unknown_entry'],
      ['合并｜1，2｜小明搬到了大阪', 'unknown_entry'],
      ['合并｜固定,1｜小明搬到了大阪', 'unknown_entry'],
      ['合并｜1｜小明搬到了大阪', 'merge_needs_two'],
      ['合并｜1,1｜小明搬到了大阪', 'merge_needs_two'],
      ['合并｜1,2,1｜小明搬到了大阪', 'entry_reused'],
      ['合并｜7,8｜阿光被叫「闪退王」，让我叫他光哥', 'mixed_category'],
      ['合并｜9,10｜群里办猜谜那几天小明在加班', 'mixed_about'],
      ['合并｜5,7｜周五打本时大家管阿光叫「闪退王」', 'mixed_about'],
      ['合并｜12,13｜   ', 'empty_content'],
      [`合并｜12,13｜${'雪'.repeat(201)}`, 'too_long'],
      ['合并｜12,13｜大家把迟到说成「坐地铁绕地球」，谁迟到谁发红包', 'example_copied'],
      // The operator is no about person of these entries, so the word cannot be replaced.
      ['合并｜12,13｜我的主人说东京下雪又刮大风', 'owner_word'],
    ];
    for (const [line, reason] of cases) {
      const result = parseCompactAnswer(`${line}\n${VALID}`, input, rules);
      expect([line, result.rejected]).toEqual([line, [{ line: line.trim(), reason }]]);
      expect(result.merges.map((m) => m.line)).toEqual([VALID]);
    }
    // A later line naming an entry an earlier merge took.
    const reused = parseCompactAnswer(`${VALID}\n合并｜4,1｜小明的猫和他搬家`, input, rules);
    expect(reused.rejected).toEqual([
      { line: '合并｜4,1｜小明的猫和他搬家', reason: 'entry_reused' },
    ]);
  });

  it('reads 无, a preamble line and the hand-written merge answer', () => {
    const input = setup();
    expect(parseCompactAnswer(' 无\n', input, rules)).toEqual({ merges: [], rejected: [] });
    const preamble = parseCompactAnswer(fixture('compact-glm-preamble'), input, rules);
    expect(preamble.merges.map((m) => m.content)).toEqual(['小明养了一只叫年糕的橘猫']);
    expect(preamble.rejected.map((x) => x.reason)).toEqual(['unknown_op']);
    const cap = parseCompactAnswer(fixture('compact-cap'), input, rules);
    expect(cap.merges.map((m) => m.entryIds.length)).toEqual([2, 2, 2]);
    expect(cap.rejected.map((x) => x.reason)).toEqual([
      'entry_reused',
      'mixed_category',
      'mixed_about',
    ]);
  });

  it('throws AnswerFormatError when no line is a merge', () => {
    const input = setup();
    expect(() => parseCompactAnswer('好的，我看过了', input, rules)).toThrow(AnswerFormatError);
    expect(() => parseCompactAnswer('合并｜7,8｜阿光的事', input, rules)).toThrow(
      AnswerFormatError,
    );
    expect(() => parseCompactAnswer('', input, rules)).toThrow(AnswerFormatError);
  });
});

describe('cap compaction', () => {
  it('merges, keeps the most durable curve, and trims to the target by earliest forgetAt', async () => {
    const { r, chat, n, entry, answer } = capBook();
    answer(() => ({ text: fixture('compact-cap') }));
    const report = await r.run();
    expect(report.stoppedBy).toBe('done');
    expect(r.prompts()).toEqual(['compact']);
    const [done] = report.compactions;
    if (!done) never();
    const ids = (...numbers: number[]) => numbers.map((i) => n[i - 1]?.id ?? never());
    expect(done).toMatchObject({
      before: 14,
      target: 10,
      failed: false,
      trimmed: ids(12),
      rejected: [
        { line: '合并｜6,7｜周五打本时大家管阿光叫「闪退王」', reason: 'entry_reused' },
        { line: '合并｜7,8｜大家管阿光叫「闪退王」，他让我叫他光哥', reason: 'mixed_category' },
        { line: '合并｜9,10｜群里办猜谜那几天小明在加班', reason: 'mixed_about' },
      ],
      answer: fixture('compact-cap').trim(),
      attempts: [{ providerId: 'prvA', status: 'ok' }],
    });
    expect(done.merged.map((m) => m.from)).toEqual([ids(1, 2), ids(3, 4), ids(5, 6)]);

    // The older part lasts longer; a cap merge is no mention, so its curve is not extended.
    const nagoya = n[0] ?? never();
    const moved = n[1] ?? never();
    expect(forgetAtOf(nagoya)).toBeGreaterThan(forgetAtOf(moved));
    const [first, , third] = done.merged;
    const merged = entry(first?.into ?? never());
    expect(merged).toMatchObject({
      category: 'personal',
      content: '小明以前住在名古屋，2026 年 11 月搬到了大阪',
      aboutGroup: false,
      lastReviewedAt: nagoya.lastReviewedAt,
      halfLifeFactor: nagoya.halfLifeFactor,
      sourceLastMsgAt: moved.sourceLastMsgAt,
      reviewCount: 2,
      origin: 'extracted',
      isKept: false,
      status: 'active',
      createdAt: r.clock.now(),
    });
    expect(aboutNamesOf(merged)).toEqual({ [chat.users.xiaoming]: '小明' });
    expect(entry(third?.into ?? never())).toMatchObject({
      category: 'group_meme',
      aboutGroup: true,
    });
    for (const part of ids(1, 2, 3, 4, 5, 6)) {
      expect(entry(part)).toMatchObject({ status: 'merged', endReason: 'merged' });
    }
    expect(entry(ids(1)[0] ?? never()).mergedIntoId).toBe(first?.into);
    expect(entry(ids(12)[0] ?? never())).toMatchObject({
      status: 'forgotten',
      endReason: 'trimmed',
      endedAt: r.clock.now(),
    });
    expect(activeCapped(r)).toHaveLength(10);

    expect(r.logs('compact')).toMatchObject([
      {
        status: 'ok',
        entityId: r.fx.entityId,
        modelUsed: 'prvA/m1',
        detail: {
          before: 14,
          target: 10,
          answer: fixture('compact-cap').trim(),
          merged: done.merged,
          rejected: done.rejected,
          attempts: [{ status: 'ok' }],
        },
      },
    ]);
    expect(r.logs('trim')).toMatchObject([{ detail: { removed: ids(12), reason: 'over_target' } }]);
    // Every part and result reaches its entry's log list.
    const partLogs = r.repo.listLogs({ key: r.book, memoryId: ids(2)[0], limit: 10 }).items;
    expect(partLogs.map((l) => l.action)).toEqual(['compact']);

    // Within the cap, a run compacts nothing.
    expect((await r.run()).compactions).toEqual([]);
    expect(r.requests).toHaveLength(1);
  });

  it('neither merges nor trims an entry pinned, edited or deleted during the request', async () => {
    const { r, n, entry, answer } = capBook();
    const [nagoya, , , , , , , , , , , snow, wind, train] = n;
    if (!nagoya || !snow || !wind || !train) never();
    const set = (id: string, change: Partial<MemoryEntryRow>) =>
      r.handle.db.update(memories).set(change).where(eq(memories.id, id)).run();
    const text = [
      '合并｜1,2｜小明以前住在名古屋，2026 年 11 月搬到了大阪',
      '合并｜12,13｜2026-12-18 东京下了初雪，第二天关东有大风预警',
      '合并｜3,4｜小明养了一只叫年糕的橘猫',
    ].join('\n');
    answer(() => {
      set(snow.id, { isKept: true, origin: 'owner' });
      set(nagoya.id, { content: '小明住在名古屋市' });
      set(train.id, { status: 'deleted', endReason: 'owner_delete', endedAt: r.clock.now() });
      return { text };
    });
    const [done] = (await r.run()).compactions;
    expect(done?.rejected).toEqual([
      { line: '合并｜1,2｜小明以前住在名古屋，2026 年 11 月搬到了大阪', reason: 'entry_changed' },
      {
        line: '合并｜12,13｜2026-12-18 东京下了初雪，第二天关东有大风预警',
        reason: 'entry_changed',
      },
    ]);
    expect(done?.merged).toHaveLength(1);
    // The pinned entry forgets soonest, but only the entries outside the kept ones are trimmed.
    expect(done?.trimmed).toEqual([wind.id]);
    expect(entry(snow.id)).toMatchObject({ status: 'active', isKept: true });
    expect(entry(nagoya.id)).toMatchObject({ status: 'active', content: '小明住在名古屋市' });
    expect(entry(train.id)).toMatchObject({ status: 'deleted', endReason: 'owner_delete' });
    expect(activeCapped(r)).toHaveLength(10);
  });

  it('trims only down to the cap when the merge request fails, with a failed log and an alert', async () => {
    const plans: Array<[string, (req: CapturedLLMRequest) => FakeLLMResponsePlan, object[]]> = [
      [
        'service',
        () => ({ status: 503 }),
        [
          { providerId: 'prvA', status: 'error', category: 'transient' },
          { providerId: 'prvB', status: 'error', category: 'transient' },
        ],
      ],
      [
        'unusable',
        (req) => ({ text: req.providerId === 'prvA' ? '好的，我看过了' : '1 和 2 可以合并' }),
        [
          { providerId: 'prvA', status: 'bad_answer', answer: '好的，我看过了' },
          { providerId: 'prvB', status: 'bad_answer', answer: '1 和 2 可以合并' },
        ],
      ],
    ];
    for (const [name, plan, attempts] of plans) {
      const { r, n, entry, answer } = capBook({ extractProviders: ['prvA', 'prvB'] });
      answer(plan);
      const report = await r.run();
      const ids = [n[11], n[12]].map((e) => e?.id ?? never());
      expect([name, report.compactions]).toEqual([
        name,
        [
          {
            before: 14,
            target: 10,
            merged: [],
            trimmed: ids,
            rejected: [],
            failed: true,
            answer: null,
            attempts: attempts.map((a) => expect.objectContaining(a)),
          },
        ],
      ]);
      for (const id of ids) expect(entry(id)).toMatchObject({ endReason: 'trimmed' });
      expect(activeCapped(r)).toHaveLength(12);
      expect(r.logs('compact')).toMatchObject([
        {
          status: 'failed',
          detail: { before: 14, target: 10, answer: null, merged: [], rejected: [], attempts },
        },
      ]);
      expect(r.logs('compact')[0]?.error).toBeTruthy();
      expect(r.logs('trim')).toMatchObject([{ detail: { removed: ids, reason: 'merge_failed' } }]);
      // The key pool raises its own notice for the service.
      const memoryAlerts = r.alerts.list().filter((a) => a.code.startsWith('MEMORY_'));
      expect(memoryAlerts.map((a) => [a.code, a.title])).toEqual([
        ['MEMORY_COMPACT_FAILED', '记忆本超过上限，合并失败，只删到了上限'],
      ]);
    }
  });

  it('alerts a failure streak once, and the next answered merge request ends the streak', async () => {
    const { r, answer } = capBook();
    let added = 0;
    // Puts the book over its cap again, the way an applied batch does.
    const add = (count: number) =>
      seedMemoryEntries(
        r.handle,
        r.book,
        Array.from({ length: count }, () => {
          added += 1;
          return {
            category: 'news' as const,
            content: `第${added}条新闻`,
            about: 'group' as const,
            sourceAt: r.clock.now(),
          };
        }),
      );
    const compact = async () => {
      r.service.requestRun(r.book);
      await r.service.whenIdle();
      // Keeps the logs of successive compactions in order.
      await r.clock.advanceBy(60_000);
    };
    const failedAlerts = () =>
      r.alerts.list().filter((a) => a.code === 'MEMORY_COMPACT_FAILED').length;

    answer(() => ({ text: '好的，我看过了' }));
    await compact();
    add(1);
    await compact();
    expect(activeCapped(r)).toHaveLength(12);
    expect(failedAlerts()).toBe(1);

    answer(() => ({ text: '无' }));
    add(1);
    await compact();
    expect(activeCapped(r)).toHaveLength(10);
    expect(failedAlerts()).toBe(1);

    answer(() => ({ text: '好的，我看过了' }));
    add(3);
    await compact();
    expect(r.logs('compact').map((l) => l.status)).toEqual(['failed', 'failed', 'ok', 'failed']);
    expect(failedAlerts()).toBe(2);
  });

  it('compacts a book within its cap only when forced', async () => {
    const r = rig({ memoryConfig: { maxEntriesPerNotebook: 12 } });
    seedMemoryEntries(
      r.handle,
      r.book,
      Array.from({ length: 11 }, (_, i) => ({
        category: 'group_meme' as const,
        content: `第${i + 1}个梗`,
        about: 'group' as const,
        sourceAt: shanghai('08:00') + i * 60_000,
      })),
    );
    r.repo.ensureOpenSpan(r.fx.view, r.fx.personaId, r.clock.now());
    expect((await r.run()).compactions).toEqual([]);
    expect(r.requests).toEqual([]);
    const forced = await r.run({ forceCompact: true });
    expect(r.prompts()).toEqual(['compact']);
    // At or below the target nothing is trimmed; above it the forced compaction trims to it.
    expect(forced.compactions).toMatchObject([
      { before: 11, target: 10, merged: [], failed: false },
    ]);
    expect(forced.compactions[0]?.trimmed).toHaveLength(1);
  });

  it('waits when no span of the book has an entity with an extraction model', async () => {
    const { r } = capBook({ extractProviders: [] });
    const report = await r.run();
    expect(report.compactions).toEqual([]);
    expect(r.requests).toEqual([]);
    expect(activeCapped(r)).toHaveLength(14);
    expect(r.alertCodes()).toEqual(['MEMORY_EXTRACT_UNCONFIGURED']);
  });
});

describe('cap compaction during a run', () => {
  it('compacts a book that went over its cap before the next batch is read', async () => {
    const r = rig({
      memoryConfig: { maxEntriesPerNotebook: 10, extractBatchSize: 3 },
    });
    const a = r.fx.member({ nickname: '甲' });
    seedMemoryEntries(
      r.handle,
      r.book,
      Array.from({ length: 10 }, (_, i) => ({
        category: 'group_meme' as const,
        content: `第${i + 1}个梗`,
        about: 'group' as const,
        sourceAt: shanghai('08:00') + i * 60_000,
      })),
    );
    r.chat([a], 6, shanghai('09:00'));
    r.release(6);
    let extractions = 0;
    r.respond = (req) => {
      if (memoryPromptOf(req) === 'compact') return { text: '无' };
      extractions += 1;
      return { text: extractions === 1 ? '新增｜个人｜u1｜m2｜甲在学吉他' : '无' };
    };
    const report = await r.run();
    expect(r.prompts()).toEqual(['extract', 'compact', 'extract']);
    // floor(10 × 5/6) = 8: three of the eleven go, the ones that forget soonest.
    expect(report.compactions).toMatchObject([{ before: 11, target: 8, merged: [] }]);
    const trimmed = report.compactions[0]?.trimmed ?? never();
    expect(trimmed.map((id) => r.repo.get(id)?.content)).toEqual(['第1个梗', '第2个梗', '第3个梗']);
    const second = userTextOf(r.requests[2] ?? never());
    expect(second.match(/^\[\d+\] /gm)).toHaveLength(8);
    expect(report.batches.map((b) => b.status)).toEqual(['applied', 'nothing']);
  });
});

describe('owner entries', () => {
  it('stay outside the merge request, the trim and the count', async () => {
    const { r, chat, n, answer } = capBook();
    const [news, note] = seedMemoryEntries(r.handle, r.book, [
      // Kept, and the first to go if it were counted: its curve forgets soonest of the book.
      {
        category: 'news',
        content: '置顶的新闻',
        about: 'group',
        sourceAt: shanghaiOn('2026-12-10', '08:00'),
        isKept: true,
      },
      {
        category: 'personal',
        content: '主人写下的事',
        about: 'group',
        sourceAt: shanghai('08:00'),
        isKept: true,
      },
    ]);
    if (!news || !note) never();
    expect(n.every((e) => forgetAtOf(e) > forgetAtOf(news))).toBe(true);
    // Twelve entries outside the kept ones: at the cap, which the three kept ones do not push over.
    for (const e of [n[0], n[1]]) {
      r.handle.db
        .update(memories)
        .set({ status: 'deleted', endReason: 'model_delete', endedAt: r.clock.now() })
        .where(eq(memories.id, e?.id ?? never()))
        .run();
    }
    answer(() => ({ text: '无' }));
    expect((await r.run()).compactions).toEqual([]);
    expect(r.requests).toEqual([]);

    seedMemoryEntries(r.handle, r.book, [
      { category: 'news', content: '又一条新闻', about: 'group', sourceAt: shanghai('08:00') },
    ]);
    const [done] = (await r.run()).compactions;
    expect(done).toMatchObject({ before: 13, target: 10 });
    expect(done?.trimmed).toHaveLength(3);
    const keptIds = [chat.entries.kept.id, news.id, note.id];
    for (const id of keptIds) expect(done?.trimmed).not.toContain(id);
    expect(
      r.repo
        .listActive(r.book)
        .filter((e) => e.isKept)
        .map((e) => e.id)
        .sort(),
    ).toEqual([...keptIds].sort());
    const text = userTextOf(compactRequests(r)[0] ?? never());
    expect(text).not.toContain('[固定]');
    for (const content of [chat.entries.kept.content, '置顶的新闻', '主人写下的事']) {
      expect(text).not.toContain(content);
    }
  });

  it('are shown to extraction as [固定] with no number, and a rewrite naming one is rejected', async () => {
    const r = rig();
    const chat = seedSyntheticChat(r.fx);
    const answer = fixture('extract-kept-rewrite').trim();
    r.respond = () => ({ text: answer });
    r.release(4605);
    const report = await r.run();
    const text = userTextOf(r.requests[0] ?? never());
    expect(text).toContain('\n[固定] 对我｜u1｜2026-10-01｜阿澄是我的主人，我叫她阿澄姐\n');
    expect(report.batches).toMatchObject([
      {
        status: 'applied',
        applied: [{ op: 'add', content: '阿澄的生日是 12 月 23 日' }],
        rejected: [
          {
            line: '改写｜固定｜对我｜u1｜m4603｜阿澄让我叫她阿澄，不要再叫姐',
            reason: 'unknown_entry',
          },
        ],
      },
    ]);
    expect(r.repo.get(chat.entries.kept.id)).toEqual(chat.entries.kept);
  });
});
