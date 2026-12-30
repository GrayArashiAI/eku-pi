import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSandboxApp, createUnavailableRunner } from '@eku-pi/sandbox';
import { DEFAULT_PERSONA_JUDGMENT_CONFIG } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DatabaseHandle, openDatabase } from './db/database.js';
import {
  accounts,
  alerts,
  mediaDescribeLogs,
  mediaPendingUpdates,
  modelGroups,
  providerModels,
  providers,
  urlCache,
} from './db/schema.js';
import { UrlCacheRepository } from './db/url-cache.js';
import { JudgmentEngine } from './judgment/engine.js';
import { JudgmentLogRepository } from './judgment/log-repository.js';
import { buildQuestion } from './judgment/questions.js';
import { MediaItemRepository } from './media/repository.js';
import { FileMediaStore } from './media/store.js';
import { createDescribeFixture, describeStep } from './test-harness/describe-fixture.js';
import { createFakeDecisionClient } from './test-harness/fake-decision.js';
import { FakeDescribeTransport } from './test-harness/fake-describe.js';
import { FakeVideoTool, fakeVideoBytes } from './test-harness/fake-video-tool.js';
import { noiseImage } from './test-harness/media-fixtures.js';
import {
  createServerHarness,
  type ServerHarness,
  type ServerHarnessOptions,
  TEST_SANDBOX_TOKEN,
} from './test-harness/server-harness.js';
import { VirtualClock } from './util/virtual-clock.js';

let tmpDir: string;
const harnesses: ServerHarness[] = [];

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-services-'));
});

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function harness(
  opts: Omit<ServerHarnessOptions, 'dataDir' | 'sandboxFetch'> = {},
): Promise<ServerHarness> {
  const workspacesRoot = path.join(tmpDir, 'workspaces');
  fs.mkdirSync(workspacesRoot, { recursive: true });
  const sandbox = createSandboxApp({
    workspacesRoot,
    authToken: TEST_SANDBOX_TOKEN,
    runner: createUnavailableRunner('no isolation in tests'),
    maxReadBytes: 1_000_000,
  });
  const h = await createServerHarness({
    dataDir: tmpDir,
    sandboxFetch: async (url, init) => sandbox.request(url, init),
    ...opts,
  });
  harnesses.push(h);
  return h;
}

/** A QQ account stored as connected, so startAutoAccounts picks it up. */
async function connectedAccount(h: ServerHarness): Promise<string> {
  await h.login();
  const created = await h.json<{ id: string }>('/api/accounts', 'POST', {
    name: '测试号',
    appId: '100',
    appSecret: 'sec',
  });
  expect(created.status).toBe(201);
  h.handle.db
    .update(accounts)
    .set({ status: 'connected' })
    .where(eq(accounts.id, created.body.id))
    .run();
  return created.body.id;
}

describe('startAutoAccounts', () => {
  it('registers the adapters before returning and leaves the network part to the promise', async () => {
    // A QQ endpoint that accepts the request and never answers.
    const h = await harness({ fetchImpl: () => new Promise<Response>(() => {}) });
    const accountId = await connectedAccount(h);

    let settled = false;
    const started = h.services.startAutoAccounts();
    void started.then(() => {
      settled = true;
    });
    expect(h.services.gateway.getAdapter(accountId)).toBeDefined();

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).toBe(false);
    // The API answers while the connection is still pending.
    expect((await h.json('/api/health')).status).toBe(200);
    const listed = await h.json<{ accounts: Array<{ id: string; status: string }> }>(
      '/api/accounts',
    );
    expect(listed.body.accounts.find((a) => a.id === accountId)?.status).toBe('connecting');
  });

  it.each([
    // What a lost connection leaves, and a restart while it is lost.
    ['error', true],
    ['stopped', false],
  ])('for an account in status %s, starts it: %s', async (status, starts) => {
    const h = await harness({ fetchImpl: () => new Promise<Response>(() => {}) });
    const accountId = await connectedAccount(h);
    h.handle.db.update(accounts).set({ status }).where(eq(accounts.id, accountId)).run();

    void h.services.startAutoAccounts();
    expect(h.services.gateway.getAdapter(accountId) !== undefined).toBe(starts);
  });

  it('marks an account whose credentials cannot be read instead of leaving it connected', async () => {
    const h = await harness({ fetchImpl: () => new Promise<Response>(() => {}) });
    const accountId = await connectedAccount(h);
    h.handle.db
      .update(accounts)
      .set({ credentialsEnc: 'garbage' })
      .where(eq(accounts.id, accountId))
      .run();

    await h.services.startAutoAccounts();
    expect(h.services.gateway.getAdapter(accountId)).toBeUndefined();
    const row = h.handle.db.select().from(accounts).where(eq(accounts.id, accountId)).get();
    expect(row?.status).toBe('error');
    expect(row?.lastError).toContain('无法解密');
  });
});

