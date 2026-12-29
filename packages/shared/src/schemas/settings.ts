import { z } from 'zod';

/**
 * IANA zone names only. Intl.supportedValuesOf lists one CLDR name per zone, which can be the
 * legacy link (Asia/Calcutta, not Asia/Kolkata), so the name is checked by constructing a
 * formatter instead. Intl also accepts offsets such as '+08:00', and those start with a sign
 * where every IANA name starts with a letter.
 */
export function isValidTimeZone(tz: string): boolean {
  if (!/^[A-Za-z]/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const downloadableMediaKindSchema = z.enum(['image', 'gif', 'video', 'audio', 'file']);

export type DownloadableMediaKind = z.infer<typeof downloadableMediaKindSchema>;

/**
 * What the owner sets on the settings page. Timeouts, cache times, encoder values and other
 * numbers nobody tunes are constants of the server (settings/runtime-settings.ts).
 */
export interface AppSettings {
  /**
   * Time zone of every timestamp shown to the model; the system prompt states it. null follows
   * the server's own zone.
   */
  timeZone: string | null;
  gateway: {
    /** Rows delivered on an entity's first turn, own messages included. */
    initialContextMessages: number;
    /**
     * Most new rows a turn, a steer or a pre-send bounce shows the model; the older ones are
     * only counted, in the turn note or the bounce.
     */
    maxDeliveredMessages: number;
    /**
     * A trigger older than this on arrival, at startup recovery or when a turn that could not
     * start is retried is stored but not answered. Waiting for the speakers or for a running
     * turn does not count against it.
     */
    triggerMaxAgeSec: number;
    /**
     * A message to the chat from a turn that answers the owner waits this long for approval, and
     * from then on until the chat needs a reply.
     */
    sendApprovalWaitSec: number;
  };
  media: {
    downloadKinds: DownloadableMediaKind[];
    /** Stored files above this total are evicted, least recently seen family first. */
    cacheMaxBytes: number;
  };
  transcript: {
    /** The transcript tells why a message was answered or left. */
    showReasons: boolean;
  };
}

/** GET /api/settings and PUT /api/settings */
export interface SettingsResponse {
  settings: AppSettings;
  /** The server's own time zone, used while settings.timeZone is null. */
  systemTimeZone: string;
}

function intRange(min: number, max: number) {
  return z.number().int().min(min).max(max);
}

const timeZoneSchema = z
  .string()
  .refine(isValidTimeZone, { message: '必须是 IANA 时区名，例如 Asia/Shanghai' });

const downloadKindsSchema = z
  .array(downloadableMediaKindSchema)
  .refine((kinds) => new Set(kinds).size === kinds.length, { message: 'downloadKinds 不能重复' });

const fields = {
  gateway: {
    initialContextMessages: intRange(0, 200),
    maxDeliveredMessages: intRange(1, 500),
    // A minute at least: a turn that could not start is retried after half a minute, and the
    // retry checks the trigger's age again.
    triggerMaxAgeSec: intRange(60, 86_400),
    sendApprovalWaitSec: intRange(10, 3600),
  },
  media: {
    downloadKinds: downloadKindsSchema,
    cacheMaxBytes: intRange(1_000_000_000, 1_000_000_000_000),
  },
  transcript: {
    showReasons: z.boolean(),
  },
};

/** Body of PUT /api/settings: every field is required and unknown ones are rejected. */
export const appSettingsInputSchema: z.ZodType<AppSettings> = z.strictObject({
  timeZone: timeZoneSchema.nullable(),
  gateway: z.strictObject(fields.gateway),
  media: z.strictObject(fields.media),
  transcript: z.strictObject(fields.transcript),
});

/** Reads the stored row: missing fields take their defaults, and unknown ones are dropped. */
export const appSettingsSchema: z.ZodType<AppSettings> = z.object({
  timeZone: timeZoneSchema.nullable().default(null),
  gateway: z
    .object({
      initialContextMessages: fields.gateway.initialContextMessages.default(30),
      maxDeliveredMessages: fields.gateway.maxDeliveredMessages.default(100),
      triggerMaxAgeSec: fields.gateway.triggerMaxAgeSec.default(600),
      sendApprovalWaitSec: fields.gateway.sendApprovalWaitSec.default(60),
    })
    .prefault({}),
  media: z
    .object({
      downloadKinds: fields.media.downloadKinds.default(['image', 'gif', 'video', 'audio']),
      cacheMaxBytes: fields.media.cacheMaxBytes.default(1_000_000_000),
    })
    .prefault({}),
  transcript: z
    .object({
      showReasons: fields.transcript.showReasons.default(false),
    })
    .prefault({}),
});

export const DEFAULT_APP_SETTINGS: AppSettings = appSettingsSchema.parse({});
