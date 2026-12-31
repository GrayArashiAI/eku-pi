import fsp from 'node:fs/promises';
import path from 'node:path';
import { buffer as readAll } from 'node:stream/consumers';
import {
  type FileAdded,
  type FileFolder,
  type FileSaved,
  type FileSearch,
  type FilesTransferred,
  type FileUsage,
  parsePersonaCapabilities,
  SANDBOX_MAX_LISTED_ENTRIES,
  type SandboxEntry,
  SHARED_PLACE,
  type WorkspaceAccess,
} from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { z } from 'zod';
import { chatNameOf } from '../db/chat-name.js';
import type { DatabaseHandle } from '../db/database.js';
import type { EntityRepository, EntityRow } from '../db/entities.js';
import { personas } from '../db/schema.js';
import { ImageProcessError, imageLimits, PixelLimitError, viewImage } from '../media/image-ops.js';
import {
  isUnknownRequest,
  SandboxAbortedError,
  SandboxRpcError,
  SandboxUnreachableError,
} from '../pi/sandbox-ops.js';
import type { PlaceFiles, PlaceFilesFactory } from '../pi/sandbox-types.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { UploadStore } from '../uploads/upload-store.js';
import { errorText } from '../util/error-text.js';
import { HttpError } from '../util/http-error.js';
import { archiveEntries, zipStream } from './file-archive.js';
import {
  entrySchema,
  folderSchema,
  newEntrySchema,
  newNameSchema,
  numberedName,
  outermost,
  shownTypeOf,
} from './file-paths.js';
import { attachment, inline, parseByteRange, readJson, readQuery } from './http.js';

const FOUND_ENTRIES = 200;
/** The page edits no longer text either. */
const TEXT_MAX_BYTES = 1_000_000;
/** A picture is read into memory for its thumbnail. */
const THUMB_SOURCE_MAX_BYTES = 50_000_000;
const HAS_THUMB = /\.(png|jpe?g|gif|webp|avif)$/i;

const folderQuerySchema = z.strictObject({ path: folderSchema.default('') });
const searchQuerySchema = z.strictObject({
  q: z
    .string()
    .transform((q) => q.normalize('NFC').trim())
    .pipe(z.string().min(1).max(100)),
});
/** Only makes the address a new one when the file changes. */
const versionSchema = z.string().optional();
const contentQuerySchema = z.strictObject({
  path: entrySchema,
  download: z.literal('1').optional(),
  v: versionSchema,
});
const thumbQuerySchema = z.strictObject({
  path: entrySchema,
  size: z.enum(['96', '256']).transform(Number),
  v: versionSchema,
});

const pathsSchema = z.array(entrySchema).min(1).max(SANDBOX_MAX_LISTED_ENTRIES);
const archiveQuerySchema = z.strictObject({ path: pathsSchema });
const addSchema = z.strictObject({
  uploadId: z.string().min(1),
  folder: folderSchema,
  name: newNameSchema,
  /** What happens when there is a file of that name: the new one may get a number instead. */
  existing: z.enum(['refuse', 'replace', 'number']),
});
const makeFolderSchema = z.strictObject({ path: newEntrySchema });
const textSchema = z.strictObject({
  path: entrySchema,
  text: z
    .string()
    .refine((t) => t.isWellFormed() && !t.includes('\0'), { message: '里面有不能保存的字符' }),
  /** Of the file that was opened; null for a new one. */
  modifiedAt: z.number().nullable(),
});
const renameSchema = z.strictObject({ path: entrySchema, name: newNameSchema });
const transferSchema = z.strictObject({
  action: z.enum(['move', 'copy']),
  paths: pathsSchema,
  to: z.strictObject({ place: z.string(), folder: folderSchema }),
});
const deleteSchema = z.strictObject({ paths: pathsSchema });

/**
 * `sandbox` keeps an SVG or whatever else a file turns out to be from running scripts as the
 * console. Chrome's own PDF viewer does not start under it.
 */
const SHOWN_CSP =
  "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox";
const PDF_CSP = "frame-ancestors 'self'";

