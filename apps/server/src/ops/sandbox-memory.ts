import type { Logger } from 'pino';
import type { AlertRepository } from '../db/alerts.js';
import type { SandboxHealth } from '../pi/sandbox-types.js';
import type { Clock, TimerHandle } from '../util/clock.js';

const CODE = 'SANDBOX_MEMORY_LOW';
/** What compose.yaml gives the sandbox. The browser alone takes up to about 400 MB. */
const ENOUGH_BYTES = 2 ** 30;
/** The sandbox restarts on its own when its limit is changed. */
const LOOK_MS = 300_000;

/**
 * Tells the owner once when the sandbox has little memory for its browser, as it does with the
 * compose.yaml of an earlier version. Its /tmp, which holds the browser's data, is small there too,
 * so the notification names both. It counts as read when there is enough memory.
 */
export class SandboxMemoryNotice {
  private timer: TimerHandle | null = null;
  private stopped = false;

  constructor(
    private readonly opts: {
      health: SandboxHealth;
      alerts: Pick<AlertRepository, 'has' | 'record' | 'acknowledgeCode'>;
      clock: Clock;
      logger: Logger;
    },
  ) {}

  start(): void {
    this.lookInTurn();
  }

  stop(): void {
    this.stopped = true;
    this.timer?.cancel();
    this.timer = null;
  }

  private lookInTurn(): void {
    this.timer = this.opts.clock.setTimeout(() => this.lookInTurn(), LOOK_MS);
    // A database that cannot be written, as on a full disk, must not end the process.
    this.look().catch((err: unknown) => {
      this.opts.logger.warn({ err }, "Could not check the sandbox's memory limit");
    });
  }

  private async look(): Promise<void> {
    const status = await this.opts.health.get();
    // The database may be closed by now.
    if (this.stopped || !status.reachable) return;
    this.judge(status.browser ? status.memoryLimitBytes : null);
  }

  private judge(limit: number | null): void {
    const { alerts, clock } = this.opts;
    const now = clock.now();
    const low = limit !== null && limit < ENOUGH_BYTES;
    const source = low ? `memory:${limit}` : undefined;
    alerts.acknowledgeCode(CODE, { exceptSource: source, now });
    if (!low || source === undefined || alerts.has(CODE, source)) return;
    alerts.record({
      code: CODE,
      severity: 'warn',
      source,
      title: `沙盒的内存上限只有 ${Math.round(limit / 2 ** 20)} MB，角色用浏览器打开网页时可能失败`,
      detail: {
        fix: '在服务器上把 compose.yaml 里 sandbox 的 mem_limit 改成 1g，把 tmpfs 里 /tmp 的 size=64m 改成 size=256m，再运行 docker compose up -d。',
      },
      now,
    });
  }
}
