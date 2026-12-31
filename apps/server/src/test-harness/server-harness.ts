import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import type WebSocket from 'ws';
import { createServerApp, type ServerAppDeps } from '../api/app.js';
import { AuthService } from '../auth/service.js';
import { SecretCipher } from '../config/crypto.js';
import { type AppConfig, loadConfig } from '../config/env.js';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import type { DescribeTransport } from '../media/describe/types.js';
import type { VideoTool } from '../media/video-tool.js';
import type { HopClient, HostResolver } from '../net/safe-fetch.js';
import type { DecisionClient } from '../providers/decision/types.js';
import { type CoreServices, type CoreServicesOptions, createCoreServices } from '../services.js';
import type { UploadPurpose } from '../uploads/upload-store.js';
import type { ProcessRunner } from '../util/child-process.js';
import type { FetchLike } from '../util/fetch.js';
import { VirtualClock } from '../util/virtual-clock.js';
import type { FakeProviderRegistration } from './fake-llm.js';
import { FakeHopClient, FakeResolver, strayFetch } from './fake-net.js';
import { FakeProcessRunner } from './fake-process.js';
import { FakeVideoTool } from './fake-video-tool.js';

export const TEST_SANDBOX_TOKEN = 'harness-sandbox-token-0123456789';
export const TEST_ADMIN_PASSWORD = 'test-admin-password';
/** What the default process runner answers to `yt-dlp --version`. */
export const TEST_YTDLP_VERSION = '2026.12.01';

export interface ServerHarnessOptions {
  /** Empty directory for the token file, sessions and media. */
  dataDir: string;
  /** Sandbox daemon stand-in, e.g. createSandboxApp(...).request. */
  sandboxFetch: FetchLike;
  /** Extra environment for loadConfig; AUTH_MODE defaults to local. */
  configEnv?: Record<string, string>;
  /** An existing database, e.g. one seeded before the services start. */
  handle?: DatabaseHandle;
  clock?: VirtualClock;
  fakes?: FakeProviderRegistration[];
  /** Environment provider rows with secretSource 'env' read from. */
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  webSocketFactory?: (url: string) => WebSocket;
  /** Replaces the production decision client, e.g. createFakeDecisionClient().client. */
  decisionClient?: DecisionClient;
  /** The Gemini Decisions transport's fetch, for tests of the production client. */
  decisionFetch?: FetchLike;
  /** Replaces ffmpeg and ffprobe; a FakeVideoTool by default. */
  videoTool?: VideoTool;
  /** Replace the media describer's transports, e.g. [new FakeDescribeTransport()]. */
  describeTransports?: readonly DescribeTransport[];
  /** The Gemini describe transport's fetch, for tests of the production transport. */
  describeFetch?: typeof fetch;
  /** fetch_url's name lookups; a FakeResolver with no names by default. */
  hostResolver?: HostResolver;
  /** fetch_url's HTTP hops; a FakeHopClient with no routes by default. */
  hopClient?: HopClient;
  /** The web_search transports' fetch; by default every call fails the test. */
  searchFetch?: FetchLike;
  /** GitHub, for skills and new releases; by default every call fails the test. */
  githubFetch?: FetchLike;
  /** The updater container, which UPDATER_TOKEN in `configEnv` turns on; by default every call fails the test. */
  updaterFetch?: FetchLike;
  /** The transcribe transports' fetch; by default every call fails the test. */
  transcribeFetch?: FetchLike;
  /**
   * Starts yt-dlp: by default a FakeProcessRunner that answers `--version` with
   * TEST_YTDLP_VERSION and fails the test on any other run.
   */
  processRunner?: ProcessRunner;
  auth?: (config: AppConfig, handle: DatabaseHandle, clock: VirtualClock) => AuthService;
  getRemoteAddress?: ServerAppDeps['getRemoteAddress'];
  /** Lists a service's models; by default the production listing. */
  discoverModels?: CoreServicesOptions['discoverModels'];
  /** The public price list's fetch; by default an empty list. */
  priceFetch?: FetchLike;
}

