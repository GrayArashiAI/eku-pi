import type { WorkspaceAccess } from './domain.js';

export interface WorkspaceEntry {
  name: string;
  isDirectory: boolean;
  /** null where the sandbox cannot tell, and for a folder. */
  byteLength: number | null;
  modifiedAt: number | null;
}

/** GET /api/entities/:id/workspace: what is in one folder of a chat's workspace. */
export interface WorkspaceFolder {
  /** Folders first, each by name. */
  entries: WorkspaceEntry[];
  /** Entries left out of the list. */
  more: number;
  /** What the chat's character may do there. */
  access: WorkspaceAccess;
}

/** POST /api/entities/:id/workspace/files: the uploaded file as it is stored. */
export interface WorkspaceFileAdded {
  /** From the top of the workspace, as she names it to send it. */
  path: string;
}
