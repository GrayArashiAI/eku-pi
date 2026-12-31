import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  placeSchema,
  SANDBOX_LISTED_ENTRIES,
  type SandboxEntry,
  type SandboxFindResponse,
  type SandboxListResponse,
  type SandboxUsageResponse,
  SHARED_PLACE,
  SHARED_ROOT,
} from '@eku-pi/shared';
import { RUN_TMP_DIR_NAME } from './config.js';
import { DIR_MODE, FILE_MODE, isErrno, removeTree } from './tree.js';

export class SandboxSecurityError extends Error {
  readonly statusCode = 403;
  constructor(message: string) {
    super(message);
    this.name = 'SandboxSecurityError';
  }
}

export class SandboxRequestError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 404 | 409 | 413 | 416 | 507,
  ) {
    super(message);
    this.name = 'SandboxRequestError';
  }
}

// Windows has neither O_NOFOLLOW nor O_NONBLOCK; there the lstat walk in resolveJailedPath is the
// only symlink guard and a FIFO cannot exist, which is acceptable because Windows only runs the
// tests. The container is always Linux.
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
// A FIFO opened without it blocks until a peer opens the other end, and only a bash run could,
// which cannot start while the entity lock is held by the blocked call.
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

/** The workspaces as the model sees them; it is the real path in the container. */
const VIRTUAL_WORKSPACES_ROOT = '/workspaces';

/** The place as the messages name it. */
function nameOf(place: string): string {
  return place === SHARED_PLACE ? 'the shared folder' : 'the workspace';
}

export function isInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = path.relative(baseDir, targetPath);
  // Only a whole `..` component leaves the base; a name such as `..notes` is inside it.
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Creates a folder of the daemon's on first use and restores its mode: Landlock does not cover
 * chmod, so a run can take the daemon's own access away (chmod -R 644 .), and only the daemon can
 * give it back. In the container the shared folder and the parent of the TMPDIRs belong to root
 * (see the entrypoint): neither a run nor the daemon can change their modes.
 */
export function ensureDirectory(dir: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory()) {
    throw new SandboxSecurityError(`${path.basename(dir)} is not a directory`);
  }
  if (stat.uid === process.getuid?.() && (stat.mode & 0o7777) !== DIR_MODE) {
    fs.chmodSync(dir, DIR_MODE);
  }
  return fs.realpathSync(dir);
}

/** The top of a place, as a real path. */
export function ensurePlace(workspacesRoot: string, place: string): string {
  if (!placeSchema.safeParse(place).success) {
    throw new SandboxSecurityError(`invalid entityId: ${place}`);
  }
  return ensureDirectory(path.resolve(workspacesRoot, place));
}

/**
 * A new path next to the TMPDIRs of the runs, which no run can reach: what is written there gets
 * its place only once it is complete. What a dying daemon leaves is cleared with the TMPDIRs.
 */
export function temporaryPath(workspacesRoot: string): string {
  const parent = ensureDirectory(path.resolve(workspacesRoot, RUN_TMP_DIR_NAME));
  return path.join(parent, crypto.randomBytes(8).toString('hex'));
}

/**
 * The place a requested path is in, and the path from its top. Accepted forms: relative to the top
 * of the requesting place, absolute under /workspaces/<place>, and the shared folder as /shared or
 * /workspaces/shared. pi resolves paths with the host's path module, so on a Windows dev host they
 * arrive as D:\workspaces\<place>\...; the drive letter is stripped for that case. Anywhere else a
 * backslash is a part of a name, as it is on Linux: a path that is taken apart at one leads to
 * another file than the one that was listed.
 */
