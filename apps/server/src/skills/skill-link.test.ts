import { describe, expect, it } from 'vitest';
import { parseSkillLink } from './skill-link.js';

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
