import type fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

/** What the daemon gives everything it creates; the runs share its uid. */
export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;

export function isErrno(err: unknown, ...codes: string[]): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    typeof err.code === 'string' &&
    codes.includes(err.code)
  );
}

export interface TreeEntry {
  /** As bytes: a run may use names that are not UTF-8, and one decoded and encoded again names nothing. */
  path: Buffer;
  stat: fs.Stats;
}

/** Entries that are lstat-ed together. */
const WALK_BATCH = 256;

/**
 * A file or folder and everything below it, each folder before what is in it. Links are not
 * followed, and what vanishes meanwhile is left out. A folder is read only after the caller has
 * dealt with it, which may be what makes it readable.
 */
export async function* walkTree(
  top: string,
  { skipUnreadable = false } = {},
): AsyncGenerator<TreeEntry> {
  const readable = async <T>(read: Promise<T>): Promise<T | null> => {
    try {
      return await read;
    } catch (err) {
      if (skipUnreadable || isErrno(err, 'ENOENT', 'ENOTDIR')) return null;
      throw err;
    }
  };
  const folders: Buffer[] = [];
  const first = { path: Buffer.from(top), stat: await readable(fsp.lstat(top)) };
  if (first.stat === null) return;
  yield { path: first.path, stat: first.stat };
  if (first.stat.isDirectory()) folders.push(first.path);
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    const parent = Buffer.concat([folder, Buffer.from(path.sep)]);
    const names = (await readable(fsp.readdir(folder, { encoding: 'buffer' }))) ?? [];
    for (let i = 0; i < names.length; i += WALK_BATCH) {
      const paths = names.slice(i, i + WALK_BATCH).map((name) => Buffer.concat([parent, name]));
      const stats = await Promise.all(paths.map((entry) => readable(fsp.lstat(entry))));
      for (const [at, stat] of stats.entries()) {
        if (stat === null) continue;
        const entry = { path: paths[at] as Buffer, stat };
        yield entry;
        if (stat.isDirectory()) folders.push(entry.path);
      }
    }
  }
}

/**
 * Gives a folder and everything in it the modes the daemon creates it with. Landlock does not cover
 * chmod, so a run can change those of any file of its uid that it can name, the shared ones too,
 * and only of those: what belongs to another uid is left alone.
 */
export async function restoreModes(top: string): Promise<void> {
  const uid = process.getuid?.();
  for await (const { path: entry, stat } of walkTree(top, { skipUnreadable: true })) {
    const mode = stat.isDirectory() ? DIR_MODE : stat.isFile() ? FILE_MODE : null;
    // chmod would follow a link. None can take the place of the entry since the lstat: a run
    // creates nothing where this is used, and the daemon creates no links.
    if (mode === null || stat.uid !== uid || (stat.mode & 0o7777) === mode) continue;
    // It may be gone already, or be one that the file system lets nobody change, a run included.
    await fsp.chmod(entry, mode).catch(() => {});
  }
}

/** Deletes a file or a whole folder, also one with folders that a run made read-only. */
export async function removeTree(target: string): Promise<void> {
  try {
    await fsp.rm(target, { recursive: true });
  } catch (err) {
    if (!isErrno(err, 'EACCES', 'EPERM')) throw err;
    await restoreModes(target);
    await fsp.rm(target, { recursive: true });
  }
}
