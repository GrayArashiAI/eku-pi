import type { Logger } from 'pino';
import type { AlertRepository } from '../db/alerts.js';
import type { SandboxHealth } from '../pi/sandbox-types.js';
import type { Clock, TimerHandle } from '../util/clock.js';
import { errorText } from '../util/error-text.js';
import type { UpdateChecker } from './update-checker.js';
import type { UpdateInstaller } from './update-installer.js';

const CODE = 'SANDBOX_VERSION';
/** An update replaces the two containers one after the other. */
const FIRST_LOOK_MS = 2 * 60_000;
const LOOK_MS = 5 * 60_000;
const MAX_TRIES = 3;

/**
 * Brings the sandbox and this server back to one version when an update replaced only one of them,
 * and tells the owner when it cannot.
 */
export class SandboxVersionCheck {
  private timer: TimerHandle | null = null;
  private stopped = false;
  private tries = 0;
  /** Why the last try never reached the updater. */
  private refusal: string | null = null;

  constructor(
    private readonly opts: {
      health: SandboxHealth;
      updates: Pick<UpdateChecker, 'status' | 'check'>;
      /** Null without an updater container. */
      installer: Pick<UpdateInstaller, 'start' | 'state'> | null;
      alerts: Pick<AlertRepository, 'has' | 'record' | 'acknowledgeCode'>;
      clock: Clock;
      logger: Logger;
    },
  ) {}

  start(): void {
    this.lookAfter(FIRST_LOOK_MS);
  }

  stop(): void {
    this.stopped = true;
    this.timer?.cancel();
    this.timer = null;
  }

  private lookAfter(ms: number): void {
    this.timer = this.opts.clock.setTimeout(() => {
      this.lookAfter(LOOK_MS);
      // A database that cannot be written, as on a full disk, must not end the process.
      this.look().catch((err: unknown) => {
        this.opts.logger.warn({ err }, "Could not check the sandbox's version");
      });
    }, ms);
  }

  private async look(): Promise<void> {
    const { health, installer, updates, alerts, clock } = this.opts;
    const sandbox = await health.get();
    // The database may be closed by now.
    if (this.stopped || !sandbox.reachable) return;
    if (sandbox.version === updates.status().current) {
      this.tries = 0;
      alerts.acknowledgeCode(CODE, { now: clock.now() });
      return;
    }
    let reason: string | null = null;
    if (installer) {
      const { installing, installError } = await installer.state();
      if (this.stopped || installing) return;
      if (this.tries < MAX_TRIES && (await this.update(installer, sandbox.version))) return;
      if (this.stopped) return;
      reason = this.refusal ?? installError;
    }
    this.tell(sandbox.version, reason);
  }

  /** False when the updater would install a release that the owner has not asked for. */
  private async update(
    installer: Pick<UpdateInstaller, 'start'>,
    sandboxVersion: string | null,
  ): Promise<boolean> {
    const { updates, logger } = this.opts;
    try {
      const { available } = await updates.check();
      // The updater takes the newest images for both containers.
      if (available !== null && available !== sandboxVersion) return false;
      if (this.stopped) return true;
      await installer.start();
      this.refusal = null;
      logger.info({ sandboxVersion }, 'The sandbox has another version, asked for an update');
    } catch (err) {
      this.refusal = errorText(err);
      logger.warn({ err, sandboxVersion }, 'Could not update a sandbox of another version');
    }
    this.tries += 1;
    return true;
  }

  private tell(sandboxVersion: string | null, reason: string | null): void {
    const { updates, installer, alerts, clock } = this.opts;
    const now = clock.now();
    const { current } = updates.status();
    const source = `sandbox:${current}:${sandboxVersion}`;
    alerts.acknowledgeCode(CODE, { exceptSource: source, now });
    if (alerts.has(CODE, source)) return;
    const command = 'docker compose pull && docker compose up -d';
    alerts.record({
      code: CODE,
      severity: 'warn',
      source,
      title: '沙盒和程序的版本不一样，有的功能可能用不了',
      detail: {
        fix: [
          `程序是 ${current}，沙盒是${sandboxVersion === null ? '更早的版本' : ` ${sandboxVersion}`}。`,
          this.tries > 0 ? '自动更新没有成功。' : '',
          reason === null ? '' : `${reason}。`,
          installer
            ? `可以在「系统设置」的「更新」里更新，也可以在服务器上运行 ${command}。`
            : `在服务器上运行 ${command}，就能更新到同一个版本。`,
          '从源码构建时，改为运行 docker compose up -d --build。',
        ].join(''),
      },
      now,
    });
  }
}
