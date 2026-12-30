import { REPOSITORY } from '@eku-pi/shared';
import type { Logger } from 'pino';
import type { AlertRepository } from '../db/alerts.js';
import { GithubClient } from '../net/github.js';
import type { Clock, TimerHandle } from '../util/clock.js';
import type { FetchLike } from '../util/fetch.js';
import { HttpError } from '../util/http-error.js';

const DAY_MS = 86_400_000;
const CODE = 'UPDATE_AVAILABLE';

function parseVersion(text: string): readonly [number, number, number] | null {
  const [, major, minor, patch] = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text) ?? [];
  return major === undefined ? null : [Number(major), Number(minor), Number(patch)];
}

export interface ReleaseStatus {
  /** The running version. */
  current: string;
  /** The latest release when it is newer than the running version. */
  available: string | null;
  /** When GitHub last answered; null before the first answer since the start. */
  checkedAt: number | null;
}

/** Whether version `a` comes after `b`; both without anything behind the three numbers. */
function isNewer(a: string, b: string): boolean {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return false;
  const at = left.findIndex((n, i) => n !== right[i]);
  return at >= 0 && (left[at] as number) > (right[at] as number);
}

/**
 * Asks GitHub for the latest release, at the start, once a day and when the owner says so. A
 * release newer than the running version becomes one notification, however often it is found.
 */
export class UpdateChecker {
  private readonly github: GithubClient;
  private available: string | null = null;
  private checkedAt: number | null = null;
  private running: Promise<ReleaseStatus> | null = null;
  private timer: TimerHandle | null = null;
  private stopped = false;

  constructor(
    private readonly opts: {
      /** The running version. */
      version: string;
      alerts: Pick<AlertRepository, 'has' | 'record' | 'acknowledgeCode'>;
      fetch: FetchLike;
      clock: Clock;
      logger: Logger;
    },
  ) {
    this.github = new GithubClient(opts);
  }

  start(): void {
    this.checkDaily();
  }

  stop(): void {
    this.stopped = true;
    this.timer?.cancel();
    this.timer = null;
  }

  status(): ReleaseStatus {
    return { current: this.opts.version, available: this.available, checkedAt: this.checkedAt };
  }

  /** Whether only the third number grew. Such a release needs no change to .env or compose.yaml. */
  isPatchRelease(): boolean {
    const [next, current] = [this.available, this.opts.version].map((v) => parseVersion(v ?? ''));
    return !!next && !!current && next[0] === current[0] && next[1] === current[1];
  }

  /** Throws an HttpError that says why when GitHub does not answer; callers share one request. */
  check(): Promise<ReleaseStatus> {
    this.running ??= this.ask().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private checkDaily(): void {
    this.timer = this.opts.clock.setTimeout(() => this.checkDaily(), DAY_MS);
    this.check().catch((err: unknown) => {
      this.opts.logger.warn({ err }, 'Could not look for a new release');
    });
  }

  private async ask(): Promise<ReleaseStatus> {
    const tag = await this.github.latestReleaseTag(REPOSITORY);
    const latest = parseVersion(tag)?.join('.');
    if (latest === undefined) throw new HttpError(400, `看不懂 GitHub 上的版本号 ${tag}`);
    // The database may be closed by now.
    if (this.stopped) return this.status();
    this.checkedAt = this.opts.clock.now();
    this.available = isNewer(latest, this.opts.version) ? latest : null;
    this.notify(this.available);
    return this.status();
  }

  /** Marks what was said about other versions as read: they are installed or have been followed. */
  private notify(available: string | null): void {
    const { alerts, version, clock } = this.opts;
    const now = clock.now();
    const source = available === null ? undefined : `update:${available}`;
    alerts.acknowledgeCode(CODE, { exceptSource: source, now });
    if (available === null || source === undefined || alerts.has(CODE, source)) return;
    alerts.record({
      code: CODE,
      severity: 'info',
      source,
      title: `有新版本 ${available}，正在使用的是 ${version}`,
      detail: { version: available },
      now,
    });
  }
}
