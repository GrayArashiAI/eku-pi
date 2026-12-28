import type {
  BashOperations,
  EditOperations,
  ReadOperations,
  WriteOperations,
} from '@earendil-works/pi-coding-agent';
import type { SandboxHealthStatus } from '@eku-pi/shared';

// What the session manager needs from the sandbox.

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

export interface SandboxHealth {
  /** Never rejects: a sandbox that cannot be asked is an unreachable one. */
  get(): Promise<SandboxHealthStatus>;
}
