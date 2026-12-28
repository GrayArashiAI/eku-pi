import type { FoundSkillDto } from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import { compareUrl, hasScripts, initialChoice, skillFileUrl, skillUrl } from './skill-view.js';

const found = (path: string, problem: string | null = null): FoundSkillDto => ({
  path,
  name: path,
  description: '',
  body: '',
  files: [],
  problem,
});

describe('GitHub addresses', () => {
  it('name the folder and the file at the downloaded commit', () => {
    const place = { repo: 'o/r', path: 'skills/a b', commit: 'c0ffee' };
    expect(skillUrl(place)).toBe('https://github.com/o/r/tree/c0ffee/skills/a%20b');
    expect(skillFileUrl(place, 'x/#1.md')).toBe(
      'https://github.com/o/r/blob/c0ffee/skills/a%20b/x/%231.md',
    );
  });

  it('leave out the folder of a skill that is a whole repository', () => {
    const place = { repo: 'o/r', path: '', commit: 'c0ffee' };
    expect(skillUrl(place)).toBe('https://github.com/o/r/tree/c0ffee');
    expect(skillFileUrl(place, 'SKILL.md')).toBe('https://github.com/o/r/blob/c0ffee/SKILL.md');
  });

  it('compare the commits before and after an update', () => {
    expect(compareUrl('o/r', 'c0ffee', 'decade')).toBe(
      'https://github.com/o/r/compare/c0ffee...decade',
    );
  });
});

describe('initialChoice', () => {
  it('chooses the only skill that can be added', () => {
    expect(initialChoice([found('a')])).toEqual(['a']);
    expect(initialChoice([found('a', '重名'), found('b')])).toEqual(['b']);
    expect(initialChoice([found('a'), found('b')])).toEqual([]);
    expect(initialChoice([found('a', '重名')])).toEqual([]);
  });
});

it('recognizes scripts', () => {
  expect(hasScripts([{ path: 'scripts/fill.PY', size: 1 }])).toBe(true);
  expect(hasScripts([{ path: 'SKILL.md', size: 1 }])).toBe(false);
});
