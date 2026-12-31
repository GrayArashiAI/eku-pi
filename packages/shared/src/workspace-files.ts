import { SHARED_PLACE } from './schemas/ids.js';

/** Where the character finds the shared files; the paths of her own have no leading slash. */
export const SHARED_ROOT = '/shared';

/** A file of a place as the character names it. */
export function characterPath(place: string, path: string): string {
  return place === SHARED_PLACE ? `${SHARED_ROOT}/${path}` : path;
}

/** The place and the path there of a file that the character of a chat names. */
export function filePlace(entityId: string, named: string): { place: string; path: string } {
  return named.startsWith(`${SHARED_ROOT}/`)
    ? { place: SHARED_PLACE, path: named.slice(SHARED_ROOT.length + 1) }
    : { place: entityId, path: named };
}

/** The line over the files that come with what the owner writes; the model reads it too. */
const FILES_LINE = '附件，路径如下：';
/** The same line up to 0.1.7, in records that are still shown. */
const OLD_FILES_LINE = '附件，在工作区里：';

/** What the owner wrote with the paths of its files under it, one a line. */
export function withWorkspaceFiles(text: string, paths: readonly string[]): string {
  if (paths.length === 0) return text;
  const files = [FILES_LINE, ...paths].join('\n');
  return text.trim() === '' ? files : `${text}\n\n${files}`;
}

export type OwnerTextPart = { type: 'text'; text: string } | { type: 'files'; paths: string[] };

/** The texts and files that withWorkspaceFiles joined, of one message or several in a row. */
export function ownerTextParts(joined: string): OwnerTextPart[] {
  const parts: OwnerTextPart[] = [];
  for (const block of joined.split('\n\n')) {
    const last = parts.at(-1);
    if ([FILES_LINE, OLD_FILES_LINE].some((line) => block.startsWith(`${line}\n`))) {
      parts.push({ type: 'files', paths: block.split('\n').slice(1) });
    } else if (last?.type === 'text') last.text += `\n\n${block}`;
    else parts.push({ type: 'text', text: block });
  }
  return parts;
}
