import crypto from 'node:crypto';
import fs, { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import pino from 'pino';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { SecretCipher } from '../config/crypto.js';
import { AlertRepository } from '../db/alerts.js';
import { openExistingDatabase } from '../db/database.js';
import { mediaLinks, memories, memoryLogs, usageLedger } from '../db/schema.js';
import { OneShotLlm } from '../pi/one-shot.js';
import { KeyPool } from '../providers/key-pool.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { DEFAULT_SETTINGS } from '../settings/runtime-settings.js';
import { createFakeDecisionClient, noulAnswer } from '../test-harness/fake-decision.js';
import {
  type CapturedLLMRequest,
  createFakeLLMProvider,
  type FakeLLMResponsePlan,
} from '../test-harness/fake-llm.js';
import { shanghai } from '../test-harness/judgment-fixture.js';
import {
  blockSeqs,
  describedPicture,
  MemoryRig,
  type MemoryRigOptions,
  memoryPromptOf,
  seedMemoryEntries,
  seedSyntheticChat,
  shanghaiOn,
  userTextOf,
} from '../test-harness/memory-seed.js';
import {
  type DryrunOptions,
  type DryrunReport,
  dryrunJsonLines,
  formatDryrunReport,
  runMemoryDryrun,
} from './dryrun.js';

const silent = pino({ level: 'silent' });
const T0 = shanghai('08:00');

function fixture(name: string): string {
  return readFileSync(new URL(`../memory/__fixtures__/${name}.txt`, import.meta.url), 'utf8');
}

function never(): never {
  throw new Error('unreachable');
}

/**
 * A memory book in a database file, as the live server keeps it: the rig stays open on it while
 * the dry run reads it. The fixture model group extracts with prvA; prvB is another provider.
 */
class Scene {
  readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-dryrun-test-'));
  readonly sourcePath = path.join(this.dir, 'source.db');
  readonly rig: MemoryRig;
  readonly decision = createFakeDecisionClient({
    rules: [{ match: 'memory.gate', answer: noulAnswer(0.9) }],
  });
  /** Every request the dry run's fake providers got, in order. */
  readonly requests: CapturedLLMRequest[] = [];
  respond: (req: CapturedLLMRequest) => FakeLLMResponsePlan = () => ({ text: '无' });
  private clones = 0;

  constructor(opts: MemoryRigOptions = {}) {
    this.rig = new MemoryRig({
      ...opts,
      fixture: { ...opts.fixture, dbPath: this.sourcePath },
      extractProviders: ['prvA'],
      recallProviders: ['prvB'],
    });
  }

  get book() {
    return this.rig.book;
  }

  options(o: Partial<DryrunOptions> = {}): DryrunOptions {
    this.clones += 1;
    return {
      sourcePath: this.sourcePath,
      clonePath: path.join(this.dir, `clone-${this.clones}.db`),
      logger: silent,
      groupId: this.book.groupId,
      personaId: this.book.personaId,
      maxBatches: null,
      gate: true,
      compact: false,
      steps: null,
      keepDb: false,
      memoryTuning: this.rig.memoryTuning,
      now: () => this.rig.clock.now(),
      models: (clone, clock) => {
        const answer = (req: CapturedLLMRequest) => {
          this.requests.push(req);
          return this.respond(req);
        };
        const alerts = new AlertRepository(clone);
        return {
          oneShot: new OneShotLlm({
            handle: clone,
            keyPool: new KeyPool(clone, new SecretCipher(crypto.randomBytes(32)), clock),
            alerts,
            clock,
            logger: silent,
            extraProviderRegistrations: ['prvA', 'prvB'].map(
              (providerId) =>
                createFakeLLMProvider({
                  providerId,
                  modelId: 'm1',
                  script: Array.from({ length: 100 }, () => answer),
                }).registration,
            ),
          }),
          decision: this.decision.client,
        };
      },
      ...o,
    };
  }

  extractRequests(): CapturedLLMRequest[] {
    return this.requests.filter((r) => memoryPromptOf(r) === 'extract');
  }

  /** The open span with its cursor at `seq`, as if everything up to it was already read. */
  readTo(seq: number): void {
    const { repo, clock, fx } = this.rig;
    const span = this.rig.release(seq);
    this.rig.handle.db.transaction((tx) =>
      repo.advanceCursor(tx, span.id, span.extractedToSeq, seq, clock.now()),
    );
    expect(repo.getOpenSpan(fx.view)?.extractedToSeq).toBe(seq);
  }

  async close(): Promise<void> {
    await this.rig.close();
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

const scenes: Scene[] = [];
afterEach(async () => {
  for (const s of scenes.splice(0)) await s.close();
});

function scene(opts: MemoryRigOptions = {}): Scene {
  const s = new Scene(opts);
  scenes.push(s);
  return s;
}

/** Size and modification time of a file, and its bytes; null when it does not exist. */
function fileState(file: string) {
  if (!fs.existsSync(file)) return null;
  const stat = fs.statSync(file);
  return { size: stat.size, mtimeMs: stat.mtimeMs, sha: hash(fs.readFileSync(file)) };
}

function hash(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

const ANSWER = `${fixture('extract-well-formed').trim()}\n${
  fixture('extract-example-copy').split('\n')[1] ?? never()
}`;

/** The synthetic chat, read up to m4598: the next batch is m4600–m4604 with m4605 kept back. */
function syntheticScene(o: MemoryRigOptions = {}) {
  const s = scene({ ...o, memoryConfig: { keepRecentUnextracted: 1, ...o.memoryConfig } });
  const chat = seedSyntheticChat(s.rig.fx);
  s.readTo(4598);
  s.respond = (req) => ({ text: memoryPromptOf(req) === 'extract' ? ANSWER : '无' });
  return { s, chat };
}

describe('runMemoryDryrun', () => {
  it('reports batches, gate values, applied ops and rejected lines, and never writes the source', async () => {
    const { s, chat } = syntheticScene();
    const files = [s.sourcePath, `${s.sourcePath}-wal`];
    const before = files.map(fileState);
    const spanBefore = s.rig.span();
    const options = s.options();

    const report = await runMemoryDryrun(options);

    expect(files.map(fileState)).toEqual(before);
    expect(s.rig.span()).toEqual(spanBefore);
    expect(s.rig.repo.listActive(s.book)).toEqual(
      expect.arrayContaining(Object.values(chat.entries)),
    );
    expect(s.rig.repo.listActive(s.book)).toHaveLength(3);
    expect(s.rig.handle.db.select().from(memoryLogs).all()).toEqual([]);
    expect(s.rig.handle.db.select().from(usageLedger).all()).toEqual([]);
    for (const suffix of ['', '-wal', '-shm']) {
      expect(fs.existsSync(`${options.clonePath}${suffix}`)).toBe(false);
    }

    const span = s.rig.span();
    const birthday = report.batches[0]?.ops[1]?.memoryId ?? never();
    expect(report).toEqual<DryrunReport>({
      book: { ...s.book, personaName: '艾可' },
      stoppedBy: 'done',
      batches: [
        {
          spanId: span.id,
          fromSeq: 4600,
          toSeq: 4604,
          status: 'applied',
          gate: 0.9,
          answer: ANSWER,
          ops: [
            {
              op: 'rewrite',
              memoryId: chat.entries.nagoya.id,
              before: '小明住在名古屋',
              after: '小明 2026 年 11 月从名古屋搬到了大阪',
              ownerWordReplaced: false,
            },
            {
              op: 'add',
              memoryId: birthday,
              after: '阿澄的生日是 12 月 23 日',
              ownerWordReplaced: false,
            },
          ],
          rejected: [
            { line: '新增｜个人｜u3｜m4600｜阿杰在大阪读大学，学建筑', reason: 'example_copied' },
          ],
          attempts: [expect.objectContaining({ providerId: 'prvA', status: 'ok' })],
          error: null,
        },
      ],
      compactions: [],
      idleSpans: [],
      diff: {
        added: [
          {
            memoryId: birthday,
            category: 'personal',
            content: '阿澄的生日是 12 月 23 日',
            state: 'active',
          },
        ],
        rewritten: [
          {
            memoryId: chat.entries.nagoya.id,
            category: 'personal',
            before: '小明住在名古屋',
            after: '小明 2026 年 11 月从名古屋搬到了大阪',
            state: 'active',
          },
        ],
        merged: [],
        deleted: [],
        forgotten: [],
        trimmed: [],
      },
      alerts: [],
    });
    // The batch was read with m4598 before it and m4605 after it, as production reads it.
    const text = userTextOf(s.extractRequests()[0] ?? never());
    expect(blockSeqs(text, 'before')).toEqual([4598]);
    expect(blockSeqs(text, 'after')).toEqual([4605]);

    const printed = formatDryrunReport(report);
    for (const line of [
      '艾可在群',
      '第 1 批 m4600–m4604：已整理，值得记 0.90',
      '    改写｜1｜个人｜u3｜m4600｜小明 2026 年 11 月从名古屋搬到了大阪',
      '  改写 小明住在名古屋 → 小明 2026 年 11 月从名古屋搬到了大阪',
      '  新增 阿澄的生日是 12 月 23 日',
      '  未收（照抄了示例）：新增｜个人｜u3｜m4600｜阿杰在大阪读大学，学建筑',
      '记忆本变化：新增 1 条，改写 1 条，合并成 0 条，删除 0 条，遗忘 0 条，删减 0 条',
      '  新增 [个人] 阿澄的生日是 12 月 23 日',
      '结束：能整理的都整理完了',
    ]) {
      expect(printed).toContain(line);
    }
    const lines = dryrunJsonLines(report).map((l) => JSON.parse(l) as { kind: string });
    expect(lines.map((l) => l.kind)).toEqual(['batch', 'book']);
    expect(lines[0]).toMatchObject({ kind: 'batch', batch: 1, status: 'applied', gate: 0.9 });
    expect(lines[1]).toMatchObject({ kind: 'book', stoppedBy: 'done', diff: report.diff });
  });

  it('reports what the run deleted and forgot', async () => {
    // By May the meme of 2026-11-20 has faded and 小明住在名古屋 has not.
    const { s, chat } = syntheticScene({ now: shanghaiOn('2027-05-01', '21:30') });
    // The run would otherwise skip rows this old.
    const settings = vi.spyOn(AppSettingsService.prototype, 'get').mockReturnValue({
      ...DEFAULT_SETTINGS,
      memory: { ...DEFAULT_SETTINGS.memory, extractMaxAgeDays: 0 },
    });
    onTestFinished(() => settings.mockRestore());
    s.respond = () => ({ text: '删除｜1｜m4600' });
    const report = await runMemoryDryrun(s.options());
    expect(report.batches).toMatchObject([
      {
        status: 'applied',
        ops: [{ op: 'delete', memoryId: chat.entries.nagoya.id, before: '小明住在名古屋' }],
      },
    ]);
    expect(report.diff).toMatchObject({
      added: [],
      rewritten: [],
      deleted: [
        { memoryId: chat.entries.nagoya.id, content: '小明住在名古屋', state: 'model_delete' },
      ],
      forgotten: [
        { memoryId: chat.entries.meme.id, content: '大家管老光叫「闪退王」', state: 'faded' },
      ],
    });
    const printed = formatDryrunReport(report);
    expect(printed).toContain('\n  删除 小明住在名古屋\n');
    expect(printed).toContain('\n  删除 [个人] 小明住在名古屋\n');
    expect(printed).toContain('\n  遗忘 [群梗] 大家管老光叫「闪退王」\n');
    expect(s.rig.repo.listActive(s.book)).toHaveLength(3);
  });

  it('holds a batch back below the gate, and asks no gate with gate off', async () => {
    const { s } = syntheticScene();
    s.decision.rules.unshift({ match: 'memory.gate', answer: noulAnswer(0.1) });
    const gated = await runMemoryDryrun(s.options());
    expect(gated.batches).toMatchObject([{ status: 'gated_out', gate: 0.1, answer: null }]);
    expect(s.requests).toEqual([]);
    expect(formatDryrunReport(gated)).toContain(
      '第 1 批 m4600–m4604：没过值得记的门槛，值得记 0.10',
    );

    const asked = s.decision.requests.length;
    const ungated = await runMemoryDryrun(s.options({ gate: false }));
    expect(ungated.batches).toMatchObject([{ status: 'applied', gate: null }]);
    expect(s.decision.requests).toHaveLength(asked);
    expect(s.extractRequests()).toHaveLength(1);
    expect(formatDryrunReport(ungated)).toContain('第 1 批 m4600–m4604：已整理\n');
  });

  it('sends at most the batches asked for, as many as production by default', async () => {
    const s = scene();
    const a = s.rig.fx.member({ nickname: '甲' });
    s.rig.chat([a], 450, T0);
    s.rig.repo.ensureOpenSpan(s.rig.fx.view, s.book.personaId, s.rig.clock.now());

    const byDefault = await runMemoryDryrun(s.options());
    expect(byDefault.batches.map((b) => [b.fromSeq, b.toSeq])).toEqual([
      [1, 100],
      [101, 200],
      [201, 300],
    ]);
    expect(byDefault.stoppedBy).toBe('limit');
    expect(formatDryrunReport(byDefault)).toContain('结束：到了批数上限，还有没整理的');

    const one = await runMemoryDryrun(s.options({ maxBatches: 1 }));
    expect(one.batches.map((b) => [b.fromSeq, b.toSeq])).toEqual([[1, 100]]);
    const five = await runMemoryDryrun(s.options({ maxBatches: 5 }));
    expect(five.batches.at(-1)).toMatchObject({ fromSeq: 301, toSeq: 400 });
    expect(five.stoppedBy).toBe('done');
    // Each run starts from the source, which no run moved.
    expect(s.rig.span().extractedToSeq).toBe(0);
  });

  it('previews a forced merge of a book within its cap', async () => {
    const s = scene();
    const xiaoming = s.rig.fx.member({ nickname: '小明' });
    const day = (d: string) => shanghaiOn(d, '20:00');
    const [nagoya, cat, name, meme] = seedMemoryEntries(s.rig.handle, s.book, [
      {
        category: 'personal',
        content: '小明住在名古屋',
        about: { [xiaoming]: '小明' },
        sourceAt: day('2026-11-02'),
      },
      {
        category: 'personal',
        content: '小明养了一只橘猫',
        about: { [xiaoming]: '小明' },
        sourceAt: day('2026-11-10'),
      },
      {
        category: 'personal',
        content: '小明的猫叫年糕',
        about: { [xiaoming]: '小明' },
        sourceAt: day('2026-11-12'),
      },
      {
        category: 'group_meme',
        content: '每周五晚上大家一起打本',
        about: 'group',
        sourceAt: day('2026-11-20'),
      },
    ]);
    if (!nagoya || !cat || !name || !meme) never();
    s.rig.repo.ensureOpenSpan(s.rig.fx.view, s.book.personaId, s.rig.clock.now());
    const answer = '合并｜2,3｜小明养了一只叫年糕的橘猫\n合并｜1,4｜小明住在名古屋，每周五打本';
    s.respond = (req) => ({ text: memoryPromptOf(req) === 'compact' ? answer : '无' });

    expect(await runMemoryDryrun(s.options({ maxBatches: 0 }))).toMatchObject({
      compactions: [],
      diff: { merged: [] },
    });
    expect(s.requests).toEqual([]);

    const report = await runMemoryDryrun(s.options({ maxBatches: 0, compact: true }));
    expect(s.requests.map(memoryPromptOf)).toEqual(['compact']);
    const into = report.compactions[0]?.merged[0]?.memoryId ?? never();
    expect(report.compactions).toEqual([
      {
        before: 4,
        target: 250,
        failed: false,
        answer,
        merged: [
          {
            memoryId: into,
            from: [
              { memoryId: cat.id, content: '小明养了一只橘猫' },
              { memoryId: name.id, content: '小明的猫叫年糕' },
            ],
          },
        ],
        trimmed: [],
        rejected: [{ line: '合并｜1,4｜小明住在名古屋，每周五打本', reason: 'mixed_category' }],
        attempts: [expect.objectContaining({ providerId: 'prvA', status: 'ok' })],
      },
    ]);
    expect(report.diff.merged).toEqual([
      {
        memoryId: into,
        category: 'personal',
        content: '小明养了一只叫年糕的橘猫',
        state: 'active',
        from: [
          { memoryId: cat.id, content: '小明养了一只橘猫' },
          { memoryId: name.id, content: '小明的猫叫年糕' },
        ],
      },
    ]);
    const printed = formatDryrunReport(report);
    expect(printed).toContain('合并压缩：4 条，目标 250 条；合并 1 组，删减 0 条');
    expect(printed).toContain(
      '  合并 [个人] 小明养了一只叫年糕的橘猫 ← 小明养了一只橘猫 ＋ 小明的猫叫年糕',
    );
    expect(printed).toContain('  未收（分类不同不能合并）：合并｜1,4｜小明住在名古屋，每周五打本');
    // The live book keeps both entries.
    expect(
      s.rig.repo
        .listActive(s.book)
        .map((e) => e.id)
        .sort(),
    ).toEqual([nagoya.id, cat.id, name.id, meme.id].sort());
  });

  it('sends extraction and merges to the --model step instead of the group steps', async () => {
    const { s } = syntheticScene();
    const report = await runMemoryDryrun(
      s.options({ steps: [{ providerId: 'prvB', modelId: 'm1' }], compact: true }),
    );
    expect(s.requests.map((r) => [memoryPromptOf(r), r.providerId])).toEqual([
      ['extract', 'prvB'],
      ['compact', 'prvB'],
    ]);
    expect(report.batches[0]?.attempts).toEqual([
      expect.objectContaining({ providerId: 'prvB', status: 'ok' }),
    ]);
    expect(report.compactions[0]?.attempts).toEqual([
      expect.objectContaining({ providerId: 'prvB', status: 'ok' }),
    ]);

    s.requests.length = 0;
    await runMemoryDryrun(s.options());
    expect(s.requests.map((r) => r.providerId)).toEqual(['prvA']);
  });

  it('sends the batch at the cursor as a first attempt, whatever the live retry state', async () => {
    const { s } = syntheticScene({ settings: { maxFailuresPerBatch: 3 } });
    const { repo, clock } = s.rig;
    // The live model has failed this batch twice, and the server waits ten minutes to retry it.
    const live = {
      batchFailures: 2,
      failureStreak: 1,
      nextAttemptAt: clock.now() + 600_000,
      lastError: 'rate limited',
    };
    repo.setRunState(null, s.rig.span().id, live, clock.now());

    s.respond = () => ({ text: '好的，我记住了' });
    const unusable = await runMemoryDryrun(s.options());
    expect(unusable.stoppedBy).toBe('waiting');
    expect(unusable.batches).toMatchObject([
      { fromSeq: 4600, toSeq: 4604, status: 'batch_failed' },
    ]);
    expect(formatDryrunReport(unusable)).toContain('第 1 批 m4600–m4604：这批失败了，稍后重试');

    s.respond = () => ({ status: 429, errorMessage: 'rate limited' });
    const failing = await runMemoryDryrun(s.options());
    expect(failing.stoppedBy).toBe('failed');
    expect(failing.batches).toMatchObject([{ fromSeq: 4600, toSeq: 4604, status: 'failed' }]);
    expect(failing.alerts).toContainEqual({
      code: 'MEMORY_EXTRACTION_FAILED',
      title: '记忆整理失败，稍后会重试',
    });
    expect(s.extractRequests()).toHaveLength(2);
    expect(s.rig.span()).toMatchObject(live);
  });

  it('keeps the clone with keepDb', async () => {
    const { s } = syntheticScene();
    const options = s.options({ keepDb: true });
    await runMemoryDryrun(options);
    const clone = openExistingDatabase(options.clonePath, { readonly: true });
    try {
      const contents = clone.db
        .select({ content: memories.content })
        .from(memories)
        .where(and(eq(memories.groupId, s.book.groupId), eq(memories.status, 'active')))
        .all()
        .map((e) => e.content)
        .sort();
      expect(contents).toEqual(
        [
          '小明 2026 年 11 月从名古屋搬到了大阪',
          '大家管老光叫「闪退王」',
          '阿澄的生日是 12 月 23 日',
          '阿澄是我的主人，我叫她阿澄姐',
        ].sort(),
      );
      expect(
        clone.db
          .select()
          .from(memoryLogs)
          .all()
          .map((l) => l.action),
      ).toEqual(['position', 'extract']);
    } finally {
      clone.close();
    }
    expect(s.rig.repo.listActive(s.book)).toHaveLength(3);
  });

  it('renders the batch in the clone exactly as production does: stickers, descriptions, quotes', async () => {
    const s = scene({ memoryConfig: { keepRecentUnextracted: 0, extractContextBefore: 0 } });
    const { fx } = s.rig;
    const a = fx.member({ nickname: '阿澄' });
    const sticker = 'aa'.padEnd(32, '0');
    const sent = 'bb'.padEnd(32, '0');
    const photo = 'cc'.padEnd(32, '0');
    fx.sticker(sticker, '比心');
    fx.storedPicture(sent);
    s.rig.handle.db
      .insert(mediaLinks)
      .values({ fromContentId: sticker, relation: 'send_variant', toContentId: sent, createdAt: 0 })
      .run();
    describedPicture(s.rig.handle, photo, { text: '一碗拉面', ocr: '', kind: 'photo' });
    const old = fx.say(a, { at: T0, text: '我上周去了札幌' });
    s.readTo(old.seq);
    fx.say(a, { at: T0 + 60_000, text: '', media: [{ kind: 'image', contentId: sent }] });
    fx.say(a, {
      at: T0 + 120_000,
      text: '就是这家',
      quote: old.id,
      media: [{ kind: 'image', contentId: photo }],
    });

    await runMemoryDryrun(s.options({ gate: false }));
    const dryrun = s.extractRequests()[0] ?? never();
    const text = userTextOf(dryrun);
    expect(text).toContain('[表情：比心]');
    expect(text).toContain('一碗拉面');
    expect(text).toContain('我上周去了札幌');
    expect(blockSeqs(text, 'batch')).toEqual([old.seq + 1, old.seq + 2]);

    // The production extractor on the source reads the same batch with the same request.
    s.rig.release(old.seq + 2);
    await s.rig.run();
    const production = s.rig.requests[0] ?? never();
    expect(userTextOf(dryrun)).toBe(userTextOf(production));
    expect(dryrun.systemPrompt).toBe(production.systemPrompt);
  });

  it('refuses a book it cannot run', async () => {
    const s = scene();
    const missing = s.options();
    await expect(runMemoryDryrun({ ...missing, personaId: 'per_missing' })).rejects.toThrow(
      /Unknown persona/,
    );
    await expect(runMemoryDryrun({ ...s.options(), groupId: 'grp_missing' })).rejects.toThrow(
      /Unknown group/,
    );
    await expect(runMemoryDryrun(s.options())).rejects.toThrow(/no span/);
    s.rig.repo.ensureOpenSpan(s.rig.fx.view, s.book.personaId, s.rig.clock.now());
    await expect(
      runMemoryDryrun(s.options({ steps: [{ providerId: 'prvA', modelId: 'typo' }] })),
    ).rejects.toThrow(/No chat of the book has a usable memory_extract step/);
    s.rig.setPersonaMemory(false);
    await expect(runMemoryDryrun(s.options())).rejects.toThrow(/long-term memory off/);
    for (const options of [
      s.options({ maxBatches: -1 }),
      s.options({ maxBatches: 1.5 }),
      s.options({ steps: [] }),
      { ...s.options(), clonePath: s.sourcePath },
    ]) {
      await expect(runMemoryDryrun(options)).rejects.toThrow();
    }
    expect(fs.readdirSync(s.dir).filter((f) => f.startsWith('clone-'))).toEqual([]);
  });
});
