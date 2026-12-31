import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  alerts,
  modelGroups,
  modelRolePositions,
  providerModels,
  providers,
} from '../db/schema.js';
import { CLI_NOW, capturedIo } from '../test-harness/cli-io.js';
import { noulAnswer } from '../test-harness/fake-decision.js';
import { JudgmentFixture, shanghai } from '../test-harness/judgment-fixture.js';
import { insertCraftedLog } from '../test-harness/judgment-logs.js';
import {
  CLI_DEFAULTS,
  parseReaskArgs,
  parseReplayArgs,
  parseTime,
  runJudgmentCli,
  USAGE,
} from './judgment.js';
import type { ReplayReport } from './replay.js';

const dirs: string[] = [];
const fixtures: JudgmentFixture[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  for (const fx of fixtures.splice(0)) fx.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('parseTime', () => {
  it('takes ISO times with a zone and epoch milliseconds', () => {
    expect(parseTime('since', '2026-12-19T21:00:00+08:00')).toBe(
      Date.parse('2026-12-19T13:00:00Z'),
    );
    expect(parseTime('since', '2026-12-19T13:00Z')).toBe(Date.parse('2026-12-19T13:00:00Z'));
    expect(parseTime('since', '2026-12-19T13:00:00.250Z')).toBe(
      Date.parse('2026-12-19T13:00:00Z') + 250,
    );
    expect(parseTime('since', '1797685200000')).toBe(1_797_685_200_000);
  });

  it('rejects times without a zone and dates that do not exist', () => {
    expect(() => parseTime('since', '2026-12-19T21:00:00')).toThrow(/带时区/);
    expect(() => parseTime('since', '2026-12-19 21:00+08:00')).toThrow(/带时区/);
    expect(() => parseTime('since', '2026-02-30T00:00:00Z')).toThrow(/不是有效的时间/);
    expect(() => parseTime('since', '2026-12-19T24:30:00Z')).toThrow();
    expect(() => parseTime('since', '-5')).toThrow(/带时区/);
  });
});

describe('parseReaskArgs', () => {
  it('fills the defaults', () => {
    expect(parseReaskArgs(['--entity', 'ent_1', '--since', '1000'], capturedIo())).toEqual({
      entityId: 'ent_1',
      since: 1000,
      until: CLI_NOW,
      stage: null,
      families: null,
      limit: CLI_DEFAULTS.reaskLimit,
      concurrency: CLI_DEFAULTS.reaskConcurrency,
      input: 'logged',
      questions: 'logged',
      steps: null,
      near: { span: CLI_DEFAULTS.nearSpan, bin: CLI_DEFAULTS.nearBin },
      out: null,
      json: false,
    });
  });

  it('reads every option', () => {
    const args = parseReaskArgs(
      [
        '--entity=ent_1',
        '--since=2026-12-19T00:00:00+08:00',
        '--until=2026-12-20T00:00:00+08:00',
        '--stage=on_message',
        '--families=to_self,chime',
        '--limit=50',
        '--concurrency=8',
        '--input=rebuild',
        '--questions=current',
        '--model=prv_1/models/gemini-x',
        '--near-span=0.1',
        '--near-bin=0.02',
        '--out=rows.jsonl',
        '--json',
      ],
      capturedIo(),
    );
    expect(args).toMatchObject({
      stage: 'on_message',
      families: ['to_self', 'chime'],
      limit: 50,
      concurrency: 8,
      input: 'rebuild',
      questions: 'current',
      steps: [{ providerId: 'prv_1', modelId: 'models/gemini-x' }],
      near: { span: 0.1, bin: 0.02 },
      out: path.resolve('/work', 'rows.jsonl'),
      json: true,
    });
  });

  it.each([
    [['--entity', 'e', '--since', '0', '--bogus'], /参数有误/],
    [['--since', '0'], /缺少 --entity/],
    [['--entity', 'e'], /缺少 --since/],
    [['--entity', 'e', '--since', '0', 'extra'], /参数有误/],
    [['--entity', 'e', '--since', '5', '--until', '4'], /不能晚于/],
    [['--entity', 'e', '--since', '0', '--families', 'to_self,think'], /--families 只能是/],
    [['--entity', 'e', '--since', '0', '--families', 'chime,chime'], /重复/],
    [['--entity', 'e', '--since', '0', '--input', 'rebuild'], /--stage on_message/],
    [['--entity', 'e', '--since', '0', '--model', 'gemini-x'], /--model/],
    [['--entity', 'e', '--since', '0', '--limit', '0'], /--limit/],
    [['--entity', 'e', '--since', '0', '--limit', '1.5'], /--limit/],
    [['--entity', 'e', '--since', '0', '--near-bin', '0'], /--near-bin/],
    [['--entity', 'e', '--since', '0', '--stage', 'pre_turn'], /--stage 只能是/],
  ])('rejects %j', (argv, message) => {
    expect(() => parseReaskArgs(argv, capturedIo())).toThrow(message);
  });
});

describe('parseReplayArgs', () => {
  it('fills the defaults and reads overrides', () => {
    expect(parseReplayArgs(['--entity', 'ent_1', '--from', '1000'], capturedIo())).toEqual({
      entityId: 'ent_1',
      from: 1000,
      to: CLI_NOW,
      source: null,
      oracle: 'logged',
      fill: false,
      configOverrides: {},
      settingsOverrides: {},
      turnMs: CLI_DEFAULTS.turnMs,
      replySegments: CLI_DEFAULTS.replySegments,
      keepDb: false,
      out: null,
      json: false,
    });
    expect(
      parseReplayArgs(
        [
          '--entity=ent_1',
          '--from=1000',
          '--to=2000',
          '--source=copy.db',
          '--fill',
          '--config={"chimeThreshold":0.7}',
          '--settings={"judgmentMergeWindowMs":0}',
          '--turn-ms=5000',
          '--reply-segments=0',
          '--keep-db',
        ],
        capturedIo(),
      ),
    ).toMatchObject({
      source: path.resolve('/work', 'copy.db'),
      fill: true,
      configOverrides: { chimeThreshold: 0.7 },
      settingsOverrides: { judgmentMergeWindowMs: 0 },
      turnMs: 5000,
      replySegments: 0,
      keepDb: true,
    });
  });

  it.each([
    [['--from', '0'], /缺少 --entity/],
    [['--entity', 'e', '--from', '0', '--oracle', 'client', '--fill'], /--fill/],
    [['--entity', 'e', '--from', '0', '--config', '{"chimeTreshold":0.7}'], /--config/],
    [['--entity', 'e', '--from', '0', '--config', '{"chimeThreshold":2}'], /--config/],
    [['--entity', 'e', '--from', '0', '--config', 'not json'], /JSON/],
    [['--entity', 'e', '--from', '0', '--settings', '{"timeZone":"UTC"}'], /timeZone/],
    [['--entity', 'e', '--from', '0', '--settings', '{"waitMaxSec":"9"}'], /waitMaxSec/],
    [['--entity', 'e', '--from', '0', '--settings', '[1]'], /JSON 对象/],
    [['--entity', 'e', '--from', '0', '--turn-ms', '0'], /--turn-ms/],
  ])('rejects %j', (argv, message) => {
    expect(() => parseReplayArgs(argv, capturedIo())).toThrow(message);
  });
});

describe('runJudgmentCli', () => {
  it.each([
    [[], /缺少命令/],
    [['frobnicate'], /不认识的命令 frobnicate/],
    [['reask', '--bogus'], /参数有误/],
    [['replay', '--entity', 'e'], /缺少 --from/],
  ])('exits 2 with the usage for %j', async (argv, message) => {
    const captured = capturedIo();
    expect(await runJudgmentCli(argv, captured)).toBe(2);
    expect(captured.err.join('')).toMatch(message);
    expect(captured.err.join('')).toContain(USAGE);
    expect(captured.out).toEqual([]);
  });

  it('prints the usage on --help', async () => {
    const captured = capturedIo();
    expect(await runJudgmentCli(['--help'], captured)).toBe(0);
    expect(captured.out.join('')).toContain('judgment replay');
  });

  it('exits 1 when the command fails', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-cli-test-'));
    dirs.push(dir);
    const captured = capturedIo({ env: { NODE_ENV: 'test', DATA_DIR: dir } });
    expect(await runJudgmentCli(['reask', '--entity', 'e', '--since', '0'], captured)).toBe(1);
    expect(captured.err.join('')).toMatch(/^出错了：/);
  });

  it("reports its decision client's alerts on stderr and leaves the alerts table alone", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-cli-test-'));
    dirs.push(dir);
    const fx = JudgmentFixture.create({ dbPath: path.join(dir, 'eku-pi.db') });
    fixtures.push(fx);
    fx.handle.db
      .insert(providers)
      .values({
        id: 'gem',
        name: 'Gemini',
        kind: 'google',
        secretSource: 'env',
        envVarName: 'GEMINI_KEY',
        createdAt: CLI_NOW,
        updatedAt: CLI_NOW,
      })
      .run();
    fx.handle.db
      .insert(providerModels)
      .values({
        id: 'pm_gem',
        providerId: 'gem',
        modelId: 'decide',
        displayName: 'decide',
        category: 'decision',
      })
      .run();
    fx.handle.db
      .update(modelGroups)
      .set({ rolesJson: JSON.stringify({ decision: [{ providerId: 'gem', modelId: 'decide' }] }) })
      .where(eq(modelGroups.id, fx.entity().modelGroupId))
      .run();
    const reask = ['reask', '--entity', fx.entityId, '--since', '0'];

    // The key is not in this shell's environment.
    const noKey = capturedIo({ env: { NODE_ENV: 'test', DATA_DIR: dir } });
    expect(await runJudgmentCli(reask, noKey)).toBe(1);
    expect(noKey.err.join('')).toMatch(/^告警 ENV_KEY_MISSING：服务「Gemini」的访问凭证不可用 /);
    expect(noKey.err.join('')).toContain('出错了：No usable decision step');

    const typo = capturedIo({ env: { NODE_ENV: 'test', DATA_DIR: dir, GEMINI_KEY: 'k' } });
    expect(await runJudgmentCli([...reask, '--model', 'gem/decidee'], typo)).toBe(1);
    expect(typo.err.join('')).toMatch(/^告警 MODEL_STEP_UNUSABLE：模型 decidee 无法用于 decision /);

    expect(fx.handle.db.select().from(alerts).all()).toEqual([]);
  });

  it('leaves the models of the running server and the one in turn as they are', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-cli-test-'));
    dirs.push(dir);
    const fx = JudgmentFixture.create({ dbPath: path.join(dir, 'eku-pi.db') });
    fixtures.push(fx);
    const times = { createdAt: CLI_NOW, updatedAt: CLI_NOW };
    const secret = { secretSource: 'env', envVarName: 'GEMINI_KEY' } as const;
    const model = { modelId: 'decide', displayName: 'decide', category: 'decision' } as const;
    const decision = ['gemA', 'gemB'].map((id) => {
      fx.handle.db
        .insert(providers)
        .values({ id, name: id, kind: 'google', ...secret, ...times })
        .run();
      fx.handle.db
        .insert(providerModels)
        .values({ id: `pm_${id}`, providerId: id, ...model })
        .run();
      return { providerId: id, modelId: model.modelId };
    });
    fx.handle.db
      .update(modelGroups)
      .set({
        rolesJson: JSON.stringify({ decision }),
        roleModesJson: JSON.stringify({ decision: 'rotate' }),
      })
      .where(eq(modelGroups.id, fx.entity().modelGroupId))
      .run();
    const member = fx.member({ nickname: '阿澄' });
    for (const [i, time] of ['21:00', '21:01'].entries()) {
      const row = fx.say(member, { at: shanghai(time), text: '艾可在吗' });
      insertCraftedLog(fx, {
        id: `jlog_${i}`,
        createdAt: row.createdAt + 2000,
        judged: [row],
        questions: [{ family: 'to_self', m: `m${row.seq}` }],
        answers: { [`to.self.m${row.seq}`]: noulAnswer(0.95) },
      });
    }
    const message = 'models/decide is not found for API version v1beta';
    const gone = vi.fn(async () =>
      Response.json({ error: { code: 404, message } }, { status: 404 }),
    );
    vi.stubGlobal('fetch', gone);

    const captured = capturedIo({ env: { NODE_ENV: 'test', DATA_DIR: dir, GEMINI_KEY: 'k' } });
    const argv = ['reask', '--entity', fx.entityId, '--since', '0', '--concurrency', '1'];
    expect(await runJudgmentCli(argv, captured)).toBe(0);
    expect(captured.err.join('')).toMatch(/^告警 MODEL_DEPRECATED：模型可能不可用：decide /);
    expect(captured.err.join('')).not.toContain('重新同步');
    // One request each: the second message is not sent to models that are known to be gone.
    expect(gone).toHaveBeenCalledTimes(2);
    const rows = fx.handle.db.select().from(providerModels).all();
    expect(rows.filter((m) => m.deprecatedAt !== null)).toEqual([]);
    expect(fx.handle.db.select().from(modelRolePositions).all()).toEqual([]);
    expect(fx.handle.db.select().from(alerts).all()).toEqual([]);
  });

  it('replays the server database with the logged oracle', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-cli-test-'));
    dirs.push(dir);
    const fx = JudgmentFixture.create({ dbPath: path.join(dir, 'eku-pi.db') });
    fixtures.push(fx);
    const member = fx.member({ nickname: '阿澄' });
    const row = fx.say(member, { at: shanghai('21:00'), text: '艾可在吗' });
    insertCraftedLog(fx, {
      id: 'jlog_1',
      createdAt: row.createdAt + 2000,
      judged: [row],
      questions: [{ family: 'to_self', m: `m${row.seq}` }],
      answers: { [`to.self.m${row.seq}`]: noulAnswer(0.95) },
    });
    const captured = capturedIo({ env: { NODE_ENV: 'test', DATA_DIR: dir }, cwd: dir });
    const argv = [
      'replay',
      '--entity',
      fx.entityId,
      '--from',
      '2026-12-19T21:00:00+08:00',
      '--to',
      '2026-12-19T21:10:00+08:00',
      '--out',
      'report.json',
    ];

    expect(await runJudgmentCli(argv, captured)).toBe(0);
    expect(captured.err).toEqual([]);
    expect(captured.out.join('')).toContain('群友消息 1 条，角色开口 1 轮');
    const report = JSON.parse(
      fs.readFileSync(path.join(dir, 'report.json'), 'utf8'),
    ) as ReplayReport;
    expect(report.timeline.map((i) => i.kind)).toEqual(['point', 'turn']);
    expect(report.summary.unanswered).toEqual({ done: 1, chime: 1 });

    const json = capturedIo({ env: { NODE_ENV: 'test', DATA_DIR: dir }, cwd: dir });
    expect(await runJudgmentCli([...argv.slice(0, -2), '--json'], json)).toBe(0);
    expect(JSON.parse(json.out.join(''))).toEqual(report);
  });

  it('runs as a script and exits non-zero on bad arguments', () => {
    const script = path.join(import.meta.dirname, 'judgment.ts');
    const res = spawnSync(process.execPath, ['--import', 'tsx', script, 'reask', '--bogus'], {
      cwd: path.resolve(import.meta.dirname, '../..'),
      encoding: 'utf8',
    });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('参数有误');
    expect(res.stdout).toBe('');
  });
});
