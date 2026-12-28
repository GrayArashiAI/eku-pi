import { describe, expect, it } from 'vitest';
import { folderProblem, readSkillText, skillFoldersOf } from './skill-files.js';

const file = (path: string, size = 1) => ({ path, sha: path, size });

describe('skillFoldersOf', () => {
  it('finds each folder with a SKILL.md and keeps nested ones inside their skill', () => {
    const folders = skillFoldersOf([
      file('README.md'),
      file('b/SKILL.md'),
      file('b/examples/x/SKILL.md'),
      file('b/z.py'),
      file('a/SKILL.md'),
      file('ab/notes.md'),
    ]);
    expect(folders.map((f) => [f.path, f.files.map((x) => x.path)])).toEqual([
      ['a', ['SKILL.md']],
      ['b', ['SKILL.md', 'examples/x/SKILL.md', 'z.py']],
    ]);
  });

  it('takes the listed folder itself as one skill when it has a SKILL.md', () => {
    const folders = skillFoldersOf([file('SKILL.md'), file('a/SKILL.md')]);
    expect(folders.map((f) => f.path)).toEqual(['']);
    expect(folders[0]?.files).toHaveLength(2);
  });
});

describe('folderProblem', () => {
  it('accepts ordinary files', () => {
    expect(folderProblem([file('SKILL.md'), file('scripts/.hidden/图.png')])).toBeNull();
  });

  it('refuses too many or too large files and paths that could leave the folder', () => {
    expect(folderProblem(Array.from({ length: 301 }, (_, i) => file(`f${i}`)))).toContain('301');
    expect(folderProblem([file('SKILL.md'), file('a.bin', 11_000_000)])).toContain(
      '11.0 MB，超过了 10 MB',
    );
    expect(folderProblem([file('SKILL.md', 300 * 1024)])).toContain('太大');
    for (const bad of ['../x', 'a/../../x', '/x', 'a\\..\\x', 'C:x', 'a\nb', './x']) {
      expect(folderProblem([file('SKILL.md'), file(bad)]), bad).toContain('文件名');
    }
  });
});

describe('readSkillText', () => {
  it('reads the name, the description and the text', () => {
    expect(readSkillText('---\nname: pdf\ndescription: 处理 PDF\n---\n\n# 正文\n', 'x')).toEqual({
      name: 'pdf',
      description: '处理 PDF',
      body: '# 正文',
      problem: null,
    });
  });

  it('uses the folder name for a name that is missing or breaks the rules', () => {
    expect(readSkillText('---\ndescription: d\n---\n', 'pdf-tools').name).toBe('pdf-tools');
    expect(readSkillText('---\nname: PDF Tools\ndescription: d\n---\n', 'pdf-tools')).toMatchObject(
      { name: 'pdf-tools', problem: null },
    );
    expect(readSkillText('---\nname: a--b\ndescription: d\n---\n', 'My Repo').problem).toContain(
      '名字',
    );
  });

  it('refuses a file without a description or with broken front matter', () => {
    expect(readSkillText('# 只有正文', 'x').problem).toBe('没有写说明');
    expect(readSkillText('---\n- a\n---\n', 'x').problem).toBe('没有写说明');
    expect(readSkillText('---\nname: [\n---\n', 'x').problem).toContain('格式不对');
    expect(readSkillText(`---\ndescription: ${'长'.repeat(4001)}\n---\n`, 'x').problem).toBe(
      '说明太长',
    );
  });
});
