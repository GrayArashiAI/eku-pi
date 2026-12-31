/** A file from this computer, with the folders it is in from the one that takes it. */
export interface Incoming {
  file: File;
  way: readonly string[];
}

/** What was picked, pasted or dropped. */
export interface Dropped {
  files: readonly Incoming[];
  /** The way to every folder with nothing in it. */
  folders: ReadonlyArray<readonly string[]>;
}

/** What systems leave in folders for themselves. */
const LEFTOVERS = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

/** The name the server gives a file or folder: macOS sends 「が」 as two characters. */
export const storedName = (name: string) => name.normalize('NFC').trim();

/** From the folder that takes it. */
export const pathOf = ({ file, way }: Incoming) => [...way, storedName(file.name)].join('/');

/** The files of a file picker; those of a folder say themselves where in it they are. */
export function pickedFiles(files: Iterable<File>): Dropped {
  return {
    files: [...files].flatMap((file) => {
      const way = file.webkitRelativePath.split('/').slice(0, -1).map(storedName);
      return way.length > 0 && LEFTOVERS.has(file.name) ? [] : [{ file, way }];
    }),
    folders: [],
  };
}

const isFolder = (entry: FileSystemEntry | null): entry is FileSystemDirectoryEntry =>
  entry?.isDirectory === true;

async function entriesIn(folder: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = folder.createReader();
  const all: FileSystemEntry[] = [];
  for (;;) {
    // Browsers give a hundred at a time, and none after the last.
    const some = await new Promise<FileSystemEntry[]>((resolve, reject) =>
      reader.readEntries(resolve, reject),
    );
    if (some.length === 0) return all;
    all.push(...some);
  }
}

/** What is dropped or pasted, with everything in its folders. */
export async function droppedFiles({ items }: DataTransfer): Promise<Dropped> {
  const files: Incoming[] = [];
  const folders: string[][] = [];
  const walk = async (folder: FileSystemDirectoryEntry, before: readonly string[]) => {
    const way = [...before, storedName(folder.name)];
    const entries = await entriesIn(folder);
    if (entries.length === 0) folders.push(way);
    for (const entry of entries) {
      if (isFolder(entry)) await walk(entry, way);
      else if (!LEFTOVERS.has(entry.name)) {
        const file = await new Promise<File>((resolve, reject) =>
          (entry as FileSystemFileEntry).file(resolve, reject),
        );
        files.push({ file, way });
      }
    }
  };
  // All of them before anything is waited for: the browser empties the list after the event.
  const taken = [...items].flatMap((item) =>
    item.kind === 'file' ? [{ entry: item.webkitGetAsEntry(), file: item.getAsFile() }] : [],
  );
  for (const { entry, file } of taken) {
    if (isFolder(entry)) await walk(entry, []);
    else if (file) files.push({ file, way: [] });
  }
  return { files, folders };
}
