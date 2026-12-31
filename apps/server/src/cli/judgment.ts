import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type JudgmentStage,
  judgmentTuningSchema,
  type ModelFallbackStep,
  type PersonaJudgmentConfig,
} from '@eku-pi/shared';
import type { Logger } from 'pino';
import { SecretCipher } from '../config/crypto.js';
import { loadToolConfig } from '../config/env.js';
import { type DatabaseHandle, openExistingDatabase } from '../db/database.js';
import { StoredMediaSource } from '../judgment/media.js';
import { MediaFiles } from '../media/media-files.js';
import { FileMediaStore } from '../media/store.js';
import { ModelGroupDecisionClient } from '../providers/decision/client.js';
import { decisionTransports } from '../providers/decision/transports.js';
import type { DecisionClient } from '../providers/decision/types.js';
import { KeyPool } from '../providers/key-pool.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { DEFAULT_SETTINGS, type RuntimeSettings } from '../settings/runtime-settings.js';
import { RealClock } from '../util/clock.js';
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
import { formatReaskSummary, REASK_FAMILIES, type ReaskFamily, runReask } from './reask.js';
import { formatReplaySummary, type ReplayClientFactory, runReplay } from './replay.js';

/** Defaults of the command-line options. */
export const CLI_DEFAULTS = {
  reaskLimit: 1000,
  reaskConcurrency: 4,
  nearSpan: 0.05,
  nearBin: 0.01,
  turnMs: 20_000,
  replySegments: 1,
} as const;

export const USAGE = `用法：
  judgment reask --entity <对话 id> --since <时间> [--until <时间>] [--stage on_message|pre_reply|pre_send]
                 [--families to_self,chime,…] [--limit ${CLI_DEFAULTS.reaskLimit}] [--concurrency ${CLI_DEFAULTS.reaskConcurrency}]
                 [--input logged|rebuild] [--questions logged|current] [--model <服务 id>/<模型 id>]
                 [--near-span ${CLI_DEFAULTS.nearSpan}] [--near-bin ${CLI_DEFAULTS.nearBin}] [--out <文件>] [--json]
    把记下的判断请求用现在的判断模型重问一遍，对比分数分布。--input rebuild 只用于 on_message。
    请求会真的发给模型服务，用量会记进服务正在用的数据库。
  judgment replay --entity <对话 id> --from <时间> [--to <时间>] [--source <数据库>]
                  [--oracle logged|client] [--fill] [--config <JSON>] [--settings <JSON>]
                  [--turn-ms ${CLI_DEFAULTS.turnMs}] [--reply-segments ${CLI_DEFAULTS.replySegments}] [--keep-db] [--out <文件>] [--json]
    在数据库副本上按原来的时间重放一段群聊，看换了设置后角色会在哪里开口。
时间写成带时区的 ISO 时间（如 2026-12-19T21:00:00+08:00）或毫秒时间戳；--until、--to 默认是现在。
--out 写出完整结果（reask 每行一题，replay 一份 JSON），--json 把完整结果打印到标准输出。`;

export interface ReaskArgs {
  entityId: string;
  since: number;
  until: number;
  stage: JudgmentStage | null;
  families: ReaskFamily[] | null;
  limit: number;
  concurrency: number;
  input: 'logged' | 'rebuild';
  questions: 'logged' | 'current';
  steps: ModelFallbackStep[] | null;
  near: { span: number; bin: number };
  out: string | null;
  json: boolean;
}

export interface ReplayArgs {
  entityId: string;
  from: number;
  to: number;
  /** null: the server's database. */
  source: string | null;
  oracle: 'logged' | 'client';
  fill: boolean;
  configOverrides: Partial<PersonaJudgmentConfig>;
  settingsOverrides: Partial<RuntimeSettings['gateway']>;
  turnMs: number;
  replySegments: number;
  keepDb: boolean;
  out: string | null;
  json: boolean;
}

const ISO_TIME =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|([+-])(\d{2}):(\d{2}))$/;

/** ISO 8601 with an explicit zone, or epoch milliseconds; a time without a zone is ambiguous. */
export function parseTime(option: string, raw: string): number {
  if (/^\d+$/.test(raw)) {
    const ms = Number(raw);
    if (!Number.isSafeInteger(ms)) throw new UsageError(`--${option} 的毫秒时间戳太大：${raw}`);
    return ms;
  }
  const match = ISO_TIME.exec(raw);
  const ms = Date.parse(raw);
  if (!match || Number.isNaN(ms)) {
    throw new UsageError(
      `--${option} 要写成带时区的 ISO 时间（如 2026-12-19T21:00:00+08:00）或毫秒时间戳：${raw}`,
    );
  }
  const [, date, hh, mm, ss, zone, sign, zh, zm] = match;
  const offsetMin = zone === 'Z' ? 0 : (sign === '-' ? -1 : 1) * (Number(zh) * 60 + Number(zm));
  // Date.parse rolls 02-30 over into March; reading the fields back catches it.
  const shown = new Date(ms + offsetMin * 60_000).toISOString();
  if (!shown.startsWith(`${date}T${hh}:${mm}:${ss ?? '00'}`)) {
    throw new UsageError(`--${option} 不是有效的时间：${raw}`);
  }
  return ms;
}

