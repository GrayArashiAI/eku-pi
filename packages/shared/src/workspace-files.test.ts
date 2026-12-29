import { describe, expect, it } from 'vitest';
import { ownerTextParts, withWorkspaceFiles } from './workspace-files.js';

describe('files with what the owner writes', () => {
  it('stand under the text and are found again', () => {
    const joined = withWorkspaceFiles('第一段\n\n\n第二段', ['新年.png', 'a/b c.txt']);
    expect(ownerTextParts(joined)).toEqual([
      { type: 'text', text: '第一段\n\n\n第二段' },
      { type: 'files', paths: ['新年.png', 'a/b c.txt'] },
    ]);
    expect(withWorkspaceFiles('只有字', [])).toBe('只有字');
  });

  it('may stand alone, and between messages in a row', () => {
    const joined = [withWorkspaceFiles('', ['a.png']), '在吗', withWorkspaceFiles('看', ['b'])];
    expect(ownerTextParts(joined.join('\n\n'))).toEqual([
      { type: 'files', paths: ['a.png'] },
      { type: 'text', text: '在吗\n\n看' },
      { type: 'files', paths: ['b'] },
    ]);
  });
});
