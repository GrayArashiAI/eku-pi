import fs from 'node:fs';
import { serve } from '@hono/node-server';
import pino from 'pino';
import { loadSandboxConfig, readMemoryLimit, type SandboxConfig } from './config.js';
import {
  type BashRunner,
  ChromeBrowser,
  clearRunTmpRoot,
  createSandboxApp,
  createUnavailableRunner,
  LandlockRunner,
  probeIsolation,
  WorkspaceUsage,
} from './server.js';

let config: SandboxConfig;
try {
  config = loadSandboxConfig(process.env);
} catch (err) {
  pino().fatal(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

const logger = pino({ level: config.logLevel });
const limits = { nproc: config.nproc, fsizeBytes: config.fsizeBytes };

const leftRunDirs = clearRunTmpRoot(config.runTmpRoot);
if (leftRunDirs.length > 0) {
  logger.warn(
    { runTmpRoot: config.runTmpRoot, left: leftRunDirs },
    'could not remove the TMPDIR of earlier runs',
  );
}

const isolation = await probeIsolation({
  helperPath: config.helperPath,
  minAbi: config.minLandlockAbi,
  workspacesRoot: config.workspacesRoot,
  daemonPort: config.port,
  egressTcpPorts: config.egressTcpPorts,
  limits,
});

const workspaceUsage = new WorkspaceUsage({
  quotaBytes: config.workspaceQuotaBytes,
  maxEntries: config.workspaceMaxEntries,
});
let runner: BashRunner;
if (isolation.available) {
  logger.info(
    {
      landlockAbi: isolation.landlockAbi,
      tcpPorts: isolation.tcpPorts,
      signalScope: isolation.signalScope,
    },
    'bash isolation available',
  );
  runner = new LandlockRunner({
    isolation,
    helperPath: config.helperPath,
    minAbi: config.minLandlockAbi,
    egressTcpPorts: config.egressTcpPorts,
    procAccess: config.procAccess,
    maxConcurrentRuns: config.maxConcurrentRuns,
    limits,
    workspaceUsage,
    runTmpRoot: config.runTmpRoot,
    quotaCheckIntervalMs: config.quotaCheckIntervalMs,
    onSupervisorKilled: (signal) => {
      logger.fatal({ signal }, 'a signal ended the supervisor of a command; restarting');
      process.exit(1);
    },
  });
} else {
  logger.warn(
    { reason: isolation.reason, landlockAbi: isolation.landlockAbi },
    'bash isolation unavailable; every /rpc/bash request is refused with 503',
  );
  runner = createUnavailableRunner(isolation.reason ?? 'the isolation probe failed');
}

// Every page worth opening is on this port.
const opensPages =
  isolation.available && config.egressTcpPorts.includes(443) && fs.existsSync(config.browserPath);
logger.info({ opensPages }, 'browser');

const app = createSandboxApp({
  workspacesRoot: config.workspacesRoot,
  authToken: config.authToken,
  runner,
  maxReadBytes: config.maxReadBytes,
  workspaceUsage,
  memoryLimitBytes: readMemoryLimit(),
  ...(opensPages && {
    browser: new ChromeBrowser({
      programPath: config.browserPath,
      helperPath: config.helperPath,
      minAbi: config.minLandlockAbi,
      egressTcpPorts: config.egressTcpPorts,
      limits,
    }),
  }),
});

serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  logger.info(
    { port: info.port, host: info.address, workspacesRoot: config.workspacesRoot },
    'Eku π sandbox runner ready',
  );
});
