import fs from 'node:fs';
import path from 'node:path';
import { scrubRecordedRun } from '../bilibili/fixture-scrub.js';
import {
  type CliIo,
  parseInteger,
  parseOptions,
  processIo,
  required,
  runCommand,
} from './common.js';

export const SCRUB_USAGE = `用法：
  scrub-ytdlp-fixture --stdout <文件> --stderr <文件> --exit-code <退出码> --out <文件>
    把手动跑一次 yt-dlp 得到的输出整理成 bilibili/__fixtures__ 里的录制文件：
    去掉 formats、requested_formats、requested_downloads、http_headers、名字带 cookie 的字段和网址里的查询参数；
    整理后仍含 SESSDATA 就报错，不写文件。`;

/** Runs the command; returns the exit code (2 for a usage mistake, 1 for a failure). */
export function runScrubCli(argv: readonly string[], io: CliIo): Promise<number> {
  return runCommand(io, SCRUB_USAGE, () => {
    if (argv[0] === '--help' || argv[0] === '-h') {
      io.stdout(`${SCRUB_USAGE}\n`);
      return;
    }
    const values = parseOptions(argv, {
      stdout: { type: 'string' },
      stderr: { type: 'string' },
      'exit-code': { type: 'string' },
      out: { type: 'string' },
    });
    const out = path.resolve(io.cwd, required('out', values.out));
    const read = (option: 'stdout' | 'stderr') =>
      fs.readFileSync(path.resolve(io.cwd, required(option, values[option])), 'utf8');
    const exitCode = parseInteger('exit-code', required('exit-code', values['exit-code']), 0);
    const stdoutText = read('stdout');
    let stdout: unknown;
    try {
      stdout = JSON.parse(stdoutText);
    } catch {
      // `--print` runs write lines of text, not JSON.
      stdout = stdoutText;
    }
    const run = scrubRecordedRun({ exitCode, stderr: read('stderr'), stdout });
    fs.writeFileSync(out, `${JSON.stringify(run, null, 2)}\n`);
    io.stdout(`已写入 ${out}\n`);
  });
}

if (import.meta.main) {
  process.exitCode = await runScrubCli(process.argv.slice(2), processIo());
}