function locate(requester: string, requestedPath: string): { place: string; relative: string } {
  const slashed = /^[A-Za-z]:\\/.test(requestedPath)
    ? requestedPath.replace(/\\/g, '/')
    : requestedPath;
  const noDrive = slashed.replace(/^[A-Za-z]:(?=\/)/, '');
  let place = requester;
  let relative = noDrive;
  if (noDrive.startsWith('/')) {
    const roots = [
      { top: `${VIRTUAL_WORKSPACES_ROOT}/${requester}`, of: requester },
      { top: `${VIRTUAL_WORKSPACES_ROOT}/${SHARED_PLACE}`, of: SHARED_PLACE },
      { top: SHARED_ROOT, of: SHARED_PLACE },
    ];
    const root = roots.find(({ top }) => noDrive === top || noDrive.startsWith(`${top}/`));
    if (root === undefined) {
      throw new SandboxSecurityError(
        `absolute paths outside the workspace are not allowed: ${requestedPath}`,
      );
    }
    place = root.of;
    relative = noDrive.slice(root.top.length);
  } else if (/^[A-Za-z]:/.test(slashed)) {
    throw new SandboxSecurityError(`drive-relative paths are not allowed: ${requestedPath}`);
  }
  const normalized = path.posix.normalize(`./${relative}`).replace(/\/+$/, '');
  if (normalized === '..' || normalized.startsWith('../')) {
    throw new SandboxSecurityError(`path escapes ${nameOf(place)}: ${requestedPath}`);
  }
  return { place, relative: normalized === '.' ? '' : normalized };
}

/** A requested path on the disk. */
export interface JailedPath {
  /** Whose file it is: for a path of a chat below /shared, not the chat. */
  place: string;
  /** The real path of the top of the place. */
  top: string;
  /** From the top; '' for the top itself. */
  relative: string;
  target: string;
}

/**
 * Resolves a requested path inside its place, checking every existing component with lstat. A
 * symlink in the middle is followed only when its target stays inside the place; a symlink as the
 * last component is rejected, so a later open with O_NOFOLLOW cannot be redirected either (a
 * dangling link to another workspace would otherwise be created through on write), unless
 * `linkItself` asks for the link and the caller does not follow it. Missing trailing components
 * are allowed, for writes and mkdir. `forWriting` refuses the shared folder to everybody but the
 * shared place itself.
 */
export function resolveJailedPath(
  workspacesRoot: string,
  requester: string,
  requestedPath: string,
  { forWriting = false, linkItself = false } = {},
): JailedPath {
  const { place, relative } = locate(requester, requestedPath);
  if (forWriting && place !== requester) {
    throw new SandboxSecurityError(
      `${SHARED_ROOT} is read-only; write to the workspace instead: ${requestedPath}`,
    );
  }
  const top = ensurePlace(workspacesRoot, place);
  const at = (target: string): JailedPath => ({ place, top, relative, target });
  if (relative === '') return at(top);
  const parts = relative.split('/');
  let current = top;
  for (let i = 0; i < parts.length; i++) {
    const next = path.join(current, parts[i] as string);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(next);
    } catch (err) {
      if (isErrno(err, 'ENOENT', 'ENOTDIR')) return at(path.join(next, ...parts.slice(i + 1)));
      throw err;
    }
    if (stat.isSymbolicLink()) {
      if (i === parts.length - 1) {
        if (linkItself) return at(next);
        throw new SandboxSecurityError(`symbolic links are not followed: ${requestedPath}`);
      }
      const target = fs.realpathSync(next);
      if (!isInsideDir(top, target)) {
        throw new SandboxSecurityError(`symlink leaves ${nameOf(place)}: ${requestedPath}`);
      }
      current = target;
      continue;
    }
    current = next;
  }
  return at(current);
}

/** An existing directory inside its place, as a real path. */
export function resolveJailedDirectory(
  workspacesRoot: string,
  requester: string,
  requestedPath: string,
): string {
  const { target } = resolveJailedPath(workspacesRoot, requester, requestedPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(target);
  } catch {
    throw new SandboxRequestError(`no such directory: ${requestedPath}`, 404);
  }
  if (!stat.isDirectory()) {
    throw new SandboxRequestError(`not a directory: ${requestedPath}`, 400);
  }
  return target;
}

