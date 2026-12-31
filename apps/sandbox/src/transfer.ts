import type fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { SHARED_PLACE } from '@eku-pi/shared';
import {
  entryCharge,
  isInsideDir,
  type JailedPath,
  lstatOrNull,
  resolveJailedPath,
  SandboxRequestError,
  temporaryPath,
  type WorkspaceUsage,
} from './fs-ops.js';
import { DIR_MODE, FILE_MODE, removeTree, walkTree } from './tree.js';

/** A path as the place `entityId` names it. */
interface RequestedPath {
  entityId: string;
  path: string;
}

/**
 * Copies or moves a file or a folder; the caller holds the locks of both places. Folders missing
 * above `to` are created, as they are for a write.
 */
export async function sandboxTransfer(
  workspacesRoot: string,
  from: RequestedPath,
  to: RequestedPath,
  move: boolean,
  usage: WorkspaceUsage,
): Promise<{ skipped: number }> {
  const source = resolveJailedPath(workspacesRoot, from.entityId, from.path, {
    forWriting: move,
    linkItself: true,
  });
  const target = resolveJailedPath(workspacesRoot, to.entityId, to.path, {
    forWriting: true,
    linkItself: true,
  });
  if (source.relative === '') {
    throw new SandboxRequestError('a place itself cannot be copied or moved', 400);
  }
  const stat = await lstatOrNull(source.target);
  if (stat === null) throw new SandboxRequestError(`no such file or folder: ${from.path}`, 404);
  if ((await lstatOrNull(target.target)) !== null) {
    throw new SandboxRequestError(`there is something at ${to.path} already`, 409);
  }
  if (stat.isDirectory() && isInsideDir(source.target, target.target)) {
    throw new SandboxRequestError(`a folder cannot go into itself: ${to.path}`, 400);
  }

  if (move && source.place === target.place) {
    await usage.assertCanMkdir(target.place, target.top, path.dirname(target.target));
    try {
      await putInPlace(source.target, target);
    } finally {
      usage.invalidate(target.place);
    }
    return { skipped: 0 };
  }

  const skipped = await copy(workspacesRoot, source.target, target, usage);
  if (move && skipped === 0) {
    try {
      await removeTree(source.target);
    } finally {
      usage.invalidate(source.place);
    }
  }
  return { skipped };
}

async function putInPlace(from: string, to: JailedPath): Promise<void> {
  await fsp.mkdir(path.dirname(to.target), { recursive: true, mode: DIR_MODE });
  await fsp.rename(from, to.target);
}

/**
 * Copies to the side first, so that a copy that fails leaves nothing in the place. Returns how many
 * entries were neither a file nor a folder and stayed behind.
 */
async function copy(
  workspacesRoot: string,
  source: string,
  target: JailedPath,
  usage: WorkspaceUsage,
): Promise<number> {
  let bytes = 0;
  let copied = 0;
  let skipped = 0;
  for await (const { stat } of walkTree(source)) {
    if (stat.isFile() || stat.isDirectory()) {
      bytes += entryCharge(stat);
      copied++;
    } else skipped++;
  }
  if (copied === 0) return skipped;
  await usage.assertCanWrite(target.place, target.top, target.target, bytes, copied - 1);

  const temporary = temporaryPath(workspacesRoot);
  const above = Buffer.byteLength(source);
  try {
    for await (const { path: from, stat } of walkTree(source)) {
      const to = Buffer.concat([Buffer.from(temporary), from.subarray(above)]);
      if (stat.isDirectory()) await fsp.mkdir(to, { mode: DIR_MODE });
      else if (stat.isFile()) await copyFile(from, to, stat, target.place);
    }
    await putInPlace(temporary, target);
  } catch (err) {
    // What this leaves behind goes at the next start.
    await removeTree(temporary).catch(() => {});
    throw err;
  } finally {
    usage.invalidate(target.place);
  }
  return skipped;
}

/**
 * Always the bytes, never a link or a rename from another place: a run may have a second link to
 * the file in its workspace, through which it could go on changing the one in the other place.
 */
async function copyFile(from: Buffer, to: Buffer, stat: fs.Stats, place: string): Promise<void> {
  await fsp.copyFile(from, to);
  await fsp.chmod(to, place === SHARED_PLACE ? FILE_MODE : FILE_MODE | (stat.mode & 0o100));
  await fsp.utimes(to, stat.atime, stat.mtime);
}