function parsePositive(option: string, raw: string): number {
  const value = Number(raw);
  if (!/^\d+(\.\d+)?$/.test(raw) || !(value > 0)) {
    throw new UsageError(`--${option} 要写成正数：${raw}`);
  }
  return value;
}

function parseFamilies(raw: string): ReaskFamily[] {
  const families = raw.split(',').map((f) => parseChoice('families', f, REASK_FAMILIES));
  if (new Set(families).size !== families.length) {
    throw new UsageError(`--families 有重复：${raw}`);
  }
  return families;
}

function parseJsonOption(option: string, raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new UsageError(`--${option} 不是有效的 JSON：${raw}`);
  }
}

function parseConfigOverrides(raw: string): Partial<PersonaJudgmentConfig> {
  const parsed = judgmentTuningSchema.safeParse(parseJsonOption('config', raw));
  if (!parsed.success) {
    throw new UsageError(`--config 里有不认识的字段或超出范围的值：${parsed.error.message}`);
  }
  return parsed.data;
}

function parseSettingsOverrides(raw: string): Partial<RuntimeSettings['gateway']> {
  const value = parseJsonOption('settings', raw);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new UsageError('--settings 要写成 JSON 对象');
  }
  const known = new Set(Object.keys(DEFAULT_SETTINGS.gateway));
  for (const [key, v] of Object.entries(value)) {
    if (!known.has(key)) throw new UsageError(`--settings 里有不认识的网关设置 ${key}`);
    if (!Number.isSafeInteger(v) || (v as number) < 0) {
      throw new UsageError(`--settings 的 ${key} 要写成不小于 0 的整数`);
    }
  }
  return value as Partial<RuntimeSettings['gateway']>;
}

export function parseReaskArgs(args: readonly string[], io: CliIo): ReaskArgs {
  const v = parseOptions(args, {
    entity: { type: 'string' },
    since: { type: 'string' },
    until: { type: 'string' },
    stage: { type: 'string' },
    families: { type: 'string' },
    limit: { type: 'string' },
    concurrency: { type: 'string' },
    input: { type: 'string' },
    questions: { type: 'string' },
    model: { type: 'string' },
    'near-span': { type: 'string' },
    'near-bin': { type: 'string' },
    out: { type: 'string' },
    json: { type: 'boolean' },
  });
  const since = parseTime('since', required('since', v.since));
  const until = v.until === undefined ? io.now() : parseTime('until', v.until);
  if (since > until) throw new UsageError('--since 不能晚于 --until');
  const stage =
    v.stage === undefined
      ? null
      : parseChoice('stage', v.stage, ['on_message', 'pre_reply', 'pre_send'] as const);
  const input =
    v.input === undefined
      ? 'logged'
      : parseChoice('input', v.input, ['logged', 'rebuild'] as const);
  if (input === 'rebuild' && stage !== 'on_message') {
    throw new UsageError('--input rebuild 要和 --stage on_message 一起用');
  }
  return {
    entityId: required('entity', v.entity),
    since,
    until,
    stage,
    families: v.families === undefined ? null : parseFamilies(v.families),
    limit: v.limit === undefined ? CLI_DEFAULTS.reaskLimit : parseInteger('limit', v.limit, 1),
    concurrency:
      v.concurrency === undefined
        ? CLI_DEFAULTS.reaskConcurrency
        : parseInteger('concurrency', v.concurrency, 1),
    input,
    questions:
      v.questions === undefined
        ? 'logged'
        : parseChoice('questions', v.questions, ['logged', 'current'] as const),
    steps: v.model === undefined ? null : [parseModel(v.model)],
    near: {
      span:
        v['near-span'] === undefined
          ? CLI_DEFAULTS.nearSpan
          : parsePositive('near-span', v['near-span']),
      bin:
        v['near-bin'] === undefined
          ? CLI_DEFAULTS.nearBin
          : parsePositive('near-bin', v['near-bin']),
    },
    out: resolvePath(io, v.out),
    json: v.json ?? false,
  };
}

export function parseReplayArgs(args: readonly string[], io: CliIo): ReplayArgs {
  const v = parseOptions(args, {
    entity: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    source: { type: 'string' },
    oracle: { type: 'string' },
    fill: { type: 'boolean' },
    config: { type: 'string' },
    settings: { type: 'string' },
    'turn-ms': { type: 'string' },
    'reply-segments': { type: 'string' },
    'keep-db': { type: 'boolean' },
    out: { type: 'string' },
    json: { type: 'boolean' },
  });
  const from = parseTime('from', required('from', v.from));
  const to = v.to === undefined ? io.now() : parseTime('to', v.to);
  if (from > to) throw new UsageError('--from 不能晚于 --to');
  const oracle =
    v.oracle === undefined
      ? 'logged'
      : parseChoice('oracle', v.oracle, ['logged', 'client'] as const);
  const fill = v.fill ?? false;
  if (fill && oracle !== 'logged') throw new UsageError('--fill 只用于 --oracle logged');
  return {
    entityId: required('entity', v.entity),
    from,
    to,
    source: resolvePath(io, v.source),
    oracle,
    fill,
    configOverrides: v.config === undefined ? {} : parseConfigOverrides(v.config),
    settingsOverrides: v.settings === undefined ? {} : parseSettingsOverrides(v.settings),
    turnMs:
      v['turn-ms'] === undefined ? CLI_DEFAULTS.turnMs : parseInteger('turn-ms', v['turn-ms'], 1),
    replySegments:
      v['reply-segments'] === undefined
        ? CLI_DEFAULTS.replySegments
        : parseInteger('reply-segments', v['reply-segments'], 0),
    keepDb: v['keep-db'] ?? false,
    out: resolvePath(io, v.out),
    json: v.json ?? false,
  };
}

