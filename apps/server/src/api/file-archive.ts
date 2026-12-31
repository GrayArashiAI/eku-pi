import { type Duplex, Readable } from 'node:stream';
import { SANDBOX_MAX_LISTED_ENTRIES, type SandboxEntry } from '@eku-pi/shared';
import yazl from 'yazl';
import { SandboxAbortedError } from '../pi/sandbox-ops.js';
import type { PlaceFiles } from '../pi/sandbox-types.js';
import { HttpError } from '../util/http-error.js';
import { numberedName, outermost, shownTypeOf } from './file-paths.js';

interface ArchiveEntry {
  /** In the place. */
  path: string;
  /** In the archive. */
  name: string;
  isDirectory: boolean;
  modifiedAt: number | null;
}

/**
 * What goes into an archive of the paths, each folder with everything in it. All of it is looked
 * up before the first byte goes out, while a refusal can still be told.
 */
export async function archiveEntries(
  files: PlaceFiles,
  paths: readonly string[],
  signal: AbortSignal,
): Promise<ArchiveEntry[]> {
  const found: ArchiveEntry[] = [];
  const add = (path: string, name: string, entry: SandboxEntry) => {
    const isOther = !entry.isDirectory && entry.byteLength === null;
    // A link and the like stay out. What the sandbox cannot look at has no time either.
    if (isOther && entry.modifiedAt !== null) return;
    if (isOther || entry.name.includes('\\')) {
      throw new HttpError(403, `「${path}」读不了，不能打包`);
    }
    // yazl takes `a:` for a drive of Windows, which could not hold such a name.
    const safe = name.replace(/^([a-z]):/i, '$1_');
    found.push({ path, name: safe, isDirectory: entry.isDirectory, modifiedAt: entry.modifiedAt });
  };

  const taken = new Set<string>();
  for (const path of outermost(paths)) {
    const entry = await files.stat(path);
    if (entry === null) throw new HttpError(404, `找不到「${path}」`);
    let name = entry.name;
    // Some systems take `A.png` and `a.png` for the same.
    for (let n = 2; taken.has(name.toLowerCase()); n += 1) {
      name = numberedName(entry.name, n, entry.isDirectory);
    }
    taken.add(name.toLowerCase());
    add(path, name, entry);
  }
  // What is in a folder comes behind it, so this walk gets to every folder below.
  for (const folder of found) {
    if (!folder.isDirectory) continue;
    if (signal.aborted) throw new SandboxAbortedError();
    const { entries, more } = await files.list(folder.path, SANDBOX_MAX_LISTED_ENTRIES);
    if (more > 0) {
      const limit = SANDBOX_MAX_LISTED_ENTRIES;
      throw new HttpError(400, `「${folder.path}」里有超过 ${limit} 项，不能打包`);
    }
    for (const entry of entries) {
      add(`${folder.path}/${entry.name}`, `${folder.name}/${entry.name}`, entry);
    }
  }
  return found;
}

/**
 * The zip as it is made, one file at a time and no faster than it is read. A file that fails breaks
 * it off, so that nobody takes it for complete; cancelling it ends the sandbox's request.
 */
export function zipStream(
  files: PlaceFiles,
  entries: readonly ArchiveEntry[],
): ReadableStream<Uint8Array> {
  const zip = new yazl.ZipFile();
  const out = zip.outputStream as Duplex;
  const fail = (err: Error) => out.destroy(err);
  const ended = new AbortController();
  out.once('close', () => ended.abort());
  zip.on('error', fail);
  const timeOf = ({ modifiedAt }: ArchiveEntry) =>
    modifiedAt === null ? {} : { mtime: new Date(modifiedAt) };
  // First, because yazl writes the folders that wait behind a file by calling itself for each,
  // and thousands of them overflow the stack.
  for (const entry of entries) {
    if (entry.isDirectory) zip.addEmptyDirectory(entry.name, timeOf(entry));
  }
  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const { path, name } = entry;
    // Pictures, sound and video are compressed already.
    const options = { ...timeOf(entry), compress: shownTypeOf(name) === undefined };
    zip.addReadStreamLazy(name, options, (give) => {
      void files.open(path, { signal: ended.signal }).then(({ body }) => {
        const source = Readable.fromWeb(body);
        source.on('error', fail);
        give(null, source);
      }, fail);
    });
  }
  zip.end();
  return Readable.toWeb(out) as ReadableStream<Uint8Array>;
}
