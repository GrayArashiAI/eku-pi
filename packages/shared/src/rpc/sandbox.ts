import { z } from 'zod';
import { entityIdSchema, placeSchema } from '../schemas/ids.js';

/** Upper bounds the sandbox enforces no matter what the app settings say. */
export const SANDBOX_HARD_MAX_TIMEOUT_MS = 120_000;
export const SANDBOX_HARD_MAX_OUTPUT_BYTES = 1_048_576;
/** Lower bounds of the bash request; the client clamps model-requested timeouts up to this. */
export const SANDBOX_MIN_TIMEOUT_MS = 500;
export const SANDBOX_MIN_OUTPUT_BYTES = 1024;

/**
 * The shared secret between app and sandbox, read from the same secret file by both. Whitespace
 * is rejected instead of trimmed, so both sides always compare the same bytes; write the file
 * without a trailing newline.
 */
export const sandboxTokenSchema = z
  .string()
  .regex(
    /^[!-~]{16,4096}$/,
    'sandbox token must be 16-4096 printable ASCII characters without whitespace',
  );

const sandboxPathSchema = z.string().min(1).max(4096);

/**
 * Where a file request works. `entityId` is a chat, which also reads `/shared/...`, or `shared`,
 * under which the owner changes the shared files. The field keeps its name from before there were
 * shared files, so that an app and a sandbox of different versions still understand each other.
 */
const placed = { entityId: placeSchema, path: sandboxPathSchema };

export const sandboxReadRequestSchema = z.strictObject({
  ...placed,
  encoding: z.enum(['utf8', 'base64']),
});

export const sandboxReadResponseSchema = z.strictObject({
  data: z.string(),
  byteLength: z.number().int().nonnegative(),
  /** Sniffed from the first 16 bytes; null when the file is not a known image type. */
  mimeType: z.string().nullable(),
});

export const sandboxWriteRequestSchema = z.strictObject({
  ...placed,
  data: z.string(),
  encoding: z.enum(['utf8', 'base64']),
});

export const sandboxWriteResponseSchema = z.strictObject({
  ok: z.literal(true),
  byteLength: z.number().int().nonnegative(),
});

export const sandboxAccessRequestSchema = z.strictObject({
  ...placed,
  mode: z.enum(['exists', 'read', 'write']),
});

export const sandboxAccessResponseSchema = z.strictObject({
  ok: z.boolean(),
  isDirectory: z.boolean().optional(),
  byteLength: z.number().int().nonnegative().optional(),
});

/** Entries of one listing without a `limit`: the chat model reads them all. */
export const SANDBOX_LISTED_ENTRIES = 500;
export const SANDBOX_MAX_LISTED_ENTRIES = 5000;

export const sandboxListRequestSchema = z.strictObject({
  ...placed,
  limit: z.number().int().min(1).max(SANDBOX_MAX_LISTED_ENTRIES).optional(),
});

const sandboxEntrySchema = z.strictObject({
  name: z.string(),
  isDirectory: z.boolean(),
  /** null for anything but a file, and for one whose folder does not let it be measured. */
  byteLength: z.number().int().nonnegative().nullable(),
  modifiedAt: z.number().nullable(),
});

export const sandboxListResponseSchema = z.strictObject({
  /** What is in the directory, sorted by name and cut to what the sandbox lists at most. */
  entries: z.array(sandboxEntrySchema),
  /** Entries left out of the list. */
  more: z.number().int().nonnegative(),
});

export const sandboxMkdirRequestSchema = z.strictObject({
  ...placed,
});

export const sandboxMkdirResponseSchema = z.strictObject({ ok: z.literal(true) });

/** Deletes a file, or a directory with everything in it. */
export const sandboxRemoveRequestSchema = z.strictObject({
  ...placed,
});

export const sandboxRemoveResponseSchema = z.strictObject({ ok: z.literal(true) });

export const sandboxStatRequestSchema = z.strictObject(placed);

export const sandboxStatResponseSchema = z.strictObject({
  /** null when there is nothing. */
  entry: sandboxEntrySchema.nullable(),
});

/**
 * The bytes of a file, answered as they are instead of in JSON, with the headers below. Without
 * `start` and `end`, which are inclusive, it is the whole file. There is no limit on its size.
 */
export const sandboxFileRequestSchema = z.strictObject({
  ...placed,
  start: z.number().int().nonnegative().optional(),
  end: z.number().int().nonnegative().optional(),
});
/** The size of the whole file, also when only a part of it was asked for. */
export const SANDBOX_FILE_SIZE_HEADER = 'x-eku-file-size';
export const SANDBOX_FILE_MODIFIED_HEADER = 'x-eku-file-modified';

/** Files and folders whose name has `query` in it, in any case, in every folder below the top. */
export const sandboxFindRequestSchema = z.strictObject({
  entityId: placeSchema,
  query: z.string().min(1).max(255),
  limit: z.number().int().min(1).max(SANDBOX_MAX_LISTED_ENTRIES),
});

export const sandboxFindResponseSchema = z.strictObject({
  /** `path` is from the top of the place. */
  entries: z.array(sandboxEntrySchema.extend({ path: z.string() })),
  /** There are more than the limit. */
  more: z.boolean(),
});

/**
 * Copies or moves a file, or a folder with everything in it, also between two places. What is
 * neither a file nor a folder, such as a symlink, stays behind when it goes to another place or is
 * copied. Refused with 409 when there is something at `to`.
 */
export const sandboxTransferRequestSchema = z.strictObject({
  from: z.strictObject(placed),
  to: z.strictObject(placed),
  move: z.boolean(),
});

