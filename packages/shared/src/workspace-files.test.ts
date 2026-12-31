import { describe, expect, it } from 'vitest';
import { characterPath, filePlace, ownerTextParts, withWorkspaceFiles } from './workspace-files.js';

const CHAT = 'ent_0123456789abcdef';

describe('the path of a file', () => {
  it("is the character's, and leads back to where the file is", () => {
    expect(characterPath('shared', '素材/a.png')).toBe('/shared/素材/a.png');
    expect(filePlace(CHAT, '/shared/素材/a.png')).toEqual({ place: 'shared', path: '素材/a.png' });
    expect(characterPath(CHAT, 'shared/a.png')).toBe('shared/a.png');
    expect(filePlace(CHAT, 'shared/a.png')).toEqual({ place: CHAT, path: 'shared/a.png' });
  });
});

describe('files with what the owner writes', () => {
  it('stand under the text and are found again', () => {
    const joined = withWorkspaceFiles('第一段\n\n\n第二段', ['新年.png', 'a/b c.txt']);
    expect(ownerTextParts(joined)).toEqual([
      { type: 'text', text: '第一段\n\n\n第二段' },
      { type: 'files', paths: ['新年.png', 'a/b c.txt'] },
    ]);
    expect(withWorkspaceFiles('只有字', [])).toBe('只有字');
  });

  it('are found in what was written before 0.1.8', () => {
    expect(ownerTextParts('看看\n\n附件，在工作区里：\na.png')).toEqual([
      { type: 'text', text: '看看' },
      { type: 'files', paths: ['a.png'] },
    ]);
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
