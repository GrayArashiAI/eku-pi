import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { entityIdSchema, type SandboxListResponse } from '@eku-pi/shared';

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
    readonly statusCode: 400 | 404 | 413 | 507,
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

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/** The workspaces as the model sees them; it is the real path in the container. */
const VIRTUAL_WORKSPACES_ROOT = '/workspaces';

/** Names one listing holds; the chat model reads them all. */
const MAX_LISTED_ENTRIES = 500;

export function isInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = path.relative(baseDir, targetPath);
  // Only a whole `..` component leaves the base; a name such as `..notes` is inside it.
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Creates the workspace on first use and restores its mode: Landlock does not cover chmod, so a
 * run can take the daemon's own access away (chmod -R 644 .), and only the daemon can give it back.
 */
export function ensureEntityWorkspace(workspacesRoot: string, entityId: string): string {
  if (!entityIdSchema.safeParse(entityId).success) {
    throw new SandboxSecurityError(`invalid entityId: ${entityId}`);
  }
  const rootAbs = path.resolve(workspacesRoot);
  fs.mkdirSync(rootAbs, { recursive: true, mode: DIR_MODE });
  const entityDir = path.join(rootAbs, entityId);
  try {
    fs.mkdirSync(entityDir, { mode: DIR_MODE });
  } catch (err) {
    if (!isErrno(err, 'EEXIST')) throw err;
  }
  const stat = fs.lstatSync(entityDir);
  if (!stat.isDirectory()) {
    throw new SandboxSecurityError(`workspace of ${entityId} is not a directory`);
  }
  if ((stat.mode & 0o7777) !== DIR_MODE) fs.chmodSync(entityDir, DIR_MODE);
  return fs.realpathSync(entityDir);
}

function isErrno(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === code;
}

/**
 * Maps a requested path to a workspace-relative path. Accepted forms: relative (to the workspace
 * root), and absolute under /workspaces/<entityId>. pi resolves paths with the host's path
 * module, so on a Windows dev host they arrive as D:\workspaces\<entityId>\...; the drive letter
 * is stripped for that case.
 */
function toWorkspaceRelative(entityId: string, requestedPath: string): string {
  const slashed = requestedPath.replace(/\\/g, '/');
  const noDrive = slashed.replace(/^[A-Za-z]:(?=\/)/, '');
  let relative: string;
  if (noDrive.startsWith('/')) {
    const prefix = `${VIRTUAL_WORKSPACES_ROOT}/${entityId}`;
    if (noDrive !== prefix && !noDrive.startsWith(`${prefix}/`)) {
      throw new SandboxSecurityError(
        `absolute paths outside the workspace are not allowed: ${requestedPath}`,
      );
    }
    relative = noDrive.slice(prefix.length);
  } else if (/^[A-Za-z]:/.test(slashed)) {
    throw new SandboxSecurityError(`drive-relative paths are not allowed: ${requestedPath}`);
  } else {
    relative = noDrive;
  }
  const normalized = path.posix.normalize(`./${relative}`).replace(/\/+$/, '');
  if (normalized === '..' || normalized.startsWith('../')) {
    throw new SandboxSecurityError(`path escapes the workspace: ${requestedPath}`);
  }
  return normalized === '.' ? '' : normalized;
}

/**
 * Resolves a requested path inside the entity workspace, checking every existing component with
 * lstat. A symlink in the middle is followed only when its target stays inside the workspace; a
 * symlink as the last component is rejected, so a later open with O_NOFOLLOW cannot be redirected
 * either (a dangling link to another workspace would otherwise be created through on write).
 * Missing trailing components are allowed, for writes and mkdir.
 */
export function resolveJailedPath(
  workspacesRoot: string,
  entityId: string,
  requestedPath: string,
): string {
  const jailReal = ensureEntityWorkspace(workspacesRoot, entityId);
  const relative = toWorkspaceRelative(entityId, requestedPath);
  if (relative === '') return jailReal;
  const parts = relative.split('/');
  let current = jailReal;
  for (let i = 0; i < parts.length; i++) {
    const next = path.join(current, parts[i] as string);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(next);
    } catch (err) {
      if (isErrno(err, 'ENOENT') || isErrno(err, 'ENOTDIR')) {
        return path.join(next, ...parts.slice(i + 1));
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      if (i === parts.length - 1) {
        throw new SandboxSecurityError(`symbolic links are not followed: ${requestedPath}`);
      }
      const target = fs.realpathSync(next);
      if (!isInsideDir(jailReal, target)) {
        throw new SandboxSecurityError(`symlink leaves the workspace: ${requestedPath}`);
      }
      current = target;
      continue;
    }
    current = next;
  }
  return current;
}

