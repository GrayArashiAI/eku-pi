import { sessdataSchema } from '@eku-pi/shared';
import type { Logger } from 'pino';
import type { AlertSink } from '../db/alerts.js';
import type { AppSecretRepository } from '../db/app-secrets.js';
import type { Clock } from '../util/clock.js';

const KEY = 'bilibili_sessdata';

export type SessdataState =
  /** `updatedAt` names the stored value, so a refusal is pinned to the value that was sent. */
  | { state: 'valid'; value: string; updatedAt: number }
  | { state: 'missing' }
  | { state: 'expired'; invalidAt: number };

export interface SessdataInfo {
  configured: boolean;
  mask: string | null;
  updatedAt: number | null;
  /** When Bilibili stopped taking the stored value; null while it is valid. */
  invalidAt: number | null;
}

/**
 * The Bilibili login cookie the owner pastes in, encrypted at rest. It only ever leaves the
 * store as a yt-dlp cookie file; the status shows its mask.
 */
export class SessdataStore {
  constructor(
    private readonly opts: {
      secrets: AppSecretRepository;
      alerts: AlertSink;
      clock: Clock;
      logger: Logger;
    },
  ) {}

  current(): SessdataState {
    const stored = this.opts.secrets.get(KEY);
    if (!stored) return { state: 'missing' };
    if (stored.invalidAt !== null) return { state: 'expired', invalidAt: stored.invalidAt };
    return { state: 'valid', value: stored.secret, updatedAt: stored.updatedAt };
  }

  /** current() without the value: never decrypts. */
  loginState(): SessdataState['state'] {
    const info = this.opts.secrets.describe(KEY);
    if (!info) return 'missing';
    return info.invalidAt === null ? 'valid' : 'expired';
  }

  describe(): SessdataInfo {
    const info = this.opts.secrets.describe(KEY);
    return {
      configured: info !== null,
      mask: info?.mask ?? null,
      updatedAt: info?.updatedAt ?? null,
      invalidAt: info?.invalidAt ?? null,
    };
  }

  /** Stores a new value and clears the expired mark. */
  set(value: string): void {
    // The cookie file line is built from it, so a tab or line break must never get in.
    const checked = sessdataSchema.shape.value.parse(value);
    this.opts.secrets.set(KEY, checked, this.opts.clock.now());
    this.opts.logger.info('Bilibili SESSDATA set');
  }

  clear(): void {
    if (this.opts.secrets.delete(KEY)) this.opts.logger.info('Bilibili SESSDATA deleted');
  }

  /**
   * Marks the value set at `updatedAt` expired; alerts only when it was valid until now. A value
   * the owner saved while the refused one was in use is left valid.
   */
  markExpired(updatedAt: number): void {
    const now = this.opts.clock.now();
    if (!this.opts.secrets.markInvalid(KEY, updatedAt, now)) return;
    this.opts.logger.warn('Bilibili refused the stored SESSDATA; marked expired');
    this.opts.alerts.record({
      code: 'BILIBILI_LOGIN_EXPIRED',
      severity: 'warn',
      source: 'bilibili:sessdata',
      title: 'B 站登录已失效，字幕取不到了，请在设置里换新的 SESSDATA',
      now,
    });
  }
}