export interface ServerHarness {
  config: AppConfig;
  handle: DatabaseHandle;
  clock: VirtualClock;
  cipher: SecretCipher;
  services: CoreServices;
  app: ReturnType<typeof createServerApp>;
  /** Logs in with the local admin password; later requests carry the session cookie. */
  login(): Promise<void>;
  /** `headers` are sent besides the session cookie and the JSON content type. */
  request(
    url: string,
    method?: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<Response>;
  json<T = Record<string, unknown>>(
    url: string,
    method?: string,
    body?: unknown,
  ): Promise<{ status: number; body: T }>;
  /** Sends a file in pieces, as the pages do, and gives the upload's id. */
  uploadFile(purpose: UploadPurpose, bytes: Buffer): Promise<string>;
  /** Stops the services in shutdown order and closes the database. */
  close(): Promise<void>;
}

/** The server as index.ts wires it, over an in-memory database and a virtual clock. */
export async function createServerHarness(opts: ServerHarnessOptions): Promise<ServerHarness> {
  const tokenFile = path.join(opts.dataDir, 'sandbox_token');
  fs.writeFileSync(tokenFile, TEST_SANDBOX_TOKEN);
  const config = loadConfig({
    NODE_ENV: 'test',
    DATA_DIR: opts.dataDir,
    SANDBOX_TOKEN_FILE: tokenFile,
    AUTH_MODE: 'local',
    LOCAL_ADMIN_PASSWORD: TEST_ADMIN_PASSWORD,
    ...opts.configEnv,
  });
  fs.mkdirSync(config.sessionsDir, { recursive: true });
  fs.mkdirSync(config.mediaDir, { recursive: true });
  // yt-dlp's run directories stay inside the test's own directory.
  const tmpRoot = path.join(opts.dataDir, 'tmp');
  fs.mkdirSync(tmpRoot, { recursive: true });

  const logger = pino({ level: 'silent' });
  const handle = opts.handle ?? openDatabase(':memory:');
  const clock = opts.clock ?? new VirtualClock(undefined, { autoAdvanceSleep: true });
  const cipher = new SecretCipher(config.masterKey);
  const env = opts.env ?? {};
  const services = await createCoreServices({
    config,
    logger,
    handle,
    cipher,
    clock,
    sandboxFetch: opts.sandboxFetch,
    env,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.webSocketFactory ? { webSocketFactory: opts.webSocketFactory } : {}),
    ...(opts.fakes ? { extraProviderRegistrations: opts.fakes } : {}),
    ...(opts.decisionClient ? { decisionClient: opts.decisionClient } : {}),
    ...(opts.decisionFetch ? { decisionFetch: opts.decisionFetch } : {}),
    videoTool: opts.videoTool ?? new FakeVideoTool(),
    ...(opts.describeTransports ? { describeTransports: opts.describeTransports } : {}),
    ...(opts.describeFetch ? { describeFetch: opts.describeFetch } : {}),
    hostResolver: opts.hostResolver ?? new FakeResolver(),
    hopClient: opts.hopClient ?? new FakeHopClient(),
    searchFetch: opts.searchFetch ?? strayFetch,
    githubFetch: opts.githubFetch ?? strayFetch,
    updaterFetch: opts.updaterFetch ?? strayFetch,
    transcribeFetch: opts.transcribeFetch ?? strayFetch,
    ...(opts.discoverModels ? { discoverModels: opts.discoverModels } : {}),
    priceFetch: opts.priceFetch ?? (async () => Response.json({})),
    processRunner:
      opts.processRunner ??
      new FakeProcessRunner(clock, [
        { args: ['--version'], stdout: `${TEST_YTDLP_VERSION}\n`, repeat: true },
      ]).run,
    tmpRoot,
  });
  const auth = opts.auth?.(config, handle, clock) ?? new AuthService(config, handle, clock);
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
    clock,
    env,
    ...(opts.getRemoteAddress ? { getRemoteAddress: opts.getRemoteAddress } : {}),
  });

  let cookie = '';
  const request = async (
    url: string,
    method = 'GET',
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Response> =>
    app.request(url, {
      method,
      headers: { cookie, 'content-type': 'application/json', ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  let files = 0;
  const uploadFile = async (purpose: UploadPurpose, bytes: Buffer): Promise<string> => {
    files += 1;
    const opened = await request('/api/uploads', 'POST', {
      purpose,
      name: `file-${files}`,
      size: bytes.length,
      lastModified: 0,
    });
    if (opened.status !== 200) throw new Error(`upload refused: ${await opened.text()}`);
    const { id, chunkBytes } = (await opened.json()) as { id: string; chunkBytes: number };
    for (let index = 0; index * chunkBytes < bytes.length; index += 1) {
      const chunk = bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes);
      const res = await app.request(`/api/uploads/${id}/chunks/${index}`, {
        method: 'PUT',
        headers: { cookie, 'content-length': String(chunk.length) },
        body: new Uint8Array(chunk),
      });
      if (res.status !== 204) throw new Error(`chunk refused: ${await res.text()}`);
    }
    return id;
  };

  let closed = false;
  return {
    config,
    handle,
    clock,
    cipher,
    services,
    app,
    async login() {
      const res = await request('/api/auth/login', 'POST', { password: TEST_ADMIN_PASSWORD });
      if (res.status !== 200) throw new Error(`login failed with ${res.status}`);
      cookie = res.headers.get('set-cookie')?.split(';')[0] ?? '';
    },
    request,
    uploadFile,
    async json<T>(url: string, method = 'GET', body?: unknown) {
      const res = await request(url, method, body);
      return { status: res.status, body: (await res.json()) as T };
    },
    async close() {
      if (closed) return;
      closed = true;
      await services.stop();
      handle.close();
    },
  };
}
