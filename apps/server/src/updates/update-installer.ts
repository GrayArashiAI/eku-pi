import { z } from 'zod';
import type { Clock } from '../util/clock.js';
import type { FetchLike } from '../util/fetch.js';
import { HttpError } from '../util/http-error.js';

/** The `updater` service of compose.yaml, which is Watchtower. */
const UPDATER = 'http://updater:8080';
const TIMEOUT_MS = 10_000;
/** Longer than the update timeout that compose.yaml gives the updater. */
const LIMIT_MS = 65 * 60_000;

const SEE_LOG = '请在服务器上运行 docker compose logs updater 查看原因';

const historySchema = z.object({
  entries: z.array(
    z.object({
      updated: z.number(),
      skipped: z.number(),
      scan_failed: z.boolean().optional(),
      containers: z.array(z.object({ name: z.string(), error: z.string().optional() })).optional(),
    }),
  ),
});

type Outcome = z.infer<typeof historySchema>['entries'][number];

/**
 * Asks the updater container for newer images of this server and the sandbox. It works on its
 * own: a success replaces the container this code runs in, so mostly failures are seen here.
 */
export class UpdateInstaller {
  private startedAt: number | null = null;
  private error: string | null = null;

  constructor(private readonly opts: { token: string; fetch: FetchLike; clock: Clock }) {}

  /** Resolves once the updater has taken the request; throws an HttpError that says why it did not. */
  async start(): Promise<void> {
    if (this.startedAt !== null) return;
    this.startedAt = this.opts.clock.now();
    this.error = null;
    try {
      // Without `async` the update would depend on this connection, which the restart cuts.
      const res = await this.request('/v1/update?async=true', 'POST');
      await res.body?.cancel();
      if (!res.ok) throw new HttpError(400, refusal(res.status));
    } catch (err) {
      this.startedAt = null;
      throw err;
    }
  }

  async state(): Promise<{ installing: boolean; installError: string | null }> {
    if (this.startedAt !== null) {
      const ended = await this.outcome(this.startedAt);
      if (ended) {
        this.startedAt = null;
        this.error = ended.error;
      }
    }
    return { installing: this.startedAt !== null, installError: this.error };
  }

  /** How the update that began at `since` ended; null while it runs. */
  private async outcome(since: number): Promise<{ error: string | null } | null> {
    let entry: Outcome | undefined;
    try {
      const res = await this.request(`/v1/history?since=${new Date(since).toISOString()}`, 'GET');
      if (res.ok) entry = historySchema.parse(await res.json()).entries[0];
      else await res.body?.cancel();
    } catch {
      // Asked again the next time.
    }
    if (entry) return { error: failure(entry) };
    const overdue = this.opts.clock.now() - since > LIMIT_MS;
    return overdue ? { error: `更新没有完成，${SEE_LOG}` } : null;
  }

  private async request(path: string, method: string): Promise<Response> {
    try {
      return await this.opts.fetch(`${UPDATER}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.opts.token}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new HttpError(
        400,
        '连不上更新容器，请确认 .env 里有 COMPOSE_PROFILES=updater，再运行 docker compose up -d',
      );
    }
  }
}

function refusal(status: number): string {
  if (status === 401) {
    return '更新容器不接受 UPDATER_TOKEN，请运行 docker compose up -d，让两个容器使用同一个值';
  }
  if (status === 429) return '更新容器正在忙，请稍后再试';
  return `更新容器返回了错误（HTTP ${status}），${SEE_LOG}`;
}

/** Null when only the sandbox was replaced, which is all there was to do. */
function failure(entry: Outcome): string | null {
  const failed = entry.containers?.find((c) => c.error !== undefined);
  if (failed) return `更新失败，${failed.name}：${failed.error}`;
  if (entry.scan_failed || entry.skipped > 0) return `新版本下载失败，${SEE_LOG}`;
  if (entry.updated > 0) return null;
  return '没有下载到新版本。.env 里用 EKU_VERSION 固定了版本时，要先改成新版本或去掉';
}