export const sandboxTransferResponseSchema = z.strictObject({
  /** How many links and the like stayed behind. A move that leaves any behind deletes nothing. */
  skipped: z.number().int().nonnegative(),
});

export const sandboxUsageRequestSchema = z.strictObject({ entityId: placeSchema });

export const sandboxUsageResponseSchema = z.strictObject({
  /** null when it is over a limit or cannot be measured, as nothing more can be written then. */
  byteLength: z.number().int().nonnegative().nullable(),
  quotaBytes: z.number().int().positive(),
});

export const sandboxBashRequestSchema = z.strictObject({
  entityId: entityIdSchema,
  command: z.string().min(1).max(16_384),
  cwd: sandboxPathSchema.optional(),
  timeoutMs: z.number().int().min(SANDBOX_MIN_TIMEOUT_MS).max(SANDBOX_HARD_MAX_TIMEOUT_MS),
  maxOutputBytes: z.number().int().min(SANDBOX_MIN_OUTPUT_BYTES).max(SANDBOX_HARD_MAX_OUTPUT_BYTES),
});

export const sandboxBashResponseSchema = z.strictObject({
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
  /** stdout and stderr merged in the order the command wrote them. */
  output: z.string(),
  timedOut: z.boolean(),
  truncated: z.boolean(),
  killedReason: z.enum(['timeout', 'output_limit', 'aborted']).nullable(),
});

/** Longest a page may take in the sandbox's browser. */
export const SANDBOX_MAX_PAGE_TIMEOUT_MS = 60_000;

const sandboxPageFields = {
  url: z.url({ protocol: /^https?$/ }).max(4096),
  timeoutMs: z.number().int().min(SANDBOX_MIN_TIMEOUT_MS).max(SANDBOX_MAX_PAGE_TIMEOUT_MS),
};

/** Opens a page in the browser and returns it as its scripts left it. */
export const sandboxPageRequestSchema = z.strictObject({
  ...sandboxPageFields,
  /** The page is cut there. */
  maxBytes: z.number().int().min(1).max(20_000_000),
});

export const sandboxPageResponseSchema = z.strictObject({
  finalUrl: z.string(),
  html: z.string(),
  truncated: z.boolean(),
});

/** Opens a page and returns what one of its own requests was answered. */
export const sandboxPageReplyRequestSchema = z.strictObject({
  ...sandboxPageFields,
  /** The request: its path, and the query parameters that tell it from others. */
  path: z.string().startsWith('/').max(1024),
  query: z.record(z.string(), z.string()),
});

export const sandboxPageReplyResponseSchema = z.strictObject({ body: z.string() });

export const sandboxIsolationSchema = z.strictObject({
  available: z.boolean(),
  reason: z.string().nullable(),
  landlockAbi: z.number().int().nullable(),
  /** Landlock ABI 4+: TCP connect is limited to the egress port list. */
  tcpPorts: z.boolean(),
  /** Landlock ABI 6+: confined processes cannot signal anything outside their run. */
  signalScope: z.boolean(),
});

/**
 * The /health header with the sandbox's version. It is not in the body: servers up to 0.1.6 refuse
 * a body with a field they do not know.
 */
export const SANDBOX_VERSION_HEADER = 'x-eku-version';
/** Set to `ready` where the sandbox has a browser; a header for the same reason. */
export const SANDBOX_BROWSER_HEADER = 'x-eku-browser';
/** `ready` when commands can start the browser themselves, through Playwright. */
export const SANDBOX_COMMAND_BROWSER_HEADER = 'x-eku-command-browser';
/** The most memory in bytes the sandbox may take; absent without a limit. */
export const SANDBOX_MEMORY_HEADER = 'x-eku-memory-limit';

export const sandboxHealthResponseSchema = z.strictObject({
  ok: z.literal(true),
  isolation: sandboxIsolationSchema,
});

/** Body of every non-2xx sandbox response; `reason` is set on 503 (isolation unavailable). */
export const sandboxErrorResponseSchema = z.strictObject({
  error: z.string(),
  reason: z.string().optional(),
});

export type SandboxEntry = z.infer<typeof sandboxEntrySchema>;
export type SandboxListResponse = z.infer<typeof sandboxListResponseSchema>;
export type SandboxFindResponse = z.infer<typeof sandboxFindResponseSchema>;
export type SandboxUsageResponse = z.infer<typeof sandboxUsageResponseSchema>;
export type SandboxBashRequest = z.infer<typeof sandboxBashRequestSchema>;
export type SandboxBashResponse = z.infer<typeof sandboxBashResponseSchema>;
export type SandboxPageRequest = z.infer<typeof sandboxPageRequestSchema>;
export type SandboxPageResponse = z.infer<typeof sandboxPageResponseSchema>;
export type SandboxPageReplyRequest = z.infer<typeof sandboxPageReplyRequestSchema>;
export type SandboxPageReplyResponse = z.infer<typeof sandboxPageReplyResponseSchema>;
export type SandboxIsolation = z.infer<typeof sandboxIsolationSchema>;
export type SandboxErrorResponse = z.infer<typeof sandboxErrorResponseSchema>;

/** What the server last heard from the sandbox: GET /api/sandbox/status. */
export type SandboxHealthStatus =
  | { reachable: false; error: string; checkedAt: number }
  | {
      reachable: true;
      isolation: SandboxIsolation;
      /** Null for a sandbox up to 0.1.6, which does not say. */
      version: string | null;
      /** It has a browser that opens pages. */
      browser: boolean;
      /** Commands can start it too. False for a sandbox up to 0.1.8, which has no Playwright. */
      commandBrowser: boolean;
      /** Null when it has no limit, or does not say. */
      memoryLimitBytes: number | null;
      checkedAt: number;
    };
