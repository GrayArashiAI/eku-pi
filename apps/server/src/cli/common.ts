import path from 'node:path';
import { type ParseArgsOptionsConfig, parseArgs } from 'node:util';
import { type ModelFallbackStep, modelFallbackStepSchema } from '@eku-pi/shared';
import pino, { type Logger } from 'pino';
import type { AlertSink } from '../db/alerts.js';
import { errorText } from '../util/error-text.js';

/** A mistake in the command line: reported with the usage and exit code 2. */
export class UsageError extends Error {
  override name = 'UsageError';
}

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  env: NodeJS.ProcessEnv;
  /** Relative paths resolve against it. */
  cwd: string;
  now(): number;
}

/** The streams, environment and clock of this process. */
export function processIo(): CliIo {
  return {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    env: process.env,
    // pnpm runs the script in apps/server; INIT_CWD is where the command was typed.
    cwd: process.env.INIT_CWD ?? process.cwd(),
    now: () => Date.now(),
  };
}

/** Runs one command; returns the exit code (2 for a usage mistake, 1 for a failure). */
export async function runCommand(
  io: CliIo,
  usage: string,
  command: () => void | Promise<void>,
): Promise<number> {
  try {
    await command();
    return 0;
  } catch (err) {
    if (err instanceof UsageError) {
      io.stderr(`${err.message}\n\n${usage}\n`);
      return 2;
    }
    io.stderr(`出错了：${errorText(err)}\n`);
    return 1;
  }
}

/** Anywhere in the arguments: the pnpm scripts put the command in front. */
export function asksForHelp(argv: readonly string[]): boolean {
  return argv.includes('--help') || argv.includes('-h');
}

export function parseInteger(option: string, raw: string, min: number): number {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min) {
    throw new UsageError(`--${option} 要写成不小于 ${min} 的整数：${raw}`);
  }
  return value;
}

export function parseChoice<T extends string>(
  option: string,
  raw: string,
  choices: readonly T[],
): T {
  const choice = choices.find((c) => c === raw);
  if (choice === undefined) {
    throw new UsageError(`--${option} 只能是 ${choices.join('、')}：${raw}`);
  }
  return choice;
}

/** provider/model, split at the first slash: model ids may contain slashes themselves. */
export function parseModel(raw: string): ModelFallbackStep {
  const slash = raw.indexOf('/');
  const parsed = modelFallbackStepSchema.safeParse({
    providerId: slash < 0 ? '' : raw.slice(0, slash),
    modelId: slash < 0 ? '' : raw.slice(slash + 1),
  });
  if (!parsed.success) throw new UsageError(`--model 要写成 <服务 id>/<模型 id>：${raw}`);
  return parsed.data;
}

export function parseOptions<const T extends ParseArgsOptionsConfig>(
  args: readonly string[],
  options: T,
) {
  try {
    return parseArgs({ args: [...args], options, strict: true, allowPositionals: false }).values;
  } catch (err) {
    throw new UsageError(`参数有误：${errorText(err)}`);
  }
}

export function required(option: string, value: string | undefined): string {
  if (value === undefined) throw new UsageError(`缺少 --${option}`);
  return value;
}

export function resolvePath(io: CliIo, value: string | undefined): string | null {
  return value === undefined ? null : path.resolve(io.cwd, value);
}

/** Logs go to stderr, so stdout carries only the result. */
export function cliLogger(): Logger {
  return pino({ level: 'warn' }, pino.destination({ dest: 2, sync: true }));
}

/**
 * Alerts of a tool's model clients go to stderr: a step it cannot use or a key missing from its
 * environment describes this run, not the server.
 */
export function stderrAlerts(io: CliIo): AlertSink {
  return {
    record(a) {
      io.stderr(`告警 ${a.code}：${a.title} ${JSON.stringify(a.detail ?? {})}\n`);
    },
  };
}