describe('decision client', () => {
  it('answers through the Gemini transport with the injected fetch', async () => {
    const urls: string[] = [];
    const h = await harness({
      env: { GEMINI_KEY: 'sk-test' },
      decisionFetch: async (url) => {
        urls.push(url);
        return Response.json({
          answers: { q0: { type: 'noul', noul: 0.6 } },
          usage: { total_input_tokens: 9 },
        });
      },
    });
    const now = h.clock.now();
    h.handle.db
      .insert(providers)
      .values({
        id: 'prvG',
        name: 'Gemini',
        kind: 'google',
        secretSource: 'env',
        envVarName: 'GEMINI_KEY',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    h.handle.db
      .insert(providerModels)
      .values({
        id: 'pm_g',
        providerId: 'prvG',
        modelId: 'gemini-decision-2',
        displayName: 'Gemini Decision 2',
        category: 'decision',
      })
      .run();
    h.handle.db
      .insert(modelGroups)
      .values({
        id: 'mg1',
        name: 'g',
        rolesJson: JSON.stringify({
          decision: [{ providerId: 'prvG', modelId: 'gemini-decision-2' }],
        }),
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const scope = { entityId: null, groupId: null, modelGroupId: 'mg1' };
    expect(h.services.decisionClient.isConfigured(scope)).toBe(true);
    const result = await h.services.decisionClient.decide(
      {
        input: [{ type: 'text', text: '<chat></chat>' }],
        questions: [
          {
            id: 'to.self.m1',
            question: {
              type: 'noul',
              instructions: '?',
              trueDescription: '是',
              falseDescription: '否',
            },
          },
        ],
      },
      scope,
      new AbortController().signal,
    );
    expect(result.answers.get('to.self.m1')).toEqual({ type: 'noul', probability: 0.6 });
    expect(urls).toEqual(['https://generativelanguage.googleapis.com/v1beta/decisions']);
  });

  it('takes a replacement client', async () => {
    const fake = createFakeDecisionClient();
    const h = await harness({ decisionClient: fake.client });
    expect(h.services.decisionClient).toBe(fake.client);
  });
});

describe('judgment', () => {
  const T = Date.parse('2026-12-19T12:00:00Z');
  const DAY = 86_400_000;

  /** A pre_reply log without entity or messages, created `daysAgo` days before T. */
  function seedLog(handle: DatabaseHandle, id: string, daysAgo: number): void {
    const q = buildQuestion({ family: 'lookup', targets: ['m1'] }, '艾可');
    new JudgmentLogRepository(handle).insertLog({
      id,
      entityId: null,
      messageId: null,
      stage: 'pre_reply',
      turnId: 'trn_1',
      providerId: null,
      modelId: null,
      serializedInput: '<chat></chat>',
      inputMedia: [],
      questions: [{ id: q.id, key: 'q0', params: q.params, template: q.template }],
      answers: {},
      thresholds: {},
      pace: null,
      attempts: [],
      config: {
        personaName: '艾可',
        aliases: [],
        judgmentRules: '',
        config: DEFAULT_PERSONA_JUDGMENT_CONFIG,
        imageMode: 'text_description',
        mergeWindowMs: 2000,
        mediaWaitMs: 10_000,
      },
      decision: { lookupHint: false, thinkingLevel: null, recallIds: [], coveredIds: [] },
      status: 'ok',
      durationMs: 0,
      inputTokens: 0,
      error: null,
      createdAt: T - daysAgo * DAY,
    });
  }

  function prunedAt(handle: DatabaseHandle, id: string): number | null | undefined {
    return new JudgmentLogRepository(handle).getLogDetail(id)?.inputPrunedAt;
  }

  it('constructs the engine over the decision client', async () => {
    const fake = createFakeDecisionClient({ configured: false });
    const h = await harness({ decisionClient: fake.client });
    expect(h.services.judgment).toBeInstanceOf(JudgmentEngine);
  });

  it('blanks logged inputs past retention at startup and then every day', async () => {
    const handle = openDatabase(':memory:');
    seedLog(handle, 'jlog_old', 91);
    seedLog(handle, 'jlog_new', 89);
    const clock = new VirtualClock(T);
    const h = await harness({ handle, clock });
    expect(prunedAt(handle, 'jlog_old')).toBe(T);
    expect(prunedAt(handle, 'jlog_new')).toBeNull();

    await clock.advanceBy(DAY);
    expect(prunedAt(handle, 'jlog_new')).toBeNull();
    await clock.advanceBy(DAY);
    expect(prunedAt(handle, 'jlog_new')).toBe(T + 2 * DAY);

    // Stopping cancels the sweep.
    await h.services.stop();
    seedLog(handle, 'jlog_late', 200);
    await clock.advanceBy(3 * DAY);
    expect(prunedAt(handle, 'jlog_late')).toBeNull();
    harnesses.splice(harnesses.indexOf(h), 1);
    handle.close();
  });
});

describe('url cache', () => {
  const T = Date.parse('2026-12-19T12:00:00Z');
  const DAY = 86_400_000;

  it('deletes expired rows at startup and then every day, until stopped', async () => {
    const handle = openDatabase(':memory:');
    const cache = new UrlCacheRepository(handle);
    const keys = () =>
      handle.db
        .select({ key: urlCache.cacheKey })
        .from(urlCache)
        .all()
        .map((r) => r.key)
        .sort();
    cache.put('bili_meta', 'expired', { n: 1 }, T, T - DAY);
    cache.put('bili_meta', 'tomorrow', { n: 2 }, T + DAY / 2, T);
    const clock = new VirtualClock(T);
    const h = await harness({ handle, clock });
    expect(keys()).toEqual(['bili_meta:v1:tomorrow']);

    await clock.advanceBy(DAY);
    expect(keys()).toEqual([]);

    await h.services.stop();
    cache.put('bili_meta', 'late', { n: 3 }, T + 2 * DAY, T + DAY);
    await clock.advanceBy(3 * DAY);
    expect(keys()).toEqual(['bili_meta:v1:late']);
    harnesses.splice(harnesses.indexOf(h), 1);
    handle.close();
  });
});

describe('media at startup', () => {
  const ffmpegAlerts = (h: ServerHarness) =>
    h.handle.db.select().from(alerts).where(eq(alerts.code, 'MEDIA_FFMPEG_UNAVAILABLE')).all();

  it('raises MEDIA_FFMPEG_UNAVAILABLE when ffmpeg cannot be found, and not otherwise', async () => {
    const missing = new FakeVideoTool();
    missing.isAvailable = false;
    const without = await harness({ videoTool: missing });
    expect(ffmpegAlerts(without)).toMatchObject([
      {
        severity: 'error',
        source: 'media:video',
        title: '找不到 ffmpeg 或 ffprobe，收到的视频要等装好后重启才会处理',
      },
    ]);
    expect(JSON.parse(ffmpegAlerts(without)[0]?.detailJson ?? '')).toEqual({
      ffmpegPath: 'ffmpeg',
      ffprobePath: 'ffprobe',
    });

    const withTool = await harness({ handle: openDatabase(':memory:') });
    expect(ffmpegAlerts(withTool)).toHaveLength(0);
    withTool.handle.close();
    harnesses.splice(harnesses.indexOf(withTool), 1);
  });

  it('deletes evicted objects, then analyses and transcodes a video that waited for ffmpeg', async () => {
    const handle = openDatabase(':memory:');
    const store = new FileMediaStore(path.join(tmpDir, 'media'));
    const evicted = await store.putBuffer(Buffer.from('GIF89a loose bytes'), { kindHint: 'gif' });
    evicted.release();
    // Cleared by the cache before a crash let it delete the file.
    new MediaItemRepository(handle).upsertMediaItem({
      ...evicted.stored,
      now: Date.parse('2026-12-18T00:00:00Z'),
    });
    new MediaItemRepository(handle).markEvicted(
      evicted.stored.contentId,
      Date.parse('2026-12-18T00:00:00Z'),
    );
    const video = await store.putBuffer(
      fakeVideoBytes({ durationMs: 8000, width: 1280, height: 720, codec: 'vp9' }),
      { kindHint: 'video' },
    );
    video.release();
    const media = new MediaItemRepository(handle);
    media.upsertMediaItem({ ...video.stored, now: Date.parse('2026-12-18T00:00:00Z') });
    media.recordAnalysis(
      video.stored.contentId,
      {
        width: null,
        height: null,
        frameCount: null,
        durationMs: null,
        dhashHex: null,
        avgRgb: null,
        greyStdev: null,
        videoCodec: null,
        error: 'ffmpeg_missing',
        unsupported: false,
        retryAtStartup: true,
      },
      Date.parse('2026-12-18T00:00:00Z'),
    );

    const tool = new FakeVideoTool();
    const h = await harness({ handle, videoTool: tool });
    const onDisk = (relativePath: string) =>
      fs.existsSync(path.join(h.config.mediaDir, relativePath));
    expect(onDisk(evicted.stored.relativePath)).toBe(false);
    expect(onDisk(video.stored.relativePath)).toBe(true);

    await h.services.mediaAnalyzer.recoverVideos();
    await h.services.transcoder.idle();
    await h.services.mediaFiles.idle();
    expect(h.services.mediaFiles.item(video.stored.contentId)).toMatchObject({
      analysisError: null,
      videoCodec: 'vp9',
      durationMs: 8000,
      filePath: null,
    });
    expect(tool.transcodes).toHaveLength(1);
    expect(h.services.mediaFiles.locate(video.stored.contentId, 'original')?.mimeType).toBe(
      'video/mp4',
    );
    expect(onDisk(video.stored.relativePath)).toBe(false);
  });

  it('kills a running transcode when it stops', async () => {
    const tool = new FakeVideoTool();
    tool.hold();
    const handle = openDatabase(':memory:');
    const store = new FileMediaStore(path.join(tmpDir, 'media'));
    const video = await store.putBuffer(
      fakeVideoBytes({ durationMs: 8000, width: 1280, height: 720, codec: 'vp9' }),
      { kindHint: 'video' },
    );
    video.release();
    const media = new MediaItemRepository(handle);
    media.upsertMediaItem({ ...video.stored, now: Date.parse('2026-12-18T00:00:00Z') });
    const h = await harness({ handle, videoTool: tool });
    await h.services.mediaAnalyzer.recoverVideos();
    await vi.waitFor(() => expect(tool.transcodes).toHaveLength(1));
    const pending = h.services.transcoder.ensure(video.stored.contentId);
    await h.services.stop();
    expect(await pending).toBeNull();
    expect(h.services.mediaFiles.item(video.stored.contentId)).toMatchObject({
      describeStatus: 'none',
      filePath: video.stored.relativePath,
    });
    harnesses.splice(harnesses.indexOf(h), 1);
    handle.close();
  });
});

describe('media describer at startup', () => {
  it('ends crashed calls as interrupted and describes recent pictures through the injected fetch', async () => {
    const now = Date.parse('2026-12-19T00:00:00Z');
    const d = createDescribeFixture({ mediaDir: path.join(tmpDir, 'media'), now });
    d.useSteps([describeStep('ga')]);
    const picture = await d.storeMedia(await noiseImage(1), 'image');
    d.fx.say(d.member, { at: now, media: [{ kind: 'image', contentId: picture }] });
    const crashed = d.logs.start({
      contentId: picture,
      demand: 'background',
      mediaClass: 'picture',
      inputForm: 'image',
      question: null,
      createdAt: now - 1000,
    });
    await d.describer.stop();
    const okPicture = JSON.parse(
      fs.readFileSync(
        path.join(import.meta.dirname, 'media/describe/__fixtures__/gemini-ok-picture.json'),
        'utf8',
      ),
    ) as { status: number; body: unknown };
    const urls: string[] = [];
    const h = await harness({
      handle: d.handle,
      clock: new VirtualClock(now),
      env: { KEY_GA: 'key-ga' },
      describeFetch: async (input) => {
        urls.push(String(input));
        return Response.json(okPicture.body, { status: okPicture.status });
      },
    });

    await h.services.describer.idle();

    expect(urls).toEqual(['https://ga.example/v1beta/models/gemini-describe:generateContent']);
    expect(d.items.get(picture)).toMatchObject({
      describeStatus: 'ok',
      autoKind: 'screenshot',
      autoDescription: '聊天软件的截图，对话里有人在约周末出去玩',
      autoOcrText: '周六去爬山吗\n好啊几点',
    });
    expect(
      d.logs
        .listForContent(picture, 10)
        .map((l) => [l.id === crashed ? 'crashed' : 'recovered', l.outcome])
        .sort(),
    ).toEqual([
      ['crashed', 'interrupted'],
      ['recovered', 'ok'],
    ]);
    // The harness closes the shared database; the fixture's media services stop after it.
    await h.close();
    harnesses.splice(harnesses.indexOf(h), 1);
    await d.close();
  });

  it('drops claimed and stale pending updates before it describes what the others wait for', async () => {
    const now = Date.parse('2026-12-19T00:00:00Z');
    const hour = 3_600_000;
    // Stored two hours ago: too old for the describer's recovery of recent items.
    const d = createDescribeFixture({ mediaDir: path.join(tmpDir, 'media'), now: now - 2 * hour });
    d.useSteps([describeStep('ga')]);
    const rows: Array<{ contentId: string; turnId: string | null; createdAt: number }> = [];
    for (const [seed, turnId, createdAt] of [
      [1, 'trn_crashed', now - 60_000],
      [2, null, now - 2 * hour],
      [3, null, now - 60_000],
    ] as const) {
      const contentId = await d.storeMedia(await noiseImage(seed), 'image');
      const message = d.fx.say(d.member, {
        at: now - 2 * hour,
        media: [{ kind: 'image', contentId }],
      });
      d.handle.db
        .insert(mediaPendingUpdates)
        .values({
          entityId: d.fx.entityId,
          messageId: message.id,
          contentId,
          demand: 'reply',
          turnId,
          createdAt,
        })
        .run();
      rows.push({ contentId, turnId, createdAt });
    }
    await d.describer.stop();
    const clock = new VirtualClock(now);
    const transport = new FakeDescribeTransport(clock);
    const h = await harness({
      handle: d.handle,
      clock,
      env: { KEY_GA: 'key-ga' },
      describeTransports: [transport],
    });

    await h.services.describer.idle();

    const kept = rows[2]?.contentId;
    expect(d.handle.db.select().from(mediaPendingUpdates).all()).toMatchObject([
      { contentId: kept, turnId: null },
    ]);
    expect(
      d.handle.db
        .select()
        .from(mediaDescribeLogs)
        .all()
        .map((l) => [l.contentId, l.demand]),
    ).toEqual([[kept, 'reply']]);
    expect(transport.calls).toHaveLength(1);
    await h.close();
    harnesses.splice(harnesses.indexOf(h), 1);
    await d.close();
  });

  it('describes a recent video that waited for ffmpeg once its analysis has run', async () => {
    const now = Date.parse('2026-12-19T00:00:00Z');
    const d = createDescribeFixture({ mediaDir: path.join(tmpDir, 'media'), now });
    d.useSteps([describeStep('ga')]);
    d.video.isAvailable = false;
    const video = await d.storeMedia(
      fakeVideoBytes({ durationMs: 8000, width: 1280, height: 720, codec: 'vp9' }),
      'video',
    );
    d.fx.say(d.member, { at: now, media: [{ kind: 'video', contentId: video }] });
    expect(d.items.get(video)).toMatchObject({ analyzedAt: null, describeStatus: 'none' });
    await d.describer.stop();
    const clock = new VirtualClock(now + 20 * 60 * 1000);
    const transport = new FakeDescribeTransport(clock);
    const tool = new FakeVideoTool();
    const h = await harness({
      handle: d.handle,
      clock,
      env: { KEY_GA: 'key-ga' },
      videoTool: tool,
      describeTransports: [transport],
    });

    await h.services.mediaAnalyzer.recoverVideos();
    await h.services.describer.idle();
    await h.services.mediaFiles.idle();

    expect(tool.transcodes).toHaveLength(1);
    expect(transport.calls.map((c) => [c.step, c.request.form])).toEqual([
      ['ga/gemini-describe', 'video'],
    ]);
    expect(d.items.get(video)).toMatchObject({
      videoCodec: 'vp9',
      describeStatus: 'ok',
      autoDescription: '视频里有人在说话',
    });
    await h.close();
    harnesses.splice(harnesses.indexOf(h), 1);
    await d.close();
  });
});