export function detectImageMimeFromBuffer(buf: Buffer): string | null {
  if (
    buf.length >= 8 &&
    buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 6) {
    const hdr = buf.subarray(0, 6).toString('ascii');
    if (hdr === 'GIF87a' || hdr === 'GIF89a') return 'image/gif';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

/** Bytes the mime sniff looks at; every signature above fits. */
const MIME_SNIFF_BYTES = 16;

/**
 * Opens a workspace file without blocking and without following a symlink leaf, and refuses
 * anything but a regular file. O_NONBLOCK makes open return at once on a FIFO (or fail with
 * ENXIO for a write end without a reader, and for a socket); the fstat check then rejects it.
 */
async function openRegularFile(
  target: string,
  flags: number,
  requestedPath: string,
): Promise<fsp.FileHandle> {
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(target, flags | O_NOFOLLOW | O_NONBLOCK, FILE_MODE);
  } catch (err) {
    if (isErrno(err, 'ENXIO')) {
      throw new SandboxRequestError(`not a regular file: ${requestedPath}`, 400);
    }
    throw err;
  }
  try {
    if (!(await handle.stat()).isFile()) {
      throw new SandboxRequestError(`not a regular file: ${requestedPath}`, 400);
    }
  } catch (err) {
    await handle.close();
    throw err;
  }
  return handle;
}

export async function sandboxReadFile(
  workspacesRoot: string,
  requester: string,
  requestedPath: string,
  encoding: 'utf8' | 'base64',
  maxReadBytes: number,
): Promise<{ data: string; byteLength: number; mimeType: string | null }> {
  const { target } = resolveJailedPath(workspacesRoot, requester, requestedPath);
  const handle = await openRegularFile(target, fs.constants.O_RDONLY, requestedPath);
  try {
    const stat = await handle.stat();
    if (stat.size > maxReadBytes) {
      throw new SandboxRequestError(
        `file is ${stat.size} bytes, larger than the ${maxReadBytes}-byte read limit: ${requestedPath}`,
        413,
      );
    }
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const content = buf.subarray(0, offset);
    return {
      data: content.toString(encoding),
      byteLength: content.byteLength,
      mimeType: detectImageMimeFromBuffer(content.subarray(0, MIME_SNIFF_BYTES)),
    };
  } finally {
    await handle.close();
  }
}

export interface OpenedFile {
  /** Of the whole file. */
  size: number;
  modifiedAt: number;
  /** What the body has. */
  byteLength: number;
  body: ReadableStream<Uint8Array> | null;
}

/**
 * Opens a file whose bytes are read later. The file stays the one that was opened, so nothing has
 * to hold it in place meanwhile; the body closes it when it ends, fails or is cancelled.
 */
export async function sandboxOpenFile(
  workspacesRoot: string,
  requester: string,
  requestedPath: string,
  range: { start?: number | undefined; end?: number | undefined },
): Promise<OpenedFile> {
  const { target } = resolveJailedPath(workspacesRoot, requester, requestedPath);
  const handle = await openRegularFile(target, fs.constants.O_RDONLY, requestedPath);
  try {
    const { size, mtimeMs } = await handle.stat();
    const start = range.start ?? 0;
    const end = Math.min(range.end ?? size - 1, size - 1);
    if (range.end !== undefined && range.end < start) {
      throw new SandboxRequestError(`the range ends before it starts: ${requestedPath}`, 400);
    }
    if (range.start !== undefined && start >= size) {
      throw new SandboxRequestError(`the file has only ${size} bytes: ${requestedPath}`, 416);
    }
    const byteLength = end - start + 1;
    const body = byteLength > 0 ? fileBody(handle, start, end + 1) : null;
    if (body === null) await handle.close();
    return { size, modifiedAt: Math.trunc(mtimeMs), byteLength, body };
  } catch (err) {
    await handle.close();
    throw err;
  }
}

const BODY_CHUNK_BYTES = 256 * 1024;

/** The bytes from `position` up to `end`, each read when the reader asks for more. */
function fileBody(
  handle: fsp.FileHandle,
  position: number,
  end: number,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const chunk = Buffer.allocUnsafe(Math.min(BODY_CHUNK_BYTES, end - position));
          const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
          // The length was promised in the headers, so the connection has to break.
          if (bytesRead === 0) throw new Error('the file became shorter while it was read');
          position += bytesRead;
          controller.enqueue(chunk.subarray(0, bytesRead));
          if (position < end) return;
          await handle.close();
          controller.close();
        } catch (err) {
          await handle.close();
          throw err;
        }
      },
      cancel: () => handle.close(),
    },
    { highWaterMark: 0 },
  );
}