/**
 * The production decision client over `handle`: its key pool, settings and usage rows. A model
 * that its service reports as gone is left out for this run only: the running server decides on
 * its own which models it still uses.
 */
function decisionClient(
  handle: DatabaseHandle,
  cipher: SecretCipher,
  logger: Logger,
  io: CliIo,
  settings?: AppSettingsService,
): DecisionClient {
  // Real time even in a replay: request timeouts must fire while the virtual clock stands still.
  const clock = new RealClock();
  const alerts = stderrAlerts(io);
  return new ModelGroupDecisionClient({
    handle,
    keyPool: new KeyPool(handle, cipher, clock, io.env, alerts, new Set()),
    settings: settings ?? new AppSettingsService(handle, clock),
    clock,
    logger,
    alerts,
    transports: decisionTransports({ fetch }),
  });
}

/**
 * Pictures of the live store as the judgment model sees them. Nothing is written to the store:
 * a contact sheet that was never built reads as missing.
 */
function readOnlyMedia(
  handle: DatabaseHandle,
  mediaDir: string,
  logger: Logger,
): StoredMediaSource {
  const clock = new RealClock();
  const files = new MediaFiles({
    handle,
    store: new FileMediaStore(mediaDir),
    settings: new AppSettingsService(handle, clock),
    clock,
    logger,
  });
  return new StoredMediaSource(files, { createRenditions: false });
}

function writeJson(io: CliIo, json: boolean, report: unknown, summary: string): void {
  io.stdout(json ? `${JSON.stringify(report, null, 2)}\n` : `${summary}\n`);
}

async function reaskCommand(args: ReaskArgs, io: CliIo): Promise<void> {
  const config = loadToolConfig(io.env);
  const handle = openExistingDatabase(config.dbPath, { readonly: false });
  try {
    const logger = cliLogger();
    const report = await runReask({
      handle,
      client: decisionClient(handle, new SecretCipher(config.masterKey), logger, io),
      media: readOnlyMedia(handle, config.mediaDir, logger),
      entityId: args.entityId,
      since: args.since,
      until: args.until,
      stage: args.stage,
      families: args.families,
      limit: args.limit,
      concurrency: args.concurrency,
      input: args.input,
      questions: args.questions,
      steps: args.steps,
      near: args.near,
    });
    if (args.out !== null) {
      fs.writeFileSync(args.out, report.rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
    }
    writeJson(io, args.json, report, formatReaskSummary(report));
  } finally {
    handle.close();
  }
}

async function replayCommand(args: ReplayArgs, io: CliIo): Promise<void> {
  const config = loadToolConfig(io.env);
  const cipher = new SecretCipher(config.masterKey);
  const logger = cliLogger();
  const client: ReplayClientFactory = (clone, settings) =>
    decisionClient(clone, cipher, logger, io, settings);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-replay-'));
  const clonePath = path.join(dir, 'replay.db');
  try {
    const report = await runReplay({
      sourcePath: args.source ?? config.dbPath,
      clonePath,
      mediaStore: new FileMediaStore(config.mediaDir),
      logger,
      entityId: args.entityId,
      from: args.from,
      to: args.to,
      oracle:
        args.oracle === 'client'
          ? { kind: 'client', client }
          : { kind: 'logged', fill: args.fill ? client : null },
      configOverrides: args.configOverrides,
      settingsOverrides: args.settingsOverrides,
      turnMs: args.turnMs,
      replySegments: args.replySegments,
      keepDb: args.keepDb,
    });
    if (args.out !== null) fs.writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
    writeJson(io, args.json, report, formatReplaySummary(report));
  } finally {
    if (args.keepDb) io.stderr(`回放用的数据库副本留在 ${clonePath}\n`);
    else fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs one command; returns the exit code (2 for a usage mistake, 1 for a failure). */
export function runJudgmentCli(argv: readonly string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  return runCommand(io, USAGE, async () => {
    if (asksForHelp(argv)) io.stdout(`${USAGE}\n`);
    else if (command === 'reask') await reaskCommand(parseReaskArgs(rest, io), io);
    else if (command === 'replay') await replayCommand(parseReplayArgs(rest, io), io);
    else throw new UsageError(command === undefined ? '缺少命令' : `不认识的命令 ${command}`);
  });
}

if (import.meta.main) {
  process.exitCode = await runJudgmentCli(process.argv.slice(2), processIo());
}
