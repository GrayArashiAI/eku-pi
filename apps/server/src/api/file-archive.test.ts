import type { SandboxEntry, SandboxListResponse } from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import type { PlaceFiles } from '../pi/sandbox-types.js';
import { archiveEntries, zipStream } from './file-archive.js';

const file = (name: string): SandboxEntry => ({
  name,
  isDirectory: false,
  byteLength: 1,
  modifiedAt: 1,
});
const folder = (name: string): SandboxEntry => ({
  ...file(name),
  isDirectory: true,
  byteLength: null,
});

/** The names in an archive of the folder `top`, which has what a disk on Windows cannot. */
async function namesIn(top: Partial<SandboxListResponse>): Promise<string[]> {
  const files: Pick<PlaceFiles, 'stat' | 'list'> = {
    stat: async (path) => folder(path),
    list: async (path) => ({ entries: [], more: 0, ...(path === 'top' && top) }),
  };
  const signal = new AbortController().signal;
  return (await archiveEntries(files as PlaceFiles, ['top'], signal)).map((entry) => entry.name);
}

describe('archiveEntries', () => {
  it('leaves out links', async () => {
    const link = { ...file('link'), byteLength: null };
    expect(await namesIn({ entries: [folder('in'), file('a.txt'), link] })).toEqual([
      'top',
      'top/in',
      'top/a.txt',
    ]);
  });

  it('refuses a folder that it cannot take whole', async () => {
    const unreadable = { ...file('x'), byteLength: null, modifiedAt: null };
    await expect(namesIn({ entries: [unreadable] })).rejects.toThrow('「top/x」读不了，不能打包');
    await expect(namesIn({ entries: [file('a\\b')] })).rejects.toThrow('「top/a\\b」读不了');
    await expect(namesIn({ entries: [file('a')], more: 1 })).rejects.toThrow('超过 5000 项');
  });

  it('has no name that begins like a drive', async () => {
    const files = { stat: async () => file('a:b.txt') } as Partial<PlaceFiles> as PlaceFiles;
    const entries = await archiveEntries(files, ['a:b.txt'], new AbortController().signal);
    expect(entries).toMatchObject([{ path: 'a:b.txt', name: 'a_b.txt' }]);
  });
});

describe('zipStream', () => {
  it('takes thousands of folders behind a file', async () => {
    const files: Pick<PlaceFiles, 'open'> = {
      open: async () =>
        ({ body: new Blob(['1']).stream() }) as Awaited<ReturnType<PlaceFiles['open']>>,
    };
    const entry = (name: string, isDirectory: boolean) => ({
      path: name,
      name,
      isDirectory,
      modifiedAt: 1_000_000_000_000,
    });
    const folders = Array.from({ length: 20_000 }, (_, i) => entry(`f${i}`, true));
    const zip = zipStream(files as PlaceFiles, [entry('a.txt', false), ...folders]);
    expect((await new Response(zip).arrayBuffer()).byteLength).toBeGreaterThan(1_000_000);
  });
});