export async function sandboxWriteFile(
  workspacesRoot: string,
  requester: string,
  requestedPath: string,
  data: string,
  encoding: 'utf8' | 'base64',
  usage: WorkspaceUsage,
): Promise<{ ok: true; byteLength: number }> {
  const { place, top, target } = resolveJailedPath(workspacesRoot, requester, requestedPath, {
    forWriting: true,
  });
  const buf = Buffer.from(data, encoding);
  await usage.assertCanWrite(place, top, target, buf.byteLength);
  try {
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: DIR_MODE });
    if (place === SHARED_PLACE) await replaceFile(workspacesRoot, target, buf, requestedPath);
    else await overwriteFile(target, buf, requestedPath);
  } finally {
    usage.invalidate(place);
  }
  return { ok: true, byteLength: buf.byteLength };
}

async function overwriteFile(target: string, buf: Buffer, requestedPath: string): Promise<void> {
  // Truncated only once the file is known to be regular, never through O_TRUNC at open.
  const handle = await openRegularFile(
    target,
    fs.constants.O_WRONLY | fs.constants.O_CREAT,
    requestedPath,
  );
  try {
    await handle.truncate(0);
    await handle.writeFile(buf);
  } finally {
    await handle.close();
  }
}

/** Puts a whole new file in place, since other chats read the shared ones meanwhile. */
async function replaceFile(
  workspacesRoot: string,
  target: string,
  buf: Buffer,
  requestedPath: string,
): Promise<void> {
  const existing = await lstatOrNull(target);
  if (existing !== null && !existing.isFile()) {
    throw new SandboxRequestError(`not a regular file: ${requestedPath}`, 400);
  }
  const temporary = temporaryPath(workspacesRoot);
  try {
    await fsp.writeFile(temporary, buf, { flag: 'wx', mode: FILE_MODE });
    await fsp.rename(temporary, target);
  } catch (err) {
    await fsp.rm(temporary, { force: true });
    throw err;
  }
}

export async function sandboxAccess(
  workspacesRoot: string,
  requester: string,
  requestedPath: string,
  mode: 'exists' | 'read' | 'write',
): Promise<{ ok: boolean; isDirectory?: boolean; byteLength?: number }> {
  const { target } = resolveJailedPath(workspacesRoot, requester, requestedPath, {
    forWriting: mode === 'write',
  });
  const flag =
    mode === 'write'
      ? fs.constants.R_OK | fs.constants.W_OK
      : mode === 'read'
        ? fs.constants.R_OK
        : fs.constants.F_OK;
  try {
    await fsp.access(target, flag);
  } catch {
    return { ok: false };
  }
  const stat = await fsp.lstat(target);
  return { ok: true, isDirectory: stat.isDirectory(), byteLength: stat.size };
}

/** null when there is nothing. */
export async function lstatOrNull(target: string): Promise<fs.Stats | null> {
  try {
    return await fsp.lstat(target);
  } catch (err) {
    if (isErrno(err, 'ENOENT', 'ENOTDIR')) return null;
    throw err;
  }
}

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : 1);

/** What a listing says about an entry, whose stat is null when it cannot be measured. */
function describeEntry(name: string, isDirectory: boolean, stat: fs.Stats | null): SandboxEntry {
  return {
    name,
    isDirectory,
    byteLength: stat?.isFile() ? stat.size : null,
    modifiedAt: stat ? Math.trunc(stat.mtimeMs) : null,
  };
}

export async function sandboxList(
  workspacesRoot: string,
  requester: string,
  requestedPath: string,
  limit = SANDBOX_LISTED_ENTRIES,
): Promise<SandboxListResponse> {
  const target = resolveJailedDirectory(workspacesRoot, requester, requestedPath);
  const found = await fsp.readdir(target, { withFileTypes: true });
  const entries = found
    .sort(byName)
    .slice(0, limit)
    .map(async (entry) => {
      // A directory without the x bit gives its names, but nothing about them.
      const stat = await fsp.lstat(path.join(target, entry.name)).catch(() => null);
      return describeEntry(entry.name, entry.isDirectory(), stat);
    });
  return { entries: await Promise.all(entries), more: Math.max(0, found.length - limit) };
}

