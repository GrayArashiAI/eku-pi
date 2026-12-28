import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelFallbackStep } from '@eku-pi/shared';
import type { Logger } from 'pino';
import { SecretCipher } from '../config/crypto.js';
import { loadToolConfig } from '../config/env.js';
import type { DatabaseHandle } from '../db/database.js';
import { OneShotLlm } from '../pi/one-shot.js';
import { ModelGroupDecisionClient } from '../providers/decision/client.js';
import { decisionTransports } from '../providers/decision/transports.js';
import { KeyPool } from '../providers/key-pool.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { FIXED_SETTINGS } from '../settings/runtime-settings.js';
import type { Clock } from '../util/clock.js';
import {
  asksForHelp,
  type CliIo,
  cliLogger,
  parseChoice,
  parseInteger,
  parseModel,
  parseOptions,
  processIo,
  required,
  resolvePath,
  runCommand,
  stderrAlerts,
  UsageError,
} from './common.js';
import {
  type DryrunModels,
  dryrunJsonLines,
  formatDryrunReport,
  runMemoryDryrun,
} from './dryrun.js';

export const MEMORY_USAGE = `用法：
  memory dryrun --group <群 id> --persona <角色 id> [--batches <批数>] [--gate on|off] [--compact]
                [--model <服务 id>/<模型 id>] [--keep-db] [--out <文件>]
    在数据库副本上把一个记忆本按现在的提示词整理一遍，看模型会新增、改写、合并和删除什么；
    线上数据库不会被改动，模型请求是真的。
--batches 默认 ${FIXED_SETTINGS.memory.maxBatchesPerRun} 批，和线上一样；写 0 只合并压缩（和 --compact 一起用）。
--gate off 不问值得记的门槛，每批都交给整理模型；--compact 整理完再合并压缩，没超过上限也合并。
--model 让整理和合并请求都用这个模型。--out 写出每批、每次合并压缩和记忆本的变化，每行一条 JSON。
--keep-db 留下数据库副本，并打印它的位置。`;

export interface DryrunArgs {
  groupId: string;
  personaId: string;
  /** null: as many as in production. */
  maxBatches: number | null;
  gate: boolean;
  compact: boolean;
  steps: ModelFallbackStep[] | null;
  keepDb: boolean;
  out: string | null;
}

export function parseDryrunArgs(args: readonly string[], io: CliIo): DryrunArgs {
  const v = parseOptions(args, {
    group: { type: 'string' },
    persona: { type: 'string' },
    batches: { type: 'string' },
    gate: { type: 'string' },
    compact: { type: 'boolean' },
    model: { type: 'string' },
    'keep-db': { type: 'boolean' },
    out: { type: 'string' },
  });
  return {
    groupId: required('group', v.group),
    personaId: required('persona', v.persona),
    maxBatches: v.batches === undefined ? null : parseInteger('batches', v.batches, 0),
    gate:
      v.gate === undefined ? true : parseChoice('gate', v.gate, ['on', 'off'] as const) === 'on',
    compact: v.compact ?? false,
    steps: v.model === undefined ? null : [parseModel(v.model)],
    keepDb: v['keep-db'] ?? false,
    out: resolvePath(io, v.out),
  };
}

/**
 * The production model clients over the clone, on one key pool: the extraction and merge
 * requests and the gate's decision client, with the server's providers and keys.
 */
function liveModels(
  clone: DatabaseHandle,
  clock: Clock,
  cipher: SecretCipher,
  logger: Logger,
  io: CliIo,
): DryrunModels {
  const alerts = stderrAlerts(io);
  const keyPool = new KeyPool(clone, cipher, clock, io.env, alerts);
  return {
    oneShot: new OneShotLlm({ handle: clone, keyPool, alerts, clock, logger }),
    decision: new ModelGroupDecisionClient({
      handle: clone,
      keyPool,
      settings: new AppSettingsService(clone, clock),
      clock,
      logger,
      alerts,
      transports: decisionTransports({ fetch }),
    }),
  };
}

async function dryrunCommand(args: DryrunArgs, io: CliIo): Promise<void> {
  const config = loadToolConfig(io.env);
  const cipher = new SecretCipher(config.masterKey);
  const logger = cliLogger();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-memory-dryrun-'));
  const clonePath = path.join(dir, 'dryrun.db');
  try {
    const report = await runMemoryDryrun({
      sourcePath: config.dbPath,
      clonePath,
      logger,
      groupId: args.groupId,
      personaId: args.personaId,
      maxBatches: args.maxBatches,
      gate: args.gate,
      compact: args.compact,
      steps: args.steps,
      keepDb: args.keepDb,
      now: () => io.now(),
      models: (clone, clock) => liveModels(clone, clock, cipher, logger, io),
    });
    if (args.out !== null) {
      fs.writeFileSync(
        args.out,
        dryrunJsonLines(report)
          .map((line) => `${line}\n`)
          .join(''),
      );
    }
    io.stdout(`${formatDryrunReport(report)}\n`);
  } finally {
    if (args.keepDb) io.stderr(`试跑用的数据库副本留在 ${clonePath}\n`);
    else fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs one command; returns the exit code (2 for a usage mistake, 1 for a failure). */
export function runMemoryCli(argv: readonly string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  return runCommand(io, MEMORY_USAGE, async () => {
    if (asksForHelp(argv)) io.stdout(`${MEMORY_USAGE}\n`);
    else if (command === 'dryrun') await dryrunCommand(parseDryrunArgs(rest, io), io);
    else throw new UsageError(command === undefined ? '缺少命令' : `不认识的命令 ${command}`);
  });
}

if (import.meta.main) {
  process.exitCode = await runMemoryCli(process.argv.slice(2), processIo());
}
