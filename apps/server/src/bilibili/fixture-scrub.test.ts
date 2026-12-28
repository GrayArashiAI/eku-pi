import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runScrubCli } from '../cli/scrub-ytdlp-fixture.js';
import { capturedIo } from '../test-harness/cli-io.js';
import { fixtureProblems, scrubRecordedRun, scrubYtDlpValue } from './fixture-scrub.js';

const FIXTURE_DIR = path.resolve(import.meta.dirname, '__fixtures__');

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const DIRTY = {
  id: 'BV1FakeVidA1',
  formats: [{ url: 'https://upos.example/a.m4s?deadline=1&upsig=abc' }],
  requested_formats: [],
  requested_downloads: [],
  http_headers: { Cookie: 'x' },
  cookies: 'SESSDATA=secret',
  _cookies: [],
  thumbnail: 'https://i0.hdslb.com/bfs/archive/a.jpg?x=1#top',
  entries: [{ webpage_url: 'https://www.bilibili.com/video/BV1FakeVidA1?p=2&vd_source=abc' }],
  note: 'see https://a.example/x?y=1 and https://b.example/z',
};

describe('recorded yt-dlp fixtures', () => {
  it('carry no format list, header, cookie field, URL query or SESSDATA', () => {
    const files = fs.readdirSync(FIXTURE_DIR).filter((f) => f.endsWith('.json'));
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const run = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, file), 'utf8')) as unknown;
      expect(fixtureProblems(run), file).toEqual([]);
      expect(scrubYtDlpValue(run), file).toEqual(run);
      expect(JSON.stringify(run), file).not.toContain('SESSDATA');
      expect(Object.keys(run as object).sort(), file).toEqual(['exitCode', 'stderr', 'stdout']);
    }
  });
});

describe('scrubYtDlpValue', () => {
  it('drops formats, headers and cookie fields and cuts query strings at any depth', () => {
    expect(fixtureProblems(DIRTY)).toEqual([
      '$.formats: dropped key',
      '$.formats[0].url: URL with a query',
      '$.requested_formats: dropped key',
      '$.requested_downloads: dropped key',
      '$.http_headers: dropped key',
      '$.http_headers.Cookie: dropped key',
      '$.cookies: dropped key',
      '$.cookies: SESSDATA',
      '$._cookies: dropped key',
      '$.thumbnail: URL with a query',
      '$.entries[0].webpage_url: URL with a query',
      '$.note: URL with a query',
    ]);
    const clean = scrubYtDlpValue(DIRTY);
    expect(clean).toEqual({
      id: 'BV1FakeVidA1',
      thumbnail: 'https://i0.hdslb.com/bfs/archive/a.jpg#top',
      entries: [{ webpage_url: 'https://www.bilibili.com/video/BV1FakeVidA1' }],
      note: 'see https://a.example/x and https://b.example/z',
    });
    expect(fixtureProblems(clean)).toEqual([]);
  });

  it('refuses a run that still names SESSDATA after scrubbing', () => {
    expect(() => scrubRecordedRun({ exitCode: 0, stdout: '', stderr: 'SESSDATA=abc' })).toThrow(
      'SESSDATA',
    );
  });
});

describe('scrub-ytdlp-fixture', () => {
  it('writes a scrubbed fixture from a run captured by hand', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-test-scrub-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'out.json'), JSON.stringify(DIRTY));
    fs.writeFileSync(path.join(dir, 'err.txt'), 'WARNING: see https://a.example/x?y=1\n');
    fs.writeFileSync(path.join(dir, 'print.txt'), 'BV1FakeVidA1.m4a\n');
    const io = capturedIo({ cwd: dir });
    const args = (stdout: string, target: string) => [
      '--stdout',
      stdout,
      '--stderr',
      'err.txt',
      '--exit-code',
      '1',
      '--out',
      target,
    ];

    // The dirty capture names SESSDATA in a cookie field, which scrubbing drops.
    expect(await runScrubCli(args('out.json', 'a.json'), io)).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'a.json'), 'utf8'))).toEqual({
      exitCode: 1,
      stderr: 'WARNING: see https://a.example/x\n',
      stdout: scrubYtDlpValue(DIRTY),
    });
    expect(await runScrubCli(args('print.txt', 'b.json'), io)).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'b.json'), 'utf8')).stdout).toBe(
      'BV1FakeVidA1.m4a\n',
    );

    fs.writeFileSync(path.join(dir, 'leak.txt'), 'SESSDATA in the text\n');
    expect(await runScrubCli(args('leak.txt', 'c.json'), io)).toBe(1);
    expect(fs.existsSync(path.join(dir, 'c.json'))).toBe(false);
    expect(await runScrubCli(['--stdout', 'out.json'], io)).toBe(2);
    expect(io.err.join('')).toContain('缺少 --out');
  });
});