/** One entry as a listing has it, so of a symlink the link itself. */
export async function sandboxStat(
  workspacesRoot: string,
  requester: string,
  requestedPath: string,
): Promise<{ entry: SandboxEntry | null }> {
  const { target, relative } = resolveJailedPath(workspacesRoot, requester, requestedPath, {
    linkItself: true,
  });
  const stat = await lstatOrNull(target);
  const name = path.posix.basename(relative);
  return { entry: stat && describeEntry(name, stat.isDirectory(), stat) };
}

/** Names one search looks at, so that a huge tree cannot keep the place locked for long. */
const MAX_SEARCHED_ENTRIES = 200_000;

/** The folders near the top come first. */
export async function sandboxFind(
  workspacesRoot: string,
  place: string,
  query: string,
  limit: number,
): Promise<SandboxFindResponse> {
  const top = ensurePlace(workspacesRoot, place);
  const wanted = query.toLowerCase();
  const entries: SandboxFindResponse['entries'] = [];
  let searched = 0;
  const folders = [''];
  for (const folder of folders) {
    // A folder that cannot be read is left out: a run may have locked it, or its name is not UTF-8.
    const found = await fsp
      .readdir(path.join(top, folder), { withFileTypes: true })
      .catch(() => []);
    searched += found.length;
    if (searched > MAX_SEARCHED_ENTRIES) return { entries, more: true };
    for (const entry of found.sort(byName)) {
      const relative = folder === '' ? entry.name : `${folder}/${entry.name}`;
      // Of a symlink this is false, so none is followed.
      if (entry.isDirectory()) folders.push(relative);
      if (!entry.name.toLowerCase().includes(wanted)) continue;
      if (entries.length === limit) return { entries, more: true };
      const stat = await fsp.lstat(path.join(top, relative)).catch(() => null);
      entries.push({ ...describeEntry(entry.name, entry.isDirectory(), stat), path: relative });
    }
  }
  return { entries, more: false };
}

/** Deletes a file, or a directory with everything in it; of a symlink the link itself. */
export async function sandboxRemove(
  workspacesRoot: string,
  requester: string,
  requestedPath: string,
  usage: WorkspaceUsage,
): Promise<{ ok: true }> {
  const { place, relative, target } = resolveJailedPath(workspacesRoot, requester, requestedPath, {
    forWriting: true,
    linkItself: true,
  });
  if (relative === '') {
    throw new SandboxRequestError(`${nameOf(place)} itself cannot be deleted`, 400);
  }
  try {
    await removeTree(target);
  } finally {
    usage.invalidate(place);
  }
  return { ok: true };
}

export async function sandboxMkdir(
  workspacesRoot: string,
  requester: string,
  requestedPath: string,
  usage: WorkspaceUsage,
): Promise<{ ok: true }> {
  const { place, top, target } = resolveJailedPath(workspacesRoot, requester, requestedPath, {
    forWriting: true,
  });
  await usage.assertCanMkdir(place, top, target);
  try {
    await fsp.mkdir(target, { recursive: true, mode: DIR_MODE });
  } finally {
    usage.invalidate(place);
  }
  return { ok: true };
}

export async function sandboxUsage(
  workspacesRoot: string,
  place: string,
  usage: WorkspaceUsage,
): Promise<SandboxUsageResponse> {
  const measured = await usage.measure(place, ensurePlace(workspacesRoot, place));
  return {
    byteLength: measured.kind === 'counted' ? measured.bytes : null,
    quotaBytes: usage.limits.quotaBytes,
  };
}

export interface WorkspaceLimits {
  /** Disk space of everything below the workspace root; see entryCharge. */
  quotaBytes: number;
  /** Files, directories, links and every other entry below the workspace root. */
  maxEntries: number;
}