interface FileRouteDeps {
  handle: DatabaseHandle;
  entities: Pick<EntityRepository, 'get'>;
  openPlace: PlaceFilesFactory;
  uploads: UploadStore;
  settings: AppSettingsService;
}

interface Place {
  id: string;
  /** As the messages call it. */
  name: string;
  /** null for the shared files. */
  entity: EntityRow | null;
  files: PlaceFiles;
}

/** What the entity's character may do with files. */
export function workspaceAccess(
  handle: DatabaseHandle,
  entity: Pick<EntityRow, 'id' | 'personaId'>,
): WorkspaceAccess {
  const persona = handle.db
    .select({ capabilitiesJson: personas.capabilitiesJson })
    .from(personas)
    .where(eq(personas.id, entity.personaId))
    .get();
  if (!persona) throw new Error(`Entity ${entity.id} has no persona`);
  return parsePersonaCapabilities(persona.capabilitiesJson).workspace;
}

/** Runs requests of the sandbox and words their refusals for the page. `to` is what fills up. */
async function asking<T>(place: Place, run: () => Promise<T>, to: Place = place): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof SandboxAbortedError) throw new HttpError(408, '请求已经取消');
    // Not 503: the page takes that for a proxy's and goes on asking.
    if (err instanceof SandboxUnreachableError) {
      throw new HttpError(500, `连不上沙盒，${place.name}暂时不能用`);
    }
    if (!(err instanceof SandboxRpcError)) throw err;
    if (isUnknownRequest(err)) {
      throw new HttpError(500, '沙盒的版本和程序不一样，更新沙盒以后才能管理文件');
    }
    switch (err.status) {
      case 400:
        throw new HttpError(400, '沙盒不接受这个路径');
      case 403:
        throw new HttpError(403, '沙盒不允许访问这里');
      case 404:
        throw new HttpError(404, `${place.name}里已经没有它了`);
      case 409:
        throw new HttpError(409, '已经有同名的文件或文件夹了');
      case 507:
        throw new HttpError(507, `${to.name}满了，先删掉一些文件`);
      default:
        throw err;
    }
  }
}

/** Does one thing with each path in turn; a failure tells at which one, and what is done already. */
async function forEach(
  paths: readonly string[],
  verb: '移动' | '复制' | '删除',
  run: (entry: string) => Promise<void>,
): Promise<void> {
  for (const [done, entry] of paths.entries()) {
    try {
      await run(entry);
    } catch (err) {
      const before = done === 0 ? '' : `。前面 ${done} 项已经${verb}了`;
      const message = `「${path.posix.basename(entry)}」没有${verb}：${errorText(err)}${before}`;
      if (err instanceof HttpError) throw new HttpError(err.status, message);
      throw new Error(message, { cause: err });
    }
  }
}

async function requireEntry(files: PlaceFiles, name: string, entry: string): Promise<SandboxEntry> {
  const found = await files.stat(entry);
  if (found === null) throw new HttpError(404, `${name}里已经没有它了`);
  return found;
}

async function hasBytes(files: PlaceFiles, file: string, bytes: Buffer): Promise<boolean> {
  const { body } = await files.open(file);
  let at = 0;
  // Leaving the loop cancels the rest of the body.
  for await (const chunk of body) {
    if (!bytes.subarray(at, at + chunk.length).equals(chunk)) return false;
    at += chunk.length;
  }
  return at === bytes.length;
}

/** Adds the file under the first name that is free, or finds it under one of those before. */
async function addNumbered(
  files: PlaceFiles,
  folder: string,
  name: string,
  bytes: Buffer,
): Promise<FileAdded> {
  for (let n = 1; ; n += 1) {
    const target = path.posix.join(folder, numberedName(name, n, false));
    const there = await files.stat(target);
    if (there === null) {
      await files.write(target, bytes);
      return { path: target, created: true };
    }
    if (there.byteLength === bytes.length && (await hasBytes(files, target, bytes))) {
      return { path: target, created: false };
    }
  }
}

