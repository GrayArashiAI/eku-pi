import { describe, expect, it } from 'vitest';
import { FakeGithub } from '../test-harness/fake-github.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { GithubClient, parseSkillLink } from './github.js';

const clock = new VirtualClock(Date.parse('2026-12-24T00:00:00Z'));

function client(github: FakeGithub) {
  return new GithubClient({ fetch: github.fetch, clock });
}

describe('parseSkillLink', () => {
  it('reads links to a repository, a folder and a SKILL.md', () => {
    const repo = 'owner/some.repo';
    expect(parseSkillLink(' https://github.com/owner/some.repo ')).toEqual({
      repo,
      refAndFolder: [],
    });
    expect(parseSkillLink('github.com/owner/some.repo.git')).toEqual({ repo, refAndFolder: [] });
    expect(parseSkillLink('https://www.github.com/owner/some.repo/?tab=readme#top')).toEqual({
      repo,
      refAndFolder: [],
    });
    expect(parseSkillLink('https://github.com/owner/some.repo/tree/main/skills/a%20b/')).toEqual({
      repo,
      refAndFolder: ['main', 'skills', 'a b'],
    });
    expect(parseSkillLink('https://github.com/owner/some.repo/blob/main/pdf/SKILL.md')).toEqual({
      repo,
      refAndFolder: ['main', 'pdf'],
    });
  });

  it('refuses everything else', () => {
    for (const link of [
      'https://gitlab.com/owner/repo',
      'https://github.com.example.com/owner/repo',
      'https://github.com/owner',
      'https://github.com/owner/..',
      'https://github.com/owner/repo/issues/1',
      'https://github.com/owner/repo/blob/main/README.md',
      'https://github.com/owner/repo/tree',
      'https://github.com/%zz/repo',
      '不是链接',
    ]) {
      expect(() => parseSkillLink(link), link).toThrow();
    }
  });
});

describe('GithubClient', () => {
  it('tells an unknown ref from an unknown repository', async () => {
    const github = new FakeGithub();
    const commit = github.push('o/r', { 'SKILL.md': 'x' }, ['HEAD', 'feature/x']);
    expect(await client(github).resolveCommit('o/r', 'feature/x')).toBe(commit);
    expect(await client(github).resolveCommit('o/r', 'feature')).toBeNull();
    await expect(client(github).resolveCommit('o/none', 'HEAD')).rejects.toThrow(
      '找不到仓库 o/none',
    );
  });

  it('lists regular files below the folder, with paths inside it', async () => {
    const github = new FakeGithub();
    github.extraEntries.push(
      { path: 'a/link', mode: '120000', type: 'blob', sha: '1', size: 3 },
      { path: 'a/sub', mode: '160000', type: 'commit', sha: '2' },
    );
    const commit = github.push('o/r', { 'a/SKILL.md': 'x', 'a/b/c.txt': 'yy', 'ab/d.txt': '' });
    const files = await client(github).listFiles('o/r', commit, 'a');
    expect(files.map((f) => [f.path, f.size])).toEqual([
      ['SKILL.md', 1],
      ['b/c.txt', 2],
    ]);
  });

  it('walks down to the folder when GitHub cuts the list of the repository', async () => {
    const github = new FakeGithub();
    github.truncated.add('o/r');
    const commit = github.push('o/r', { 'x/a/SKILL.md': 'x', 'x/a/b/c.txt': 'y', 'z.txt': '' });
    const files = await client(github).listFiles('o/r', commit, 'x/a');
    expect(files.map((f) => f.path)).toEqual(['SKILL.md', 'b/c.txt']);
    expect(await client(github).listFiles('o/r', commit, 'x/none')).toEqual([]);
    await expect(client(github).listFiles('o/r', commit, '')).rejects.toThrow('仓库太大');
  });

  it('checks a download against its hash', async () => {
    const github = new FakeGithub();
    const commit = github.push('o/r', { 'a b/c#.txt': 'text' });
    const [file] = await client(github).listFiles('o/r', commit, '');
    const sha = file?.sha ?? '';
    const bytes = await client(github).download('o/r', commit, 'a b/c#.txt', sha);
    expect(bytes.toString()).toBe('text');
    github.corrupted.set('a b/c#.txt', 'other');
    await expect(client(github).download('o/r', commit, 'a b/c#.txt', sha)).rejects.toThrow(
      '不完整',
    );
  });

  it('says when GitHub can be asked again, and when it cannot be reached', async () => {
    const github = new FakeGithub();
    const reset = String(clock.now() / 1000 + 11 * 60 + 5);
    github.answer = () =>
      new Response('{}', {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset },
      });
    await expect(client(github).resolveCommit('o/r', 'HEAD')).rejects.toThrow('请过 12 分钟再试');
    github.answer = () => new Response('{}', { status: 429 });
    await expect(client(github).resolveCommit('o/r', 'HEAD')).rejects.toThrow('请稍后再试');
    github.answer = () => new Response('{}', { status: 500 });
    await expect(client(github).resolveCommit('o/r', 'HEAD')).rejects.toThrow('HTTP 500');
    github.answer = () => Promise.reject(new TypeError('fetch failed'));
    await expect(client(github).resolveCommit('o/r', 'HEAD')).rejects.toThrow('连不上 GitHub');
  });
});
