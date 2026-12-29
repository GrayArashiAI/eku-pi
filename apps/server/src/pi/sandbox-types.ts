import type {
  BashOperations,
  EditOperations,
  ReadOperations,
  WriteOperations,
} from '@earendil-works/pi-coding-agent';
import type { SandboxHealthStatus, SandboxListResponse } from '@eku-pi/shared';

// What the server needs from the sandbox: the session manager a client, the web console a
// chat's files.

export interface SandboxBashLimits {
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
  maxOutputBytes: number;
}

export interface SandboxClient {
  /** The bytes of a file; a directory is refused. */
  readFile(absolutePath: string): Promise<Buffer>;
  /** For the read tool, to which a directory reads as the names of what is in it. */
  createReadOperations(): ReadOperations;
  createWriteOperations(): WriteOperations;
  createEditOperations(): EditOperations;
  createBashOperations(): BashOperations;
}

export type SandboxClientFactory = (opts: { entityId: string }) => SandboxClient;

/** The files of one chat. Paths may be relative to its workspace. */
export interface WorkspaceFiles {
  /** The bytes of a file; a directory is refused. */
  readFile(path: string): Promise<Buffer>;
  /** Writes a file and the directories it is in, over one that is there. */
  putFile(path: string, bytes: Buffer): Promise<void>;
  /** null when there is nothing. */
  stat(path: string): Promise<{ isDirectory: boolean } | null>;
  list(path: string): Promise<SandboxListResponse>;
  /** A directory goes with everything in it. */
  remove(path: string): Promise<void>;
}

export type WorkspaceFilesFactory = (opts: { entityId: string }) => WorkspaceFiles;

export interface SandboxHealth {
  /** Never rejects: a sandbox that cannot be asked is an unreachable one. */
  get(): Promise<SandboxHealthStatus>;
}
