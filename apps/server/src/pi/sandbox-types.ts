import type {
  BashOperations,
  EditOperations,
  ReadOperations,
  WriteOperations,
} from '@earendil-works/pi-coding-agent';
import type {
  SandboxEntry,
  SandboxFindResponse,
  SandboxHealthStatus,
  SandboxListResponse,
  SandboxUsageResponse,
} from '@eku-pi/shared';

// What the server needs from the sandbox: the session manager a client for each chat's character,
// the web console the files of a place.

export interface SandboxBashLimits {
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
  maxOutputBytes: number;
}

/** What the character of one chat may do, who only reads the shared files. */
export interface SandboxClient {
  /** The bytes of a file; a directory is refused. */
  readFile(absolutePath: string): Promise<Buffer>;
  /** The shared file she may mean by a path that has none, as she writes it; null without one. */
  findShared(absolutePath: string): Promise<string | null>;
  /** For the read tool, to which a directory reads as the names of what is in it. */
  createReadOperations(): ReadOperations;
  createWriteOperations(): WriteOperations;
  createEditOperations(): EditOperations;
  createBashOperations(): BashOperations;
}

export type SandboxClientFactory = (opts: { entityId: string }) => SandboxClient;

/** A file on its way out of the sandbox. */
export interface OpenedFile {
  /** Of the whole file, also when only a part was asked for. */
  size: number;
  modifiedAt: number;
  /** Cancelling it ends the sandbox's request. */
  body: ReadableStream<Uint8Array>;
}

/**
 * The files of a place, `shared` or a chat's workspace, as the owner handles them. Paths go from
 * its top, which is ''.
 */
export interface PlaceFiles {
  /** null when there is nothing. */
  stat(path: string): Promise<SandboxEntry | null>;
  list(path: string, limit: number): Promise<SandboxListResponse>;
  /** What has the query in its name, in any folder. */
  find(query: string, limit: number): Promise<SandboxFindResponse>;
  /** `start` and `end` are inclusive. The signal ends the request, also while the body is read. */
  open(
    path: string,
    opts?: { start?: number; end?: number; signal?: AbortSignal },
  ): Promise<OpenedFile>;
  /** Writes a file and the folders it is in, over one that is there. */
  write(path: string, bytes: Buffer): Promise<void>;
  makeFolder(path: string): Promise<void>;
  /** Refused with 409 when something is at `to`; `skipped` counts links, which stay behind. */
  transfer(
    path: string,
    to: { place: string; path: string },
    action: 'move' | 'copy',
  ): Promise<{ skipped: number }>;
  /** A folder goes with everything in it. */
  remove(path: string): Promise<void>;
  usage(): Promise<SandboxUsageResponse>;
}

/** Only for the owner's requests: under `shared` it changes the files that every chat reads. */
export type PlaceFilesFactory = (place: string) => PlaceFiles;

export interface SandboxHealth {
  /** Never rejects: a sandbox that cannot be asked is an unreachable one. */
  get(): Promise<SandboxHealthStatus>;
}
