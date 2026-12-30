import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  parsePersonaCapabilities,
  type WorkspaceAccess,
  type WorkspaceFileAdded,
  type WorkspaceFolder,
} from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { DatabaseHandle } from '../db/database.js';
import type { EntityRepository, EntityRow } from '../db/entities.js';
import { personas } from '../db/schema.js';
import { detectMimeFromMagic } from '../media/store.js';
import { SandboxRpcError, SandboxUnreachableError } from '../pi/sandbox-ops.js';
import type { WorkspaceFiles, WorkspaceFilesFactory } from '../pi/sandbox-types.js';
import type { UploadStore } from '../uploads/upload-store.js';
import { HttpError } from '../util/http-error.js';
import { attachment, readJson, readQuery } from './http.js';

/** What most file systems take for one name. */
const MAX_NAME_BYTES = 255;

/** A file's name as she would type it: macOS sends 「が」 as two characters. */
const fileNameSchema = z
  .string()
  .transform((name) => name.normalize('NFC').trim())
  .refine((name) => name !== '' && name !== '.' && name !== '..', { message: '文件没有名字' })
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are what the check is about
  .refine((name) => !/[/\\\u0000-\u001f\u007f]/.test(name), {
    message: '文件名里不能有 / 或 \\，请改名后再上传',
  })
  .refine((name) => Buffer.byteLength(name) <= MAX_NAME_BYTES, {
    message: '文件名太长，请改名后再上传',
  });

/** From the top of the workspace; the sandbox refuses one that leaves it. */
const pathSchema = z.string().max(4000);

const folderQuerySchema = z.strictObject({ path: pathSchema.default('') });
const entryQuerySchema = z.strictObject({ path: pathSchema.min(1) });

const addFileSchema = z.strictObject({
  uploadId: z.string().min(1),
  // The answer has the path as she writes it, and for her a leading slash is the sandbox's root.
  folder: pathSchema.transform((folder) => folder.replace(/^\/+/, '')),
  name: fileNameSchema,
  /** What happens when there is a file of that name: the new one may get a number instead. */
  existing: z.enum(['refuse', 'replace', 'number']),
});

/** Pictures a browser may show by itself; anything else is a download, HTML and SVG above all. */
const SHOWN_IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

interface WorkspaceRouteDeps {
  handle: DatabaseHandle;
  entities: Pick<EntityRepository, 'get'>;
  openWorkspace: WorkspaceFilesFactory;
  uploads: UploadStore;
}

/** `./` keeps a name such as `a:b.txt` from being read as a path on a Windows drive. */
function inWorkspace(relative: string): string {
  return `./${relative}`;
}

/** What the entity's character may do in the workspace. */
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

/** `a.png`, `a (2).png` and so on, up to the first that is free. */
async function freePath(files: WorkspaceFiles, target: string): Promise<string> {
  const { dir, name, ext } = path.posix.parse(target);
  for (let n = 2, tried = target; ; n += 1) {
    if ((await files.stat(inWorkspace(tried))) === null) return tried;
    tried = path.posix.join(dir, `${name} (${n})${ext}`);
  }
}

/** Runs a request of the sandbox and words its refusals for the page. */
async function asking<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    // Not 503: the page takes that for a proxy's and goes on asking.
    if (err instanceof SandboxUnreachableError) {
      throw new HttpError(500, '连不上沙盒，工作区暂时不能用');
    }
    if (!(err instanceof SandboxRpcError)) throw err;
    switch (err.status) {
      case 400:
        throw new HttpError(400, '沙盒不接受这个路径');
      case 403:
        throw new HttpError(403, '沙盒不允许访问这里');
      case 404:
        throw new HttpError(404, '工作区里已经没有它了');
      case 413:
        throw new HttpError(413, '文件太大，不能从这里打开');
      case 507:
        throw new HttpError(507, '工作区满了，先删掉一些文件');
      default:
        throw err;
    }
  }
}

/** The files of a chat's workspace, for the owner to look at, add and delete. */
export function registerWorkspaceRoutes(app: Hono, deps: WorkspaceRouteDeps): void {
  const requireEntity = (id: string): EntityRow => {
    const entity = deps.entities.get(id);
    if (!entity) throw new HttpError(404, '对话接入不存在');
    return entity;
  };
  const filesOf = (entity: EntityRow) => deps.openWorkspace({ entityId: entity.id });

  app.get('/api/entities/:id/workspace', async (c) => {
    const entity = requireEntity(c.req.param('id'));
    const { path: folder } = folderQuerySchema.parse(readQuery(c));
    const { entries, more } = await asking(() => filesOf(entity).list(inWorkspace(folder)));
    return c.json({
      entries: [...entries.filter((e) => e.isDirectory), ...entries.filter((e) => !e.isDirectory)],
      more,
      access: workspaceAccess(deps.handle, entity),
    } satisfies WorkspaceFolder);
  });

  app.get('/api/entities/:id/workspace/file', async (c) => {
    const entity = requireEntity(c.req.param('id'));
    const { path: file } = entryQuerySchema.parse(readQuery(c));
    const bytes = await asking(() => filesOf(entity).readFile(inWorkspace(file)));
    const mime = detectMimeFromMagic(bytes);
    const shown = mime !== null && SHOWN_IMAGES.has(mime);
    return new Response(new Uint8Array(bytes), {
      headers: {
        'content-type': shown ? mime : 'application/octet-stream',
        ...(shown ? {} : { 'content-disposition': attachment('file', path.posix.basename(file)) }),
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'",
        'cache-control': 'no-store',
      },
    });
  });

  app.post('/api/entities/:id/workspace/files', async (c) => {
    const entity = requireEntity(c.req.param('id'));
    const { uploadId, folder, name, existing } = addFileSchema.parse(await readJson(c));
    const wanted = path.posix.join(folder, name);
    const key = JSON.stringify([entity.id, wanted, existing]);
    const added = await deps.uploads.use(uploadId, 'workspace_file', key, (file) =>
      asking(async (): Promise<WorkspaceFileAdded> => {
        const bytes = await fsp.readFile(file);
        // She refuses to send it, and QQ does too.
        if (bytes.length === 0) throw new HttpError(400, `「${name}」是空文件`);
        const files = filesOf(entity);
        const target = existing === 'number' ? await freePath(files, wanted) : wanted;
        const there = await files.stat(inWorkspace(target));
        if (there?.isDirectory) throw new HttpError(409, `已经有叫「${name}」的文件夹`);
        if (there && existing === 'refuse') throw new HttpError(409, `已经有「${name}」了`);
        await files.putFile(inWorkspace(target), bytes);
        return { path: target };
      }),
    );
    return added === null ? c.json({ pending: true }, 202) : c.json(added, 201);
  });

  app.delete('/api/entities/:id/workspace', async (c) => {
    const entity = requireEntity(c.req.param('id'));
    const { path: entry } = entryQuerySchema.parse(readQuery(c));
    await asking(() => filesOf(entity).remove(inWorkspace(entry)));
    return c.body(null, 204);
  });
}
