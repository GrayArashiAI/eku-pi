/** The line over the files that come with what the owner writes; the model reads it too. */
const FILES_LINE = '附件，在工作区里：';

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
    if (block.startsWith(`${FILES_LINE}\n`)) {
      parts.push({ type: 'files', paths: block.split('\n').slice(1) });
    } else if (last?.type === 'text') last.text += `\n\n${block}`;
    else parts.push({ type: 'text', text: block });
  }
  return parts;
}
