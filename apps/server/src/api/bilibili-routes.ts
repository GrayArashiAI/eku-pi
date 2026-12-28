import { type BilibiliStatusDto, sessdataSchema } from '@eku-pi/shared';
import type { Env, Hono } from 'hono';
import type { SessdataStore } from '../bilibili/sessdata.js';
import type { YtDlpRunner } from '../bilibili/yt-dlp.js';
import type { VideoTool } from '../media/video-tool.js';
import type { EntitySessionManager } from '../pi/session-manager.js';
import { readJson } from './http.js';

export interface BilibiliRouteDeps {
  ytDlp: Pick<YtDlpRunner, 'probe' | 'status'>;
  sessdata: Pick<SessdataStore, 'describe' | 'loginState' | 'set' | 'clear'>;
  videoTool: Pick<VideoTool, 'available'>;
  sessionManager: Pick<EntitySessionManager, 'invalidate'>;
}

/** The Bilibili block of the settings page: yt-dlp and ffmpeg status, and the login cookie. */
export function registerBilibiliRoutes<E extends Env>(app: Hono<E>, deps: BilibiliRouteDeps): void {
  const status = async (): Promise<BilibiliStatusDto> => {
    const ytDlp = deps.ytDlp.status();
    const sessdata = deps.sessdata.describe();
    return {
      ytDlp: {
        available: ytDlp.available,
        version: ytDlp.version,
        error: ytDlp.error,
        checkedAt: ytDlp.checkedAt,
        lastSpawnError: ytDlp.lastSpawnError,
      },
      ffmpeg: { available: await deps.videoTool.available() },
      sessdata: {
        configured: sessdata.configured,
        mask: sessdata.mask,
        updatedAt: sessdata.updatedAt,
        expiredAt: sessdata.invalidAt,
      },
      blockedUntil: ytDlp.blockedUntil,
      searchBlockedUntil: ytDlp.searchBlockedUntil,
    };
  };

  app.get('/api/bilibili/status', async (c) => c.json(await status()));

  app.put('/api/bilibili/sessdata', async (c) => {
    const body = sessdataSchema.parse(await readJson(c));
    const before = deps.sessdata.loginState();
    deps.sessdata.set(body.value);
    // bilibili_subtitles is registered only with a login or a transcription model.
    if (before === 'missing') deps.sessionManager.invalidate({ kind: 'all' });
    return c.json(await status());
  });

  app.delete('/api/bilibili/sessdata', async (c) => {
    const before = deps.sessdata.loginState();
    deps.sessdata.clear();
    if (before !== 'missing') deps.sessionManager.invalidate({ kind: 'all' });
    return c.json(await status());
  });

  app.post('/api/bilibili/probe', async (c) => {
    const before = deps.ytDlp.status().available;
    const after = await deps.ytDlp.probe();
    // Whether the Bilibili tools are registered depends on the probe, so every runtime is
    // rebuilt when it changes.
    if (after.available !== before) deps.sessionManager.invalidate({ kind: 'all' });
    return c.json(await status());
  });
}
