import { z } from 'zod';
import { entityIdSchema } from '../schemas/ids.js';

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

export const sandboxReadRequestSchema = z.strictObject({
  entityId: entityIdSchema,
  path: sandboxPathSchema,
  encoding: z.enum(['utf8', 'base64']),
});

export const sandboxReadResponseSchema = z.strictObject({
  data: z.string(),
  byteLength: z.number().int().nonnegative(),
  /** Sniffed from the first 16 bytes; null when the file is not a known image type. */
  mimeType: z.string().nullable(),
});

export const sandboxWriteRequestSchema = z.strictObject({
  entityId: entityIdSchema,
  path: sandboxPathSchema,
  data: z.string(),
  encoding: z.enum(['utf8', 'base64']),
});

export const sandboxWriteResponseSchema = z.strictObject({
  ok: z.literal(true),
  byteLength: z.number().int().nonnegative(),
});

export const sandboxAccessRequestSchema = z.strictObject({
  entityId: entityIdSchema,
  path: sandboxPathSchema,
  mode: z.enum(['exists', 'read', 'write']),
});

export const sandboxAccessResponseSchema = z.strictObject({
  ok: z.boolean(),
  isDirectory: z.boolean().optional(),
  byteLength: z.number().int().nonnegative().optional(),
});

export const sandboxListRequestSchema = z.strictObject({
  entityId: entityIdSchema,
  path: sandboxPathSchema,
});

export const sandboxListResponseSchema = z.strictObject({
  /** What is in the directory, sorted by name and cut to what the sandbox lists at most. */
  entries: z.array(
    z.strictObject({
      name: z.string(),
      isDirectory: z.boolean(),
      /** null for anything but a file, and for one whose folder does not let it be measured. */
      byteLength: z.number().int().nonnegative().nullable(),
      modifiedAt: z.number().nullable(),
    }),
  ),
  /** Entries left out of the list. */
  more: z.number().int().nonnegative(),
});

export const sandboxMkdirRequestSchema = z.strictObject({
  entityId: entityIdSchema,
  path: sandboxPathSchema,
});

export const sandboxMkdirResponseSchema = z.strictObject({ ok: z.literal(true) });

/** Deletes a file, or a directory with everything in it. */
export const sandboxRemoveRequestSchema = z.strictObject({
  entityId: entityIdSchema,
  path: sandboxPathSchema,
});

export const sandboxRemoveResponseSchema = z.strictObject({ ok: z.literal(true) });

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

export type SandboxListResponse = z.infer<typeof sandboxListResponseSchema>;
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
      /** Null when it has no limit, or does not say. */
      memoryLimitBytes: number | null;
      checkedAt: number;
    };
