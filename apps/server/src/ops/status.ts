import { cutText } from '@eku-pi/shared';
import { AlertRepository } from '../db/alerts.js';
import { accounts } from '../db/schema.js';
import type { SandboxHealth } from '../pi/sandbox-types.js';
import type { UpdateChecker } from '../updates/update-checker.js';
import type { Clock } from '../util/clock.js';
import { type OpsChat, type OpsChatDeps, readChats } from './chats.js';
import { opsTime } from './time.js';
import { readTurns, type TurnSummary } from './turns.js';

const NOTIFICATIONS = 20;
const RECENT_TURNS = 10;
const MAX_DETAIL_CHARS = 300;

export interface OpsStatus {
  version: string;
  /** null while this is the latest one, or GitHub has not been asked yet. */
  newVersion: string | null;
  startedAt: string;
  now: string;
  timeZone: string;
  accounts: Array<{ name: string; status: string; error: string | null }>;
  /** Without the sandbox she has no workspace; one that cannot isolate runs no commands. */
  sandbox: {
    files: boolean;
    commands: boolean;
    error: string | null;
    /** It has another version than the program: an update replaced only one of the two. */
    outdated: boolean;
  };
  chats: OpsChat[];
  /** The newest that are unread or were raised since the start, oldest first. */
  notifications: Array<{
    /** The last time. */
    at: string;
    /** The first time. */
    firstAt: string;
    count: number;
    /** Raised since this start, though a read one can have counted it. */
    sinceStart: boolean;
    severity: string;
    title: string;
    detail: string;
  }>;
  /** Older ones that belong to them were left out. */
  moreNotifications: boolean;
  recentTurns: TurnSummary[];
}

export interface OpsStatusDeps extends OpsChatDeps {
  updates: Pick<UpdateChecker, 'status'>;
  sandboxHealth: SandboxHealth;
  clock: Clock;
  startedAt: number;
}

/** Whether everything runs, in one answer. */
export async function readStatus(deps: OpsStatusDeps, timeZone: string): Promise<OpsStatus> {
  const { handle, clock, startedAt } = deps;
  const time = (at: number) => opsTime(at, timeZone);
  const { current, available } = deps.updates.status();
  const sandbox = await deps.sandboxHealth.get();
  const alerts = new AlertRepository(handle).listUnreadOrSince(startedAt, NOTIFICATIONS + 1);
  return {
    version: current,
    newVersion: available,
    startedAt: time(startedAt),
    now: time(clock.now()),
    timeZone,
    accounts: handle.db
      .select({ name: accounts.name, status: accounts.status, error: accounts.lastError })
      .from(accounts)
      .orderBy(accounts.createdAt)
      .all(),
    sandbox: sandbox.reachable
      ? {
          files: true,
          commands: sandbox.isolation.available,
          error: sandbox.isolation.reason,
          outdated: sandbox.version !== current,
        }
      : { files: false, commands: false, error: sandbox.error, outdated: false },
    chats: readChats(deps),
    notifications: alerts
      .slice(0, NOTIFICATIONS)
      .reverse()
      .map(({ lastAt, createdAt, count, severity, title, detailJson }) => ({
        at: time(lastAt ?? createdAt),
        firstAt: time(createdAt),
        count,
        sinceStart: (lastAt ?? createdAt) >= startedAt,
        severity,
        title,
        detail: cutText(detailJson, MAX_DETAIL_CHARS),
      })),
    moreNotifications: alerts.length > NOTIFICATIONS,
    recentTurns: readTurns(handle, { limit: RECENT_TURNS }, timeZone),
  };
}
