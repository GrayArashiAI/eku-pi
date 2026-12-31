import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Logger } from 'pino';
import { z } from 'zod';
import { AccountCredentialsError } from '../adapters/qq/credentials.js';
import type { AuthService } from '../auth/service.js';
import type { SessdataStore } from '../bilibili/sessdata.js';
import type { YtDlpRunner } from '../bilibili/yt-dlp.js';
import type { SecretCipher } from '../config/crypto.js';
import type { AppConfig } from '../config/env.js';
import { cameThroughSocket } from '../control/local-socket.js';
import type { DatabaseHandle } from '../db/database.js';
import { EntityRepository } from '../db/entities.js';
import { TurnSnapshotRepository } from '../db/turn-snapshots.js';
import type { Gateway } from '../gateway/gateway.js';
import type { MediaAnalyzer } from '../media/analyzer.js';
import type { MediaCache } from '../media/cache.js';
import type { MediaDescriptionService } from '../media/describe/service.js';
import { MediaLibrary } from '../media/library.js';
import type { MediaFiles } from '../media/media-files.js';
import type { OwnerFiles } from '../media/owner-files.js';
import type { SendPreparer } from '../media/send-prep.js';
import type { MediaStore } from '../media/types.js';
import type { VideoTool } from '../media/video-tool.js';
import type { MemoryService } from '../memory/service.js';
import type { MessageViewBuilder } from '../messages/message-view.js';
import type { SafeFetcher } from '../net/safe-fetch.js';
import type { PlaceFilesFactory, SandboxHealth } from '../pi/sandbox-types.js';
import type { EntitySessionManager } from '../pi/session-manager.js';
import { ModelSyncError, type ProviderCatalog } from '../providers/catalog.js';
import type { KeyPool } from '../providers/key-pool.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { SkillLibrary } from '../skills/library.js';
import { LiveTranscript } from '../transcript/live.js';
import { MessageSearch } from '../transcript/message-search.js';
import { TranscriptReader } from '../transcript/transcript.js';
import type { UpdateChecker } from '../updates/update-checker.js';
import type { UpdateInstaller } from '../updates/update-installer.js';
import type { UploadStore } from '../uploads/upload-store.js';
import { type Clock, RealClock } from '../util/clock.js';
import { HttpError } from '../util/http-error.js';
import type { WakeupService } from '../wakeup/service.js';
import { registerAccountRoutes } from './account-routes.js';
import { registerAlertRoutes } from './alert-routes.js';
import { registerAuthRoutes } from './auth-routes.js';
import { registerAvatarRoutes } from './avatar-routes.js';
import { registerBilibiliRoutes } from './bilibili-routes.js';
import { registerEntityRoutes } from './entity-routes.js';
import { registerFileRoutes, workspaceAccess } from './file-routes.js';
import { noStoreJson, sameOriginOnly } from './http.js';
import { registerJudgmentRoutes } from './judgment-routes.js';
import { registerMediaRoutes } from './media-routes.js';
import { registerMemoryRoutes } from './memory-routes.js';
import { registerModelGroupRoutes } from './model-group-routes.js';
import { registerOpsRoutes } from './ops-routes.js';
import { registerOverviewRoutes } from './overview-routes.js';
import { registerPeopleRoutes } from './people-routes.js';
import { registerPersonaRoutes } from './persona-routes.js';
import { registerProviderRoutes } from './provider-routes.js';
import { registerSettingsRoutes } from './settings-routes.js';
import { registerSkillRoutes } from './skill-routes.js';
import { registerStaticApp } from './static-app.js';
import { registerStickerRoutes } from './sticker-routes.js';
import { registerTranscriptRoutes } from './transcript-routes.js';
import { registerTransferRoutes } from './transfer-routes.js';
import { registerUpdateRoutes } from './update-routes.js';
import { registerUploadRoutes } from './upload-routes.js';
import { registerWakeupRoutes } from './wakeup-routes.js';

export interface ServerAppDeps {
  startedAt: number;
  config: AppConfig;
  handle: DatabaseHandle;
  cipher: SecretCipher;
  auth: AuthService;
  gateway: Gateway;
  sessionManager: EntitySessionManager;
  settings: AppSettingsService;
  messageViews: MessageViewBuilder;
  mediaStore: MediaStore;
  mediaFiles: MediaFiles;
  mediaAnalyzer: MediaAnalyzer;
  mediaCache: MediaCache;
  describer: MediaDescriptionService;
  memory: MemoryService;
  videoTool: VideoTool;
  ytDlp: YtDlpRunner;
  fetcher: SafeFetcher;
  sessdata: SessdataStore;
  wakeups: WakeupService;
  skills: SkillLibrary;
  updates: UpdateChecker;
  updateInstaller: UpdateInstaller | null;
  sendPrep: SendPreparer;
  uploads: UploadStore;
  sandboxHealth: SandboxHealth;
  openPlace: PlaceFilesFactory;
  ownerFiles: OwnerFiles;
  catalog: ProviderCatalog;
  keyPool: KeyPool;
  logger: Logger;
  onStartAccount: (accountId: string) => Promise<void>;
  onStopAccount: (accountId: string) => Promise<void>;
  getRemoteAddress?: (c: Context) => string | undefined;
  clock?: Clock;
  env?: NodeJS.ProcessEnv;
}

/** Room for a password or a logout; these bodies are read before any login check. */
const AUTH_BODY_MAX_BYTES = 16 * 1024;

