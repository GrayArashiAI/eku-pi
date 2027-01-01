import type { Server } from 'node:net';
import { serve } from '@hono/node-server';
import { createServerApp } from './api/app.js';
import { AuthService } from './auth/service.js';
import { SecretCipher } from './config/crypto.js';
import { configWarnings, loadConfig, prepareDataDirs, StartupError } from './config/env.js';
import { createLogger } from './config/logger.js';
import { listenOnLocalSocket, localSocketPath } from './control/local-socket.js';
import { openDatabase } from './db/database.js';
import { createCoreServices } from './services.js';
import { VERSION } from './version.js';

async function main() {
  // The database, sessions and media hold whole chats in plain text, so every file this process
  // and its child processes create is for its own user only. Existing files keep their mode.
  process.umask(0o077);
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  for (const warning of configWarnings(config)) logger.warn(warning);

  prepareDataDirs(config);
  const handle = openDatabase(config.dbPath);
  if (handle.backup)
    logger.info({ backup: handle.backup }, 'Backed up the database and upgraded it');
  const cipher = new SecretCipher(config.masterKey);
  const auth = new AuthService(config, handle);

  const services = await createCoreServices({ config, logger, handle, cipher });
  // Registration and trigger recovery finish inside the call. The QQ connections are not
  // awaited: an endpoint that never answers must not keep the WebUI, the health check and the
  // shutdown handlers from starting. The promise never rejects; failures are logged per account.
  void services.startAutoAccounts();
  // Not awaited for the same reason: it asks each service for its models and prices.
  void services.catalog.start();
  services.updates.start();
  services.sandboxMemory.start();
  services.sandboxVersion.start();

  const app = createServerApp({
    config,
    handle,
    cipher,
    auth,
    startedAt: services.startedAt,
    gateway: services.gateway,
    sessionManager: services.sessionManager,
    settings: services.settings,
    messageViews: services.messageViews,
    mediaStore: services.mediaStore,
    mediaFiles: services.mediaFiles,
    mediaAnalyzer: services.mediaAnalyzer,
    mediaCache: services.mediaCache,
    describer: services.describer,
    memory: services.memory,
    videoTool: services.videoTool,
    ytDlp: services.ytDlp,
    fetcher: services.fetcher,
    sessdata: services.sessdata,
    wakeups: services.wakeups,
    skills: services.skills,
    updates: services.updates,
    updateInstaller: services.updateInstaller,
    sendPrep: services.sendPrep,
    uploads: services.uploads,
    sandboxHealth: services.sandboxHealth,
    openPlace: services.openPlace,
    ownerFiles: services.ownerFiles,
    catalog: services.catalog,
    keyPool: services.keyPool,
    logger,
    onStartAccount: services.startAccount,
    onStopAccount: services.stopAccount,
    getRemoteAddress: (c) => {
      const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
      return env?.incoming?.socket?.remoteAddress;
    },
  });

  let localServer: Server | undefined;
  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
    logger.info(
      {
        version: VERSION,
        port: info.port,
        host: info.address,
        authMode: config.authMode,
        dataDir: config.dataDir,
      },
      'Eku π server started',
    );
    // Only now: a second server on the same data ends at the port that is taken, before it takes
    // the socket of the first.
    localServer = listenOnLocalSocket(app, localSocketPath(config.dataDir), logger);
  });

  server.on('error', (err: NodeJS.ErrnoException) => {
    console.error(`Cannot listen on HOST ${config.host}, PORT ${config.port}: ${err.message}`);
    process.exit(1);
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down Eku π server...');
    server.close();
    localServer?.close();
    try {
      await services.stop();
    } catch (err) {
      logger.error({ err }, 'Shutdown did not complete cleanly');
    }
    handle.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error(err instanceof StartupError ? err.message : err);
  process.exit(1);
});
