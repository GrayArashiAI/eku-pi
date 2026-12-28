import path from 'node:path';
import type { CliIo } from '../cli/common.js';

/** What the captured streams' clock shows. */
export const CLI_NOW = Date.parse('2026-12-20T12:00:00Z');

export interface CapturedIo extends CliIo {
  out: string[];
  err: string[];
}

/** The surroundings of a command line tool, with what it writes kept in `out` and `err`. */
export function capturedIo(o: Partial<CliIo> = {}): CapturedIo {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    env: { NODE_ENV: 'test' },
    cwd: path.resolve('/work'),
    now: () => CLI_NOW,
    ...o,
  };
}