/**
 * One walk of a workspace. `over` means the walk stopped as soon as a limit was passed, so its
 * totals are unknown; `unreadable` means some entry could not be measured, which counts as over
 * quota, so a run cannot hide files from the quota with chmod or paths too long to stat.
 */
export type WorkspaceMeasure =
  | { kind: 'counted'; bytes: number; entries: number }
  | { kind: 'over'; limit: 'bytes' | 'entries' }
  | { kind: 'unreadable'; code: string };

/**
 * Usage of each place, cached until the next change of its files, which all happen under the lock
 * of the place. Over quota, requests that would add anything are refused, and bash runs can only
 * delete and shrink (see buildConfinement).
 */
export class WorkspaceUsage {
  private readonly cache = new Map<string, WorkspaceMeasure>();

  constructor(readonly limits: WorkspaceLimits) {
    for (const [name, value] of Object.entries(limits)) {
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new Error(`${name} must be a positive integer: ${value}`);
      }
    }
  }

  async measure(place: string, top: string): Promise<WorkspaceMeasure> {
    const cached = this.cache.get(place);
    if (cached !== undefined) return cached;
    const measured = await measureTree([top], this.limits);
    this.cache.set(place, measured);
    return measured;
  }

  /** Why the place takes no more data, or null when it is within its limits. */
  async overQuotaReason(place: string, top: string): Promise<string | null> {
    return this.reasonFor(await this.measure(place, top), nameOf(place));
  }

  /**
   * The same check over several trees together, measured now and not cached: a run's workspace
   * and TMPDIR while the run may still be writing to them.
   */
  async overQuotaReasonNow(roots: readonly string[]): Promise<string | null> {
    return this.reasonFor(await measureTree(roots, this.limits), 'the workspace');
  }

  /** `below` is how many entries come with target, in it, when it is a folder. */
  async assertCanWrite(
    place: string,
    top: string,
    target: string,
    newBytes: number,
    below = 0,
  ): Promise<void> {
    const measured = await this.counted(place, top);
    const existing = await lstatOrNull(target);
    const replaced = existing === null ? 0 : entryCharge(existing);
    const added = (existing === null ? await missingEntries(top, target) : 0) + below;
    if (measured.entries + added > this.limits.maxEntries) {
      throw new SandboxRequestError(this.entriesMessage(nameOf(place)), 507);
    }
    // Replacing a file counts only the difference, so shrinking one is allowed even when full.
    if (measured.bytes - replaced + newBytes > this.limits.quotaBytes) {
      throw new SandboxRequestError(this.bytesMessage(nameOf(place)), 507);
    }
  }

  /** A mkdir that creates nothing is always allowed; one that does needs room for it. */
  async assertCanMkdir(place: string, top: string, target: string): Promise<void> {
    const added = await missingEntries(top, target);
    if (added === 0) return;
    const measured = await this.counted(place, top);
    if (measured.bytes >= this.limits.quotaBytes) {
      throw new SandboxRequestError(this.bytesMessage(nameOf(place)), 507);
    }
    if (measured.entries + added > this.limits.maxEntries) {
      throw new SandboxRequestError(this.entriesMessage(nameOf(place)), 507);
    }
  }

  invalidate(place: string): void {
    this.cache.delete(place);
  }

  private async counted(place: string, top: string): Promise<{ bytes: number; entries: number }> {
    const measured = await this.measure(place, top);
    if (measured.kind !== 'counted') {
      throw new SandboxRequestError(this.reasonFor(measured, nameOf(place)) as string, 507);
    }
    return measured;
  }

  private reasonFor(measured: WorkspaceMeasure, name: string): string | null {
    switch (measured.kind) {
      case 'unreadable':
        if (measured.code === 'EACCES' || measured.code === 'EPERM') {
          return `${name} contains a directory the sandbox cannot read; restore its permissions first`;
        }
        if (measured.code === 'ENAMETOOLONG') {
          return `${name} contains paths too long for the sandbox to measure; delete the deeply nested directories first`;
        }
        return `the sandbox cannot measure ${name} (${measured.code}); delete what it cannot read first`;
      case 'over':
        return measured.limit === 'bytes' ? this.bytesMessage(name) : this.entriesMessage(name);
      case 'counted':
        if (measured.bytes >= this.limits.quotaBytes) return this.bytesMessage(name);
        if (measured.entries >= this.limits.maxEntries) return this.entriesMessage(name);
        return null;
    }
  }

  private bytesMessage(name: string): string {
    return `${name} is full (quota ${this.limits.quotaBytes} bytes); delete files first`;
  }

  private entriesMessage(name: string): string {
    return `${name} has too many files and directories (limit ${this.limits.maxEntries}); delete some first`;
  }
}

