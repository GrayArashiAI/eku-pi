import path from 'node:path';
import { z } from 'zod';

/** What most file systems take for one name. */
const MAX_NAME_BYTES = 255;

/** A new name as the character would type it: macOS sends 「が」 as two characters. */
export const newNameSchema = z
  .string()
  .transform((name) => name.normalize('NFC').trim())
  .refine((name) => name !== '' && name !== '.' && name !== '..', { message: '名称不能为空' })
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are what the check is about
  .refine((name) => !/[/\\\u0000-\u001f\u007f]/.test(name), { message: '名称里不能有 / 或 \\' })
  .refine((name) => Buffer.byteLength(name) <= MAX_NAME_BYTES, { message: '名称太长' });

/** From the top of the place, which is ''. The sandbox refuses a path that leaves the place. */
export const folderSchema = z
  .string()
  .max(4000)
  .transform((written) => {
    const clean = path.posix.normalize(`./${written}`).replace(/\/+$/, '');
    return clean === '.' ? '' : clean;
  });

/** A file or folder, so not the top itself. */
export const entrySchema = folderSchema.refine((entry) => entry !== '', {
  message: '要写文件或文件夹的路径',
});

/** A file or folder that is about to be made, whose name is a new one. */
export const newEntrySchema = entrySchema.transform((entry) =>
  path.posix.join(path.posix.dirname(entry), newNameSchema.parse(path.posix.basename(entry))),
);

/** `a.png`, then `a (2).png` and so on; the name of a folder has no ending to spare. */
export function numberedName(name: string, n: number, isDirectory: boolean): string {
  if (n === 1) return name;
  const { name: stem, ext } = isDirectory ? { name, ext: '' } : path.posix.parse(name);
  return `${stem} (${n})${ext}`;
}

/** The paths without those inside a folder that is among them, which go with it. */
export function outermost(paths: readonly string[]): string[] {
  const all = new Set(paths);
  const isInside = (entry: string) => {
    for (let dir = path.posix.dirname(entry); dir !== '.'; dir = path.posix.dirname(dir)) {
      if (all.has(dir)) return true;
    }
    return false;
  };
  return [...all].filter((entry) => !isInside(entry));
}

/** What a browser shows by itself. The kinds in the page's file-kinds.ts are the same. */
const SHOWN_TYPES = new Map(
  Object.entries({
    'image/png': 'png',
    'image/jpeg': 'jpg jpeg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/avif': 'avif',
    'image/bmp': 'bmp',
    'image/svg+xml': 'svg',
    'image/x-icon': 'ico',
    // Browsers play what is in a .mov, but only Safari takes it under its own type.
    'video/mp4': 'mp4 m4v mov',
    'video/webm': 'webm',
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/aac': 'aac',
    'audio/ogg': 'ogg oga opus',
    'audio/wav': 'wav',
    'audio/flac': 'flac',
    'application/pdf': 'pdf',
  }).flatMap(([type, endings]) => endings.split(' ').map((ending) => [ending, type] as const)),
);

/** The content type of a file that is shown; undefined for one that can only be saved. */
export function shownTypeOf(name: string): string | undefined {
  return SHOWN_TYPES.get(name.slice(name.lastIndexOf('.') + 1).toLowerCase());
}
