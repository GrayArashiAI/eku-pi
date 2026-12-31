import { describe, expect, it } from 'vitest';
import { type Dropped, droppedFiles, pathOf, pickedFiles } from './incoming.js';

type Tree = { [name: string]: Tree | string };

function entryOf(name: string, content: Tree | string): FileSystemEntry {
  if (typeof content === 'string') {
    const file = (done: (file: File) => void) => done(new File([content], name));
    return { name, isDirectory: false, file } as unknown as FileSystemEntry;
  }
  const createReader = () => {
    const left = Object.entries(content).map(([child, inside]) => entryOf(child, inside));
    // Two at a time, as a browser does with a hundred.
    return { readEntries: (done: (some: FileSystemEntry[]) => void) => done(left.splice(0, 2)) };
  };
  return { name, isDirectory: true, createReader } as unknown as FileSystemEntry;
}

/** A drop whose list is empty once its event is over, as in a browser. */
function dropOf(tree: Tree): DataTransfer {
  const items = Object.entries(tree).map(([name, content]) => ({
    kind: 'file',
    webkitGetAsEntry: () => entryOf(name, content),
    getAsFile: () => new File([typeof content === 'string' ? content : ''], name),
  }));
  queueMicrotask(() => items.splice(0));
  return { items: [{ kind: 'string' }, ...items] } as unknown as DataTransfer;
}

const seen = ({ files, folders }: Dropped) => ({
  files: files.map(pathOf),
  folders: folders.map((way) => way.join('/')),
});

describe('files from this computer', () => {
  it('are dropped with everything in their folders', async () => {
    const dropped = await droppedFiles(
      dropOf({
        'a.txt': '1',
        照片: { 'か\u3099.png': '2', '.DS_Store': '3', 旧: { 'b.png': '4', 空: {} }, 'c.png': '5' },
        空的: {},
        '.DS_Store': '6',
      }),
    );
    expect(seen(dropped)).toEqual({
      files: ['a.txt', '照片/が.png', '照片/旧/b.png', '照片/c.png', '.DS_Store'],
      folders: ['照片/旧/空', '空的'],
    });
    expect(await dropped.files[2]?.file.text()).toBe('4');
  });

  it('are picked alone or as a folder', () => {
    const inFolder = (path: string) =>
      Object.assign(new File(['x'], path.slice(path.lastIndexOf('/') + 1)), {
        webkitRelativePath: path,
      });
    const files = ['照片/a.png', '照片/旧/b.png', '照片/旧/Thumbs.db'].map(inFolder);
    expect(seen(pickedFiles(files)).files).toEqual(['照片/a.png', '照片/旧/b.png']);
    expect(seen(pickedFiles([inFolder('a.png')])).files).toEqual(['a.png']);
  });
});