async function addNamed(
  files: PlaceFiles,
  folder: string,
  name: string,
  bytes: Buffer,
  replaces: boolean,
): Promise<FileAdded> {
  const target = path.posix.join(folder, name);
  const there = await files.stat(target);
  if (there?.isDirectory) throw new HttpError(409, `已经有叫「${name}」的文件夹`);
  if (there && !replaces) throw new HttpError(409, `已经有「${name}」了`);
  await files.write(target, bytes);
  return { path: target, created: there === null };
}

function etagOf(byteLength: number | null, modifiedAt: number | null): string {
  return `"${byteLength}-${modifiedAt}"`;
}

/** A proxy that compresses an answer marks its tag as a weak one. */
function namesTag(header: string | undefined, etag: string): boolean {
  return header?.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag) === true;
}

/** The files the owner manages: the shared ones, and those in the workspace of each chat. */
export function registerFileRoutes(app: Hono, deps: FileRouteDeps): void {
  const placeOf = (id: string): Place => {
    const entity = id === SHARED_PLACE ? null : deps.entities.get(id);
    if (entity === undefined) throw new HttpError(404, '对话接入不存在');
    return {
      id,
      name: entity === null ? '共享区域' : '工作区',
      entity,
      files: deps.openPlace(id),
    };
  };

  const turns = new Map<string, Promise<unknown>>();
  /** One change of a place after another, so that a name found free still is when it is taken. */
  const inTurn = async <T>(place: Place, run: () => Promise<T>): Promise<T> => {
    const before = turns.get(place.id);
    const turn = (async () => {
      await before?.catch(() => {});
      return run();
    })();
    turns.set(place.id, turn);
    try {
      return await turn;
    } finally {
      if (turns.get(place.id) === turn) turns.delete(place.id);
    }
  };

  app.use('/api/files/*', async (c, next) => {
    await next();
    // Nobody reads this body, which would leave the sandbox's request open.
    if (c.req.method === 'HEAD') await c.res.body?.cancel();
  });

  app.get('/api/files/:place', async (c) => {
    const place = placeOf(c.req.param('place'));
    const { path: folder } = folderQuerySchema.parse(readQuery(c));
    const { entries, more } = await asking(place, () =>
      place.files.list(folder, SANDBOX_MAX_LISTED_ENTRIES),
    );
    return c.json({
      entries: [...entries.filter((e) => e.isDirectory), ...entries.filter((e) => !e.isDirectory)],
      more,
      access: place.entity && workspaceAccess(deps.handle, place.entity),
    } satisfies FileFolder);
  });

  app.get('/api/files/:place/search', async (c) => {
    const place = placeOf(c.req.param('place'));
    const { q } = searchQuerySchema.parse(readQuery(c));
    const found = await asking(place, () => place.files.find(q, FOUND_ENTRIES));
    return c.json(found satisfies FileSearch);
  });

  app.get('/api/files/:place/usage', async (c) => {
    const place = placeOf(c.req.param('place'));
    return c.json((await asking(place, () => place.files.usage())) satisfies FileUsage);
  });

  app.get('/api/files/:place/content', async (c) => {
    const place = placeOf(c.req.param('place'));
    const { path: file, download } = contentQuerySchema.parse(readQuery(c));
    const { files } = place;
    const now = await asking(place, () => requireEntry(files, place.name, file));
    if (now.isDirectory) throw new HttpError(400, '这是文件夹，不能打开');
    const cache = {
      etag: etagOf(now.byteLength, now.modifiedAt),
      'cache-control': 'private, no-cache',
    };
    if (namesTag(c.req.header('if-none-match'), cache.etag)) {
      return new Response(null, { status: 304, headers: cache });
    }
    const size = now.byteLength ?? 0;
    // The rest of a download that began with another version would not fit to it.
    const continues = c.req.header('if-range') ?? cache.etag;
    const range = continues === cache.etag ? parseByteRange(c.req.header('range'), size) : null;
    if (range === 'unsatisfiable') {
      return new Response(null, {
        status: 416,
        headers: { 'content-range': `bytes */${size}`, 'accept-ranges': 'bytes' },
      });
    }

    // Without the request's signal: a browser that goes away cancels the body, which ends this too,
    // and the signal would make an error of every seek in a video.
    const opened = await asking(place, () => files.open(file, { ...range }));
    // Of the file that was opened: it may have changed since it was looked up.
    const [start, end] = range
      ? [range.start, Math.min(range.end, opened.size - 1)]
      : [0, opened.size - 1];
    const name = path.posix.basename(file);
    const type = download === undefined ? shownTypeOf(name) : undefined;
    return new Response(opened.body, {
      status: range ? 206 : 200,
      headers: {
        ...cache,
        etag: etagOf(opened.size, opened.modifiedAt),
        'content-type': type ?? 'application/octet-stream',
        'content-length': String(end - start + 1),
        'content-disposition': type ? inline('file', name) : attachment('file', name),
        'x-content-type-options': 'nosniff',
        'content-security-policy': type === 'application/pdf' ? PDF_CSP : SHOWN_CSP,
        'accept-ranges': 'bytes',
        ...(range && { 'content-range': `bytes ${start}-${end}/${opened.size}` }),
      },
    });
  });

  app.get('/api/files/:place/thumb', async (c) => {
    const place = placeOf(c.req.param('place'));
    const { path: file, size } = thumbQuerySchema.parse(readQuery(c));
    if (!HAS_THUMB.test(file)) throw new HttpError(400, '只有图片有缩略图');
    const { signal } = c.req.raw;
    const picture = await asking(place, async () => {
      const opened = await place.files.open(file, { signal });
      if (opened.size > THUMB_SOURCE_MAX_BYTES) {
        await opened.body.cancel();
        throw new HttpError(422, '图片太大，没有缩略图');
      }
      try {
        return await readAll(opened.body);
      } catch (err) {
        throw signal.aborted ? new SandboxAbortedError() : err;
      }
    });
    const media = deps.settings.get().media;
    let thumb: Buffer;
    try {
      thumb = await viewImage(
        picture,
        { longSide: size, jpegQuality: media.jpegQuality },
        imageLimits(media),
      );
    } catch (err) {
      if (err instanceof PixelLimitError || err instanceof ImageProcessError) {
        throw new HttpError(422, '图片打不开，无法生成缩略图');
      }
      throw err;
    }
    return new Response(new Uint8Array(thumb), {
      headers: {
        'content-type': 'image/jpeg',
        'x-content-type-options': 'nosniff',
        'content-security-policy': SHOWN_CSP,
        'cache-control': 'private, max-age=604800, immutable',
      },
    });
  });

  app.get('/api/files/:place/archive', async (c) => {
    const place = placeOf(c.req.param('place'));
    const { path: paths } = archiveQuerySchema.parse(c.req.queries());
    const { files, entity } = place;
    const entries = await asking(place, () => archiveEntries(files, paths, c.req.raw.signal));
    const [only, ...others] = paths;
    const name =
      only !== undefined && others.length === 0
        ? path.posix.basename(only)
        : entity === null
          ? place.name
          : chatNameOf(deps.handle, entity.groupId).name;
    return new Response(zipStream(files, entries), {
      headers: {
        'content-type': 'application/zip',
        'content-disposition': attachment('files.zip', `${name}.zip`),
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      },
    });
  });

  app.post('/api/files/:place', async (c) => {
    const place = placeOf(c.req.param('place'));
    const { uploadId, folder, name, existing } = addSchema.parse(await readJson(c));
    const key = JSON.stringify([place.id, folder, name, existing]);
    const added = await deps.uploads.use(uploadId, 'workspace_file', key, async (file) => {
      const bytes = await fsp.readFile(file);
      // She refuses to send it, and QQ does too.
      if (bytes.length === 0) throw new HttpError(400, `「${name}」是空文件`);
      const { files } = place;
      return inTurn(place, () =>
        asking(place, () =>
          existing === 'number'
            ? addNumbered(files, folder, name, bytes)
            : addNamed(files, folder, name, bytes, existing === 'replace'),
        ),
      );
    });
    return added === null ? c.json({ pending: true }, 202) : c.json(added, 201);
  });

  app.post('/api/files/:place/folders', async (c) => {
    const place = placeOf(c.req.param('place'));
    const { path: folder } = makeFolderSchema.parse(await readJson(c));
    await inTurn(place, () =>
      asking(place, async () => {
        if ((await place.files.stat(folder)) !== null) {
          throw new HttpError(409, `已经有「${path.posix.basename(folder)}」了`);
        }
        await place.files.makeFolder(folder);
      }),
    );
    return c.json({ path: folder }, 201);
  });

  app.put('/api/files/:place/text', async (c) => {
    const place = placeOf(c.req.param('place'));
    const { path: entry, text, modifiedAt } = textSchema.parse(await readJson(c));
    // One that is there keeps the name it has.
    const file = modifiedAt === null ? newEntrySchema.parse(entry) : entry;
    const bytes = Buffer.from(text);
    if (bytes.length > TEXT_MAX_BYTES) throw new HttpError(413, '文字不能超过 1 MB');
    const { files } = place;
    const saved = await inTurn(place, () =>
      asking(place, async (): Promise<FileSaved> => {
        if (modifiedAt === null) {
          if ((await files.stat(file)) !== null) {
            throw new HttpError(409, `已经有「${path.posix.basename(file)}」了`);
          }
        } else if ((await requireEntry(files, place.name, file)).modifiedAt !== modifiedAt) {
          throw new HttpError(409, '这个文件在你打开之后改过了');
        }
        await files.write(file, bytes);
        const written = await requireEntry(files, place.name, file);
        return { byteLength: bytes.length, modifiedAt: written.modifiedAt };
      }),
    );
    return c.json(saved);
  });

  app.post('/api/files/:place/rename', async (c) => {
    const place = placeOf(c.req.param('place'));
    const { path: entry, name } = renameSchema.parse(await readJson(c));
    const target = path.posix.join(path.posix.dirname(entry), name);
    await inTurn(place, () =>
      asking(place, () => place.files.transfer(entry, { place: place.id, path: target }, 'move')),
    );
    return c.json({ path: target });
  });

  app.post('/api/files/:place/transfer', async (c) => {
    const from = placeOf(c.req.param('place'));
    const { action, paths, to } = transferSchema.parse(await readJson(c));
    const goal = placeOf(to.place);
    const { folder } = to;
    const isHere = from.id === goal.id;
    /** Where each of the outermost paths went. */
    const went = new Map<string, string>();
    let skipped = 0;

    const transfer = async (entry: string): Promise<string> => {
      const { isDirectory, name } = await requireEntry(from.files, from.name, entry);
      if (isHere && action === 'move' && path.posix.join(folder, name) === entry) return entry;
      if (isHere && isDirectory && `${folder}/`.startsWith(`${entry}/`)) {
        throw new HttpError(400, '不能放进它自己里面');
      }
      for (let n = 1; ; n += 1) {
        const target = path.posix.join(folder, numberedName(name, n, isDirectory));
        if ((await goal.files.stat(target)) !== null) continue;
        const result = await from.files.transfer(entry, { place: goal.id, path: target }, action);
        skipped += result.skipped;
        return target;
      }
    };
    await inTurn(goal, () =>
      forEach(outermost(paths), action === 'move' ? '移动' : '复制', async (entry) => {
        went.set(entry, await asking(from, () => transfer(entry), goal));
      }),
    );

    /** One inside a folder that was chosen too went with it. */
    const placeNow = (entry: string): string => {
      for (let top = entry; ; top = path.posix.dirname(top)) {
        const at = went.get(top);
        if (at !== undefined) return `${at}${entry.slice(top.length)}`;
      }
    };
    return c.json({ paths: paths.map(placeNow), skipped } satisfies FilesTransferred);
  });

  app.post('/api/files/:place/delete', async (c) => {
    const place = placeOf(c.req.param('place'));
    const { paths } = deleteSchema.parse(await readJson(c));
    await inTurn(place, () =>
      forEach(outermost(paths), '删除', (entry) => asking(place, () => place.files.remove(entry))),
    );
    return c.body(null, 204);
  });
}