/** An existing directory inside the workspace, as a real path. */
export function resolveJailedDirectory(
  workspacesRoot: string,
  entityId: string,
  requestedPath: string,
): string {
  const target = resolveJailedPath(workspacesRoot, entityId, requestedPath);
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
  entityId: string,
  requestedPath: string,
  encoding: 'utf8' | 'base64',
  maxReadBytes: number,
): Promise<{ data: string; byteLength: number; mimeType: string | null }> {
  const target = resolveJailedPath(workspacesRoot, entityId, requestedPath);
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

export async function sandboxWriteFile(
  workspacesRoot: string,
  entityId: string,
  requestedPath: string,
  data: string,
  encoding: 'utf8' | 'base64',
  usage: WorkspaceUsage | undefined,
): Promise<{ ok: true; byteLength: number }> {
  const jailReal = ensureEntityWorkspace(workspacesRoot, entityId);
  const target = resolveJailedPath(workspacesRoot, entityId, requestedPath);
  const buf = Buffer.from(data, encoding);
  if (usage) await usage.assertCanWrite(entityId, jailReal, target, buf.byteLength);
  try {
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: DIR_MODE });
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
  } finally {
    usage?.invalidate(entityId);
  }
  return { ok: true, byteLength: buf.byteLength };
}

export async function sandboxAccess(
  workspacesRoot: string,
  entityId: string,
  requestedPath: string,
  mode: 'exists' | 'read' | 'write',
): Promise<{ ok: boolean; isDirectory?: boolean; byteLength?: number }> {
  const target = resolveJailedPath(workspacesRoot, entityId, requestedPath);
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

export async function sandboxList(
  workspacesRoot: string,
  entityId: string,
  requestedPath: string,
): Promise<SandboxListResponse> {
  const target = resolveJailedDirectory(workspacesRoot, entityId, requestedPath);
  const found = await fsp.readdir(target, { withFileTypes: true });
  found.sort((a, b) => (a.name < b.name ? -1 : 1));
  const entries = found.slice(0, MAX_LISTED_ENTRIES).map(async (entry) => {
    // A directory without the x bit gives its names, but nothing about them.
    const stat = await fsp.lstat(path.join(target, entry.name)).catch(() => null);
    return {
      name: entry.name,
      isDirectory: entry.isDirectory(),
      byteLength: stat?.isFile() ? stat.size : null,
      modifiedAt: stat ? Math.trunc(stat.mtimeMs) : null,
    };
  });
  return {
    entries: await Promise.all(entries),
    more: Math.max(0, found.length - MAX_LISTED_ENTRIES),
  };
}

/**
 * Deletes a file, or a directory with everything in it. Only the directory it is in is resolved,
 * so a symlink is deleted itself, never what it points to.
 */
export async function sandboxRemove(
  workspacesRoot: string,
  entityId: string,
  requestedPath: string,
  usage: WorkspaceUsage | undefined,
): Promise<{ ok: true }> {
  const relative = toWorkspaceRelative(entityId, requestedPath);
  if (relative === '') {
    throw new SandboxRequestError('the workspace itself cannot be deleted', 400);
  }
  const parent = resolveJailedDirectory(workspacesRoot, entityId, path.posix.dirname(relative));
  try {
    await fsp.rm(path.join(parent, path.posix.basename(relative)), { recursive: true });
  } finally {
    usage?.invalidate(entityId);
  }
  return { ok: true };
}

export async function sandboxMkdir(
  workspacesRoot: string,
  entityId: string,
  requestedPath: string,
  usage: WorkspaceUsage | undefined,
): Promise<{ ok: true }> {
  const jailReal = ensureEntityWorkspace(workspacesRoot, entityId);
  const target = resolveJailedPath(workspacesRoot, entityId, requestedPath);
  if (usage) await usage.assertCanMkdir(entityId, jailReal, target);
  try {
    await fsp.mkdir(target, { recursive: true, mode: DIR_MODE });
  } finally {
    usage?.invalidate(entityId);
  }
  return { ok: true };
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
 * Usage of each workspace, cached per entity until the next write, mkdir or bash run, which
 * all run under the entity lock. Over quota, write and mkdir RPCs that would add anything
 * are refused, and bash runs can only delete and shrink (see buildConfinement).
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

  async measure(entityId: string, workspaceReal: string): Promise<WorkspaceMeasure> {
    const cached = this.cache.get(entityId);
    if (cached !== undefined) return cached;
    const measured = await measureTree([workspaceReal], this.limits);
    this.cache.set(entityId, measured);
    return measured;
  }

  /** Why the workspace takes no more data, or null when it is within its limits. */
  async overQuotaReason(entityId: string, workspaceReal: string): Promise<string | null> {
    return this.reasonFor(await this.measure(entityId, workspaceReal));
  }

  /**
   * The same check over several trees together, measured now and not cached: a run's workspace
   * and TMPDIR while the run may still be writing to them.
   */
  async overQuotaReasonNow(roots: readonly string[]): Promise<string | null> {
    return this.reasonFor(await measureTree(roots, this.limits));
  }

  async assertCanWrite(
    entityId: string,
    workspaceReal: string,
    target: string,
    newBytes: number,
  ): Promise<void> {
    const measured = await this.counted(entityId, workspaceReal);
    let replaced = 0;
    let added = 0;
    try {
      replaced = entryCharge(await fsp.lstat(target));
    } catch (err) {
      if (!isErrno(err, 'ENOENT') && !isErrno(err, 'ENOTDIR')) throw err;
      added = await missingEntries(workspaceReal, target);
    }
    if (measured.entries + added > this.limits.maxEntries) {
      throw new SandboxRequestError(this.entriesMessage(), 507);
    }
    // Replacing a file counts only the difference, so shrinking one is allowed even when full.
    if (measured.bytes - replaced + newBytes > this.limits.quotaBytes) {
      throw new SandboxRequestError(this.bytesMessage(), 507);
    }
  }

  /** A mkdir that creates nothing is always allowed; one that does needs room for it. */
  async assertCanMkdir(entityId: string, workspaceReal: string, target: string): Promise<void> {
    const added = await missingEntries(workspaceReal, target);
    if (added === 0) return;
    const measured = await this.counted(entityId, workspaceReal);
    if (measured.bytes >= this.limits.quotaBytes) {
      throw new SandboxRequestError(this.bytesMessage(), 507);
    }
    if (measured.entries + added > this.limits.maxEntries) {
      throw new SandboxRequestError(this.entriesMessage(), 507);
    }
  }

  invalidate(entityId: string): void {
    this.cache.delete(entityId);
  }

  private async counted(
    entityId: string,
    workspaceReal: string,
  ): Promise<{ bytes: number; entries: number }> {
    const measured = await this.measure(entityId, workspaceReal);
    if (measured.kind !== 'counted') {
      throw new SandboxRequestError(this.reasonFor(measured) as string, 507);
    }
    return measured;
  }

  private reasonFor(measured: WorkspaceMeasure): string | null {
    switch (measured.kind) {
      case 'unreadable':
        if (measured.code === 'EACCES' || measured.code === 'EPERM') {
          return 'the workspace contains a directory the sandbox cannot read; restore its permissions first';
        }
        if (measured.code === 'ENAMETOOLONG') {
          return 'the workspace contains paths too long for the sandbox to measure; delete the deeply nested directories first';
        }
        return `the sandbox cannot measure the workspace (${measured.code}); delete what it cannot read first`;
      case 'over':
        return measured.limit === 'bytes' ? this.bytesMessage() : this.entriesMessage();
      case 'counted':
        if (measured.bytes >= this.limits.quotaBytes) return this.bytesMessage();
        if (measured.entries >= this.limits.maxEntries) return this.entriesMessage();
        return null;
    }
  }

  private bytesMessage(): string {
    return `the workspace is full (quota ${this.limits.quotaBytes} bytes); delete files first`;
  }

  private entriesMessage(): string {
    return `the workspace has too many files and directories (limit ${this.limits.maxEntries}); delete some first`;
  }
}

/**
 * Disk space an entry takes: its allocated blocks, which covers directories, symlink targets and
 * extended attributes, and for a regular file at least its size, so a sparse file counts in full.
 */
function entryCharge(stat: fs.Stats): number {
  return Math.max(stat.isFile() ? stat.size : 0, stat.blocks * 512);
}

/** Path components from target up to the workspace root that do not exist yet. */
async function missingEntries(workspaceReal: string, target: string): Promise<number> {
  let missing = 0;
  let current = target;
  while (current !== workspaceReal && isInsideDir(workspaceReal, current)) {
    try {
      await fsp.lstat(current);
      break;
    } catch (err) {
      if (!isErrno(err, 'ENOENT') && !isErrno(err, 'ENOTDIR')) throw err;
    }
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
      if (isErrno(err, 'ENOENT') || isErrno(err, 'ENOTDIR')) continue;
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
              if (isErrno(err, 'ENOENT') || isErrno(err, 'ENOTDIR')) return null;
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
