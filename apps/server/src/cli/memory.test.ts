import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { alerts } from '../db/schema.js';
import { capturedIo } from '../test-harness/cli-io.js';
import { shanghai } from '../test-harness/judgment-fixture.js';
import { MemoryRig } from '../test-harness/memory-seed.js';
import { MEMORY_USAGE, parseDryrunArgs, runMemoryCli } from './memory.js';

const dirs: string[] = [];
const rigs: MemoryRig[] = [];

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-memory-cli-test-'));
  dirs.push(dir);
  return dir;
}

/**
 * The server database in `dir` with one open span over a few rows, which can all still be in the
 * persona's context: a dry run has nothing to send to a model.
 */
function serverBook(dir: string): MemoryRig {
  const rig = new MemoryRig({ fixture: { dbPath: path.join(dir, 'eku-pi.db') } });
  rigs.push(rig);
  rig.chat([rig.fx.member({ nickname: '阿澄' })], 3, shanghai('21:00'));
  rig.repo.ensureOpenSpan(rig.fx.view, rig.fx.personaId, rig.clock.now());
  return rig;
}

describe('parseDryrunArgs', () => {
  it('fills the defaults', () => {
    expect(parseDryrunArgs(['--group', 'grp_1', '--persona', 'per_1'], capturedIo())).toEqual({
      groupId: 'grp_1',
      personaId: 'per_1',
      maxBatches: null,
      gate: true,
      compact: false,
      steps: null,
      keepDb: false,
      out: null,
    });
  });

  it('reads every option', () => {
    const args = parseDryrunArgs(
      [
        '--group=grp_1',
        '--persona=per_1',
        '--batches=0',
        '--gate=off',
        '--compact',
        '--model=prv_1/models/gemini-x',
        '--keep-db',
        '--out=report.jsonl',
      ],
      capturedIo(),
    );
    expect(args).toEqual({
      groupId: 'grp_1',
      personaId: 'per_1',
      maxBatches: 0,
      gate: false,
      compact: true,
      steps: [{ providerId: 'prv_1', modelId: 'models/gemini-x' }],
      keepDb: true,
      out: path.resolve('/work', 'report.jsonl'),
    });
    expect(
      parseDryrunArgs(
        ['--group', 'g', '--persona', 'p', '--batches', '7', '--gate', 'on'],
        capturedIo(),
      ),
    ).toMatchObject({ maxBatches: 7, gate: true });
  });

  it.each([
    [['--persona', 'p'], /缺少 --group/],
    [['--group', 'g'], /缺少 --persona/],
    [['--group', 'g', '--persona', 'p', '--bogus'], /参数有误/],
    [['--group', 'g', '--persona', 'p', 'extra'], /参数有误/],
    [['--group', 'g', '--persona', 'p', '--batches', '-1'], /--batches/],
    [['--group', 'g', '--persona', 'p', '--batches', '1.5'], /--batches/],
    [['--group', 'g', '--persona', 'p', '--batches', 'abc'], /--batches/],
    [['--group', 'g', '--persona', 'p', '--gate', 'yes'], /--gate 只能是/],
    [['--group', 'g', '--persona', 'p', '--model', 'gemini-x'], /--model/],
    [['--group', 'g', '--persona', 'p', '--compact=yes'], /参数有误/],
  ])('rejects %j', (argv, message) => {
    expect(() => parseDryrunArgs(argv, capturedIo())).toThrow(message);
  });
});

describe('runMemoryCli', () => {
  it.each([
    [[], /缺少命令/],
    [['frobnicate'], /不认识的命令 frobnicate/],
    [['dryrun', '--bogus'], /参数有误/],
    [['dryrun', '--group', 'g'], /缺少 --persona/],
  ])('exits 2 with the usage for %j', async (argv, message) => {
    const captured = capturedIo();
    expect(await runMemoryCli(argv, captured)).toBe(2);
    expect(captured.err.join('')).toMatch(message);
    expect(captured.err.join('')).toContain(MEMORY_USAGE);
    expect(captured.out).toEqual([]);
  });

  it('prints the usage on --help', async () => {
    const captured = capturedIo();
    expect(await runMemoryCli(['--help'], captured)).toBe(0);
    expect(captured.out.join('')).toContain('memory dryrun');
  });

  it('exits 1 when the command fails', async () => {
    const dir = tempDir();
    const captured = capturedIo({ env: { NODE_ENV: 'test', DATA_DIR: dir } });
    expect(await runMemoryCli(['dryrun', '--group', 'g', '--persona', 'p'], captured)).toBe(1);
    expect(captured.err.join('')).toMatch(/^出错了：/);
    expect(captured.out).toEqual([]);
  });

  it('dry-runs the server database and writes the report lines', async () => {
    const dir = tempDir();
    const rig = serverBook(dir);
    const captured = capturedIo({ env: { NODE_ENV: 'test', DATA_DIR: dir }, cwd: dir });
    const argv = [
      'dryrun',
      '--group',
      rig.book.groupId,
      '--persona',
      rig.book.personaId,
      '--out',
      'report.jsonl',
      '--keep-db',
    ];

    expect(await runMemoryCli(argv, captured)).toBe(0);
    const out = captured.out.join('');
    expect(out).toContain(`在群 ${rig.book.groupId} 的记忆本（试跑）`);
    expect(out).toContain('结束：能整理的都整理完了');
    const lines = fs
      .readFileSync(path.join(dir, 'report.jsonl'), 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as { kind: string; stoppedBy?: string });
    expect(lines).toEqual([expect.objectContaining({ kind: 'book', stoppedBy: 'done' })]);

    const kept = /^试跑用的数据库副本留在 (.+)\n$/.exec(captured.err.join(''))?.[1];
    expect(kept).toBeDefined();
    const clonePath = kept ?? '';
    dirs.push(path.dirname(clonePath));
    expect(fs.existsSync(clonePath)).toBe(true);
    expect(path.dirname(clonePath)).not.toBe(dir);
  });

  it("reports the model clients' alerts on stderr and leaves the alerts table alone", async () => {
    const dir = tempDir();
    const rig = serverBook(dir);
    const captured = capturedIo({ env: { NODE_ENV: 'test', DATA_DIR: dir }, cwd: dir });
    const argv = [
      'dryrun',
      '--group',
      rig.book.groupId,
      '--persona',
      rig.book.personaId,
      '--model',
      'prvA/typo',
    ];

    expect(await runMemoryCli(argv, captured)).toBe(1);
    const err = captured.err.join('');
    expect(err).toMatch(/^告警 MODEL_STEP_UNUSABLE：模型 typo 无法用于 memory_extract /);
    expect(err).toContain('出错了：No chat of the book has a usable memory_extract step');
    expect(captured.out).toEqual([]);
    expect(rig.handle.db.select().from(alerts).all()).toEqual([]);
  });

  it('runs as a script and exits non-zero on bad arguments', () => {
    const script = path.join(import.meta.dirname, 'memory.ts');
    const res = spawnSync(process.execPath, ['--import', 'tsx', script, 'dryrun', '--bogus'], {
      cwd: path.resolve(import.meta.dirname, '../..'),
      encoding: 'utf8',
    });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('参数有误');
    expect(res.stdout).toBe('');
  });
});
