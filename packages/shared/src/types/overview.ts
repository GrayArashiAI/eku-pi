import type { ModelRole, TriggerType } from './domain.js';

/** The windows the overview can show, each cut into 24 to 30 columns that end now. */
export const OVERVIEW_RANGES = ['24h', '7d', '30d'] as const;
export type OverviewRange = (typeof OVERVIEW_RANGES)[number];

/** One column of the charts; it lasts until the next one's `from`, the last one until now. */
export interface OverviewBucket {
  from: number;
  received: number;
  sent: number;
  /** The whole prompts; `cachedInputTokens` is the part the caches served. */
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number;
  turns: number;
  /** null without a turn. */
  medianTurnMs: number | null;
}

export interface OverviewRoleUsage {
  role: ModelRole;
  calls: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface OverviewChat {
  entityId: string;
  received: number;
  sent: number;
  /** Messages both ways, a number per bucket. */
  activity: number[];
  /** The newest message of the chat, also when it is older than the window. */
  lastMessageAt: number | null;
}

/** GET /api/overview/stats: what happened in one window. */
export interface OverviewStats {
  range: OverviewRange;
  /** The zone whose hours and days the buckets follow. */
  timeZone: string;
  now: number;
  buckets: OverviewBucket[];
  turns: { count: number; medianMs: number | null; p90Ms: number | null };
  /** The roles that were used, most tokens first. */
  roles: OverviewRoleUsage[];
  /** How many turns each reason started. */
  triggers: Partial<Record<TriggerType, number>>;
  chats: OverviewChat[];
  /** What is kept, and how much of it is new. */
  memories: { total: number; added: number };
  media: { total: number; added: number };
  stickers: { total: number; packs: number };
  wakeups: { scheduled: number; nextAt: number | null };
}
