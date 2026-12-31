import {
  type FileFolder,
  type FileSaved,
  type FileSearch,
  type FilesTransferred,
  type FileUsage,
  SHARED_PLACE,
} from '@eku-pi/shared';
import { apiFetch, readError } from './client.js';
import type { UploadRequest } from './upload.js';

/** A file of a place: `shared`, or the id of the entity whose workspace it is in. */
export interface PlacedFile {
  place: string;
  /** From the top of the place. */
  path: string;
  /** null where the sandbox cannot tell. */
  byteLength: number | null;
  modifiedAt: number | null;
}

/** What happens when there is a file of that name: it is replaced, or the new one gets a number. */
export type Existing = 'refuse' | 'replace' | 'number';

export const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
/** The folder a path is in; the top of the place is ''. */
export const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));

const urlOf = (place: string) => `/api/files/${place}`;

function send<T>(method: string, url: string, body: unknown): Promise<T> {
  return apiFetch<T>(url, { method, body: JSON.stringify(body) });
}

export function listFolder(place: string, folder: string): Promise<FileFolder> {
  return apiFetch(`${urlOf(place)}?${new URLSearchParams({ path: folder })}`);
}

export function searchFiles(place: string, q: string): Promise<FileSearch> {
  return apiFetch(`${urlOf(place)}/search?${new URLSearchParams({ q })}`);
}

export function readUsage(place: string): Promise<FileUsage> {
  return apiFetch(`${urlOf(place)}/usage`);
}

/** The file itself. What a browser shows by itself is shown; `download` saves it instead. */
export function fileUrl(place: string, path: string, { download = false } = {}): string {
  const query = new URLSearchParams({ path, ...(download && { download: '1' }) });
  return `${urlOf(place)}/content?${query}`;
}

/**
 * The file for a page that shows it in place. A page that has shown an address shows the same
 * again without asking, so `modifiedAt` makes the address new when the file changes.
 */
export function shownUrl(place: string, path: string, modifiedAt: number | null): string {
  return `${fileUrl(place, path)}&v=${modifiedAt ?? 0}`;
}

/** A small still of a picture. */
export function thumbUrl(
  place: string,
  path: string,
  size: 96 | 256,
  modifiedAt: number | null,
): string {
  const query = new URLSearchParams({ path, size: String(size), v: String(modifiedAt ?? 0) });
  return `${urlOf(place)}/thumb?${query}`;
}

/** Several files and folders as one zip. */
export function archiveUrl(place: string, paths: readonly string[]): string {
  return `${urlOf(place)}/archive?${new URLSearchParams(paths.map((path) => ['path', path]))}`;
}

/**
 * Has the browser save what is at an address, however large it is. The server is asked first,
 * because the page would not hear of a refusal.
 */
export async function startDownload(url: string): Promise<void> {
  const asked = new AbortController();
  const res = await fetch(url, { signal: asked.signal });
  if (!res.ok) throw readError(res.status, await res.text().catch(() => ''));
  asked.abort();
  const link = document.createElement('a');
  link.href = url;
  link.download = '';
  document.body.append(link);
  link.click();
  link.remove();
}

/** The upload of a file into a folder of a place; it answers with a FileAdded. */
export function toPlace(
  place: string,
  file: File,
  { folder = '', existing }: { folder?: string; existing: Existing },
): Pick<UploadRequest, 'file' | 'purpose' | 'url' | 'fields'> {
  return {
    file,
    purpose: 'workspace_file',
    url: urlOf(place),
    fields: { folder, name: file.name, existing },
  };
}

/** For a file that goes along with something for the character: into the shared area. */
export function asAttachment(file: File): ReturnType<typeof toPlace> {
  // She refuses to send it, and QQ does too.
  if (file.size === 0) throw new Error(`「${file.name}」是空文件`);
  return toPlace(SHARED_PLACE, file, { existing: 'number' });
}

export function makeFolder(place: string, path: string): Promise<{ path: string }> {
  return send('POST', `${urlOf(place)}/folders`, { path });
}

/** `modifiedAt` is what it was when the text was read; null writes a new file. */
export function saveText(
  place: string,
  file: { path: string; text: string; modifiedAt: number | null },
): Promise<FileSaved> {
  return send('PUT', `${urlOf(place)}/text`, file);
}

export function renameFile(place: string, path: string, name: string): Promise<{ path: string }> {
  return send('POST', `${urlOf(place)}/rename`, { path, name });
}

export function transferFiles(
  place: string,
  request: {
    action: 'move' | 'copy';
    paths: readonly string[];
    to: { place: string; folder: string };
  },
): Promise<FilesTransferred> {
  return send('POST', `${urlOf(place)}/transfer`, request);
}

export function deleteFiles(place: string, paths: readonly string[]): Promise<void> {
  return send('POST', `${urlOf(place)}/delete`, { paths });
}