export function createServerApp(options: ServerAppDeps): Hono {
  const app = new Hono();
  const deps = {
    ...options,
    clock: options.clock ?? new RealClock(),
    env: options.env ?? process.env,
  };
  const { clock } = deps;
  const entityRepo = new EntityRepository(deps.handle);
  const mediaLibrary = new MediaLibrary({
    handle: deps.handle,
    cache: deps.mediaCache,
    describer: deps.describer,
    files: deps.mediaFiles,
    video: deps.videoTool,
    settings: deps.settings,
    clock,
  });

  app.onError((err, c) => {
    if (err instanceof z.ZodError) {
      return c.json({ error: '参数校验失败', issues: err.issues }, 400);
    }
    if (err instanceof HttpError) {
      return c.json({ error: err.message }, err.status);
    }
    if (err instanceof AccountCredentialsError) {
      return c.json({ error: err.message }, 409);
    }
    if (err instanceof ModelSyncError) {
      return c.json({ error: err.message }, 400);
    }
    const code =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code)
        : '';
    const msg = err instanceof Error ? err.message : '服务器内部错误';
    if (code === 'SQLITE_CONSTRAINT_FOREIGNKEY' || /FOREIGN KEY constraint failed/i.test(msg)) {
      return c.json({ error: '该配置正被其他对话接入或模型组合引用，请先解除绑定后再删除' }, 409);
    }
    if (code === 'SQLITE_CONSTRAINT_UNIQUE' || /UNIQUE constraint failed/i.test(msg)) {
      return c.json({ error: '相同记录已存在，请勿重复创建' }, 409);
    }
    deps.logger.error({ err, path: c.req.path }, 'API error');
    // These routes answer strangers, and the message can hold the login provider's own reply.
    if (c.req.path.startsWith('/api/auth/')) {
      return c.json({ error: '登录失败，请稍后重试。具体原因写在服务器日志里' }, 500);
    }
    return c.json({ error: msg }, 500);
  });

  app.use('/api/*', noStoreJson, sameOriginOnly(deps.config.publicOrigin));
  // Any other route checks the login before it reads a body.
  app.use(
    '/api/auth/*',
    bodyLimit({
      maxSize: AUTH_BODY_MAX_BYTES,
      onError: (c) => c.json({ error: '请求内容过大' }, 413),
    }),
  );

  app.get('/api/health', (c) =>
    c.json({
      ok: true,
      service: 'eku-pi-server',
      authMode: deps.auth.getAuthMode(),
      now: clock.now(),
    }),
  );

  registerAuthRoutes(app, deps);

  // Everything registered from here on needs a login.
  app.use('/api/*', async (c, next) => {
    if (
      c.req.path === '/api/health' ||
      c.req.path.startsWith('/api/auth/') ||
      cameThroughSocket(c)
    ) {
      return next();
    }
    return deps.auth.requireAuthMiddleware(deps.getRemoteAddress)(c, next);
  });

  registerOverviewRoutes(app, deps);
  registerAlertRoutes(app, deps);
  registerSettingsRoutes(app, deps);
  registerUpdateRoutes(app, deps);
  registerProviderRoutes(app, deps);
  registerModelGroupRoutes(app, deps);
  registerPersonaRoutes(app, deps);
  registerStickerRoutes(app, { ...deps, mediaLibrary });
  registerMediaRoutes(app, {
    files: deps.mediaFiles,
    library: mediaLibrary,
    settings: deps.settings,
  });
  registerAvatarRoutes(app, deps);
  registerUploadRoutes(app, deps);
  registerTransferRoutes(app, deps);
  registerSkillRoutes(app, deps);
  registerAccountRoutes(app, deps);
  registerEntityRoutes(app, deps);
  registerPeopleRoutes(app, deps);

  const chatNow = {
    handle: deps.handle,
    isRunning: (entityId: string) => deps.sessionManager.isRunning(entityId),
    live: (entityId: string) => deps.sessionManager.live(entityId),
    pendingSend: (entityId: string) => deps.gateway.pendingSend(entityId),
  };
  const transcript = new TranscriptReader({
    ...chatNow,
    sessionsDir: deps.config.sessionsDir,
    ownerMessages: (entityId) => deps.gateway.ownerMessages(entityId),
    viewBuilder: deps.messageViews,
    timeZone: () => deps.settings.get().timeZone,
    showReasons: () => deps.settings.get().transcript.showReasons,
  });
  registerOpsRoutes(app, { ...deps, entities: entityRepo, transcript });
  registerTranscriptRoutes(app, {
    transcript,
    messageSearch: new MessageSearch({
      handle: deps.handle,
      viewBuilder: deps.messageViews,
      timeZone: () => deps.settings.get().timeZone,
    }),
    watch: (entityId) => {
      const live = new LiveTranscript(
        {
          ...chatNow,
          gateway: (id) => deps.gateway.getState(id),
          reader: transcript,
          viewBuilder: deps.messageViews,
          settings: deps.settings,
          clock,
        },
        entityId,
      );
      return () => live.next();
    },
    logger: deps.logger,
    gateway: deps.gateway,
    workspaceAccess: (entity) => workspaceAccess(deps.handle, entity),
    ownerFiles: deps.ownerFiles,
    entities: entityRepo,
    snapshots: new TurnSnapshotRepository(deps.handle),
  });
  registerJudgmentRoutes(app, deps);
  registerMemoryRoutes(app, deps);
  registerBilibiliRoutes(app, deps);
  registerWakeupRoutes(app, { wakeups: deps.wakeups, entities: entityRepo });
  registerFileRoutes(app, { ...deps, entities: entityRepo });
  registerStaticApp(app, deps);

  return app;
}
