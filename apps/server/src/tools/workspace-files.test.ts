import { describe, expect, it } from 'vitest';
import type { PendingMediaRef } from '../media/turn-media.js';
import { WorkspaceFiles } from './workspace-files.js';

const CWD = '/workspaces/ent_1';

function setup(files: Record<string, Buffer | Error>, shared: string | null = null) {
  const reads: string[] = [];
  const added: Buffer[] = [];
  const noted: Array<{ contentId: string; messageId: string; created: boolean }> = [];
  const awaited: PendingMediaRef[] = [];
  const workspace = new WorkspaceFiles({
    read: {
      readFile: async (target) => {
        reads.push(target);
        const file = files[target];
        if (file instanceof Error) throw file;
        if (!file) throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
        return file;
      },
      findShared: async () => shared,
    },
    cwd: CWD,
    library: {
      addFile: async (bytes) => {
        added.push(bytes);
        return `content_${added.length}`;
      },
      lineOf: (contentId) => ({ line: `[图片 #${contentId}]`, pending: contentId === 'new' }),
    },
    describer: { noteStored: (input) => noted.push(input) },
    awaitDescription: (ref) => awaited.push(ref),
  });
  return { workspace, reads, added, noted, awaited };
}

describe('WorkspaceFiles', () => {
  it('puts a file into the library, with its name and how its text starts', async () => {
    const long = '雨'.repeat(3000);
    const { workspace, reads, added } = setup({
      [`${CWD}/稿子/故事.txt`]: Buffer.from('第一章'),
      [`${CWD}/long.md`]: Buffer.from(long),
      [`${CWD}/data.bin`]: Buffer.from([1, 0, 2, 3]),
      [`${CWD}/broken.txt`]: Buffer.from([0xff, 0xfe, 0x41]),
    });
    expect(await workspace.load('稿子/故事.txt')).toEqual({
      ok: true,
      file: { contentId: 'content_1', name: '故事.txt', excerpt: '第一章' },
    });
    // The absolute path names the same file.
    expect(await workspace.load(`${CWD}/long.md`)).toEqual({
      ok: true,
      file: { contentId: 'content_2', name: 'long.md', excerpt: `${'雨'.repeat(2000)}…` },
    });
    for (const name of ['data.bin', 'broken.txt']) {
      expect(await workspace.load(name)).toMatchObject({ ok: true, file: { name, excerpt: null } });
    }
    expect(reads[0]).toBe(`${CWD}/稿子/故事.txt`);
    expect(added).toHaveLength(4);
  });

  it('does not cut an emoji in half', async () => {
    const { workspace } = setup({
      [`${CWD}/emoji.txt`]: Buffer.from(`${'雨'.repeat(1999)}🌧️和更多`),
    });
    expect(await workspace.load('emoji.txt')).toMatchObject({
      file: { excerpt: `${'雨'.repeat(1999)}…` },
    });
  });

  it('refuses what is missing, outside the workspace, unreadable or empty', async () => {
    const { workspace, added } = setup({
      '/etc/passwd': Object.assign(new Error('path escapes the workspace'), { code: 'EACCES' }),
      [`${CWD}/dir`]: new Error('not a regular file'),
      [`${CWD}/empty.txt`]: Buffer.alloc(0),
    });
    const reasons = {
      'none.txt': '工作区里没有 none.txt。',
      '/shared/none.txt': '共享区域里没有 /shared/none.txt。',
      '../../etc/passwd': '../../etc/passwd 不在工作区和共享区域里。',
      dir: 'dir 读不了：not a regular file',
      'empty.txt': 'empty.txt 是空文件，不能发。',
    };
    for (const [file, reason] of Object.entries(reasons)) {
      expect(await workspace.load(file)).toEqual({ ok: false, reason });
    }
    expect(added).toEqual([]);
  });

  it('names the shared file that may be meant', async () => {
    const { workspace } = setup(
      { '/a.png': Object.assign(new Error('path escapes the workspace'), { code: 'EACCES' }) },
      '/shared/a.png',
    );
    const reasons = {
      'a.png': '工作区里没有 a.png，但是有 /shared/a.png。',
      '/shared/旧/a.png': '共享区域里没有 /shared/旧/a.png，但是有 /shared/a.png。',
      '/a.png': '/a.png 不在工作区和共享区域里，但是有 /shared/a.png。',
    };
    for (const [file, reason] of Object.entries(reasons)) {
      expect(await workspace.load(file)).toEqual({ ok: false, reason });
    }
  });

  it('has a sent picture described', () => {
    const { workspace, noted } = setup({});
    workspace.noteSent('content_1', 'msg_1');
    expect(noted).toEqual([{ contentId: 'content_1', messageId: 'msg_1', created: false }]);
  });

  it('tells what a sent picture shows, or has it told once that is known', () => {
    const { workspace, awaited } = setup({});
    expect(workspace.sentAs('known', 'msg_1')).toBe('[图片 #known]');
    expect(awaited).toEqual([]);
    expect(workspace.sentAs('new', 'msg_2')).toBe('[图片 #new]');
    expect(awaited).toEqual([{ messageId: 'msg_2', contentId: 'new', demand: 'background' }]);
  });
});