/**
 * Disk space an entry takes: its allocated blocks, which covers directories, symlink targets and
 * extended attributes, and for a regular file at least its size, so a sparse file counts in full.
 */
export function entryCharge(stat: fs.Stats): number {
  return Math.max(stat.isFile() ? stat.size : 0, stat.blocks * 512);
}

/** Path components from target up to the top of its place that do not exist yet. */
async function missingEntries(top: string, target: string): Promise<number> {
  let missing = 0;
  let current = target;
  while (current !== top && isInsideDir(top, current) && (await lstatOrNull(current)) === null) {
    missing++;
    current = path.dirname(current);
  }
  return missing;
}

/** Entries read from a directory, and then lstat-ed, together during a walk. */
const MEASURE_BATCH = 256;

/**
 * Walks the trees below roots without following symlinks, charging every entry with
 * entryCharge. The roots themselves are not counted. Entries that vanish during the walk are
 * skipped, since a run may be deleting them. The walk stops at the first limit passed, so a huge
 * tree costs no more than the limits allow, and directories are read in batches for the same
 * reason. Entries are counted as soon as they are read, before their lstat, so a run creating
 * empty files faster than they can be measured still meets the entry limit at readdir speed.
 * Paths stay bytes: a run may use names that are not UTF-8, and one decoded and encoded again names
 * nothing, which would pass for an entry that vanished.
 */
async function measureTree(
  roots: readonly string[],
  limits: WorkspaceLimits,
): Promise<WorkspaceMeasure> {
  let bytes = 0;
  let entries = 0;
  const pending: Buffer[] = roots.map((root) => Buffer.from(root));
  while (pending.length > 0) {
    const current = pending.pop() as Buffer;
    let dir: fs.Dir;
    try {
      // Node takes 'buffer' too, although its types leave it out. Any other encoding fails on a
      // Buffer path where the file system does not report the types of its entries.
      const encoding = 'buffer' as BufferEncoding;
      dir = await fsp.opendir(current, { bufferSize: MEASURE_BATCH, encoding });
    } catch (err) {
      if (isErrno(err, 'ENOENT', 'ENOTDIR')) continue;
      return { kind: 'unreadable', code: errnoOf(err) };
    }
    try {
      for (;;) {
        const names: Buffer[] = [];
        while (names.length < MEASURE_BATCH) {
          const entry = (await dir.read()) as fs.Dirent<Buffer> | null;
          if (entry === null) break;
          names.push(entry.name);
        }
        if (names.length === 0) break;
        entries += names.length;
        if (entries > limits.maxEntries) return { kind: 'over', limit: 'entries' };
        const paths = names.map((name) => Buffer.concat([current, Buffer.from(path.sep), name]));
        const stats = await Promise.all(
          paths.map((p) =>
            fsp.lstat(p).catch((err: unknown) => {
              if (isErrno(err, 'ENOENT', 'ENOTDIR')) return null;
              return errnoOf(err);
            }),
          ),
        );
        for (let i = 0; i < stats.length; i++) {
          const stat = stats[i];
          if (stat === null || stat === undefined) {
            entries--;
            continue;
          }
          if (typeof stat === 'string') return { kind: 'unreadable', code: stat };
          bytes += entryCharge(stat);
          if (stat.isDirectory()) pending.push(paths[i] as Buffer);
        }
        if (bytes > limits.quotaBytes) return { kind: 'over', limit: 'bytes' };
      }
    } catch (err) {
      return { kind: 'unreadable', code: errnoOf(err) };
    } finally {
      await dir.close();
    }
  }
  return { kind: 'counted', bytes, entries };
}

function errnoOf(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  throw err;
}
