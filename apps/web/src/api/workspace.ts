import type { WorkspaceFolder } from '@eku-pi/shared';
import { apiFetch } from './client.js';
import type { UploadRequest } from './upload.js';

/** A file that is in a chat's workspace. */
export interface WorkspaceFile {
  /** From the top of the workspace. */
  path: string;
  /** null where the sandbox cannot tell. */
  byteLength: number | null;
}

export const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

const urlOf = (entityId: string) => `/api/entities/${entityId}/workspace`;
const at = (path: string) => `?path=${encodeURIComponent(path)}`;

export function listWorkspace(entityId: string, folder: string): Promise<WorkspaceFolder> {
  return apiFetch(`${urlOf(entityId)}${at(folder)}`);
}

export function removeFromWorkspace(entityId: string, path: string): Promise<void> {
  return apiFetch(`${urlOf(entityId)}${at(path)}`, { method: 'DELETE' });
}

/** The file itself: a picture is shown by the browser, anything else is downloaded. */
export function workspaceFileUrl(entityId: string, path: string): string {
  return `${urlOf(entityId)}/file${at(path)}`;
}

/** The upload of a file into a chat's workspace; it answers with a WorkspaceFileAdded. */
export function toWorkspace(
  entityId: string,
  file: File,
  {
    folder = '',
    existing,
  }: {
    folder?: string;
    /** What happens when a file has its name: it is replaced, or the new one gets a number. */
    existing: 'refuse' | 'replace' | 'number';
  },
): Pick<UploadRequest, 'file' | 'purpose' | 'url' | 'fields'> {
  return {
    file,
    purpose: 'workspace_file',
    url: `${urlOf(entityId)}/files`,
    fields: { folder, name: file.name, existing },
  };
}
