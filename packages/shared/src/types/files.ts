import type { WorkspaceAccess } from './domain.js';

// The files the owner manages: `/api/files/{place}`, where a place is `shared` or an entity id.
// Paths go from the top of the place, without a leading slash.

export interface FileEntry {
  name: string;
  isDirectory: boolean;
  /** null where the sandbox cannot tell, and for a folder. */
  byteLength: number | null;
  modifiedAt: number | null;
}

/** GET /api/files/{place}: what is in one folder. */
export interface FileFolder {
  /** Folders first, each by name. */
  entries: FileEntry[];
  /** Entries left out of the list. */
  more: number;
  /** What the chat's character may do with files; null for the shared ones. */
  access: WorkspaceAccess | null;
}

/** GET /api/files/{place}/search: what has the words in its name, in any folder. */
export interface FileSearch {
  entries: Array<FileEntry & { path: string }>;
  /** There are more than the list shows. */
  more: boolean;
}

/** GET /api/files/{place}/usage. */
export interface FileUsage {
  /** null when the place is full or cannot be measured. */
  byteLength: number | null;
  quotaBytes: number;
}

/** POST /api/files/{place}: an uploaded file as it is stored. */
export interface FileAdded {
  path: string;
  /** false when the very same file was there already, or one was replaced. */
  created: boolean;
}

/** PUT /api/files/{place}/text. */
export interface FileSaved {
  byteLength: number;
  modifiedAt: number | null;
}

/** POST /api/files/{place}/transfer: where each of the paths went, in their order. */
export interface FilesTransferred {
  paths: string[];
  /** Links and the like, which are not copied. With any, a moved folder is still in both places. */
  skipped: number;
}
