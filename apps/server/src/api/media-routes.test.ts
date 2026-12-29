import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSandboxApp, createUnavailableRunner } from '@eku-pi/sandbox';
import type {
  MediaDetailDto,
  MediaKind,
  MediaListItemDto,
  MediaListResponse,
  SerializableAttachment,
  StickerUploadResponse,
} from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import { MessageRepository, type MessageRow } from '../db/messages.js';
import { mediaItems, modelGroups, providerModels, providers } from '../db/schema.js';
import { MediaDescribeLogRepository } from '../media/describe/log-repository.js';
import { MediaItemRepository } from '../media/repository.js';
import { MessageViewBuilder } from '../messages/message-view.js';
import { FakeDescribeTransport } from '../test-harness/fake-describe.js';
import { fakeVideoBytes } from '../test-harness/fake-video-tool.js';
import { JudgmentFixture } from '../test-harness/judgment-fixture.js';
import {
  animatedGif,
  nearCopy,
  noiseFrames,
  noiseImage,
  solidPng,
} from '../test-harness/media-fixtures.js';
import {
  createServerHarness,
  type ServerHarness,
  type ServerHarnessOptions,
  TEST_SANDBOX_TOKEN,
} from '../test-harness/server-harness.js';
import { DEFAULT_VIEW_OPTIONS } from '../test-harness/view-options.js';
import { VirtualClock } from '../util/virtual-clock.js';

let tmpDir: string;
const harnesses: ServerHarness[] = [];

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-media-api-'));
});

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** The server over the fixture's database, logged in; startup recovery finds nothing to do. */
async function serve(
  fx: JudgmentFixture,
  opts: Omit<ServerHarnessOptions, 'dataDir' | 'sandboxFetch' | 'handle' | 'clock'> = {},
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
    handle: fx.handle,
    clock: new VirtualClock(Date.parse('2026-12-25T00:00:00Z'), { autoAdvanceSleep: true }),
    ...opts,
  });
  harnesses.push(h);
  await h.login();
  return h;
}

/** Stores the bytes and commits the analysed item, as a download job does. */
async function store(h: ServerHarness, bytes: Buffer, kind: MediaKind): Promise<string> {
  const pinned = await h.services.mediaStore.putBuffer(bytes, { kindHint: kind });
  try {
    const prepared = await h.services.mediaAnalyzer.prepare(pinned.stored);
    try {
      const now = h.clock.now();
      const media = new MediaItemRepository(h.handle);
      h.handle.db.transaction(() => {
        media.upsertMediaItem({
          ...prepared.stored,
          mediaKind: prepared.mediaKind,
          width: prepared.analysis.width,
          height: prepared.analysis.height,
          now,
        });
        media.recordAnalysis(prepared.stored.contentId, prepared.analysis, now);
      });
      return prepared.stored.contentId;
    } finally {
      prepared.release();
    }
  } finally {
    pinned.release();
  }
}

function describedBy(
  h: ServerHarness,
  contentId: string,
  d: { kind: 'meme' | 'photo' | null; description: string; ocrText: string },
): void {
  new MediaItemRepository(h.handle).markDescribed(
    contentId,
    {
      ...d,
      describedStep: 'ga/gemini-describe@default',
      head: 'ga/gemini-describe@default',
    },
    h.clock.now(),
  );
}

function setLastSeen(h: ServerHarness, contentId: string, at: number): void {
  h.handle.db
    .update(mediaItems)
    .set({ lastSeenAt: at })
    .where(eq(mediaItems.contentId, contentId))
    .run();
}

function ids(items: readonly MediaListItemDto[]): string[] {
  return items.map((i) => i.contentId);
}

/**
 * Seven library items, most recently seen first: a picture with the owner's description and a
 * near copy of it, an auto-described GIF (with its renditions), an evicted picture whose
 * describing failed and a video seen at the same moment, a sticker and a near copy of it.
 */
async function seedLibrary(opts: Parameters<typeof serve>[1] = {}) {
  const fx = JudgmentFixture.create();
  const h = await serve(fx, opts);
  const items = new MediaItemRepository(h.handle);
  const now = h.clock.now();

  const picture = await noiseImage(11, { width: 200, height: 150 });
  const manual = await store(h, picture, 'image');
  items.setManualDescription(manual, '猫在睡觉');
  const manualCopy = await store(h, await nearCopy(picture), 'image');

  const gif = await store(
    h,
    await animatedGif({ ...noiseFrames(4, 20), width: 120, height: 80 }),
    'gif',
  );
  describedBy(h, gif, { kind: 'meme', description: '一只猫挥手', ocrText: '你好\n100%' });
  await h.services.mediaFiles.animationRenditions(gif, { create: true });

  const failed = await store(h, await noiseImage(12), 'image');
  items.markDescribeFailed(failed, 'describe failed: 503', now);
  await h.services.mediaFiles.dropFile(failed);

  const video = await store(
    h,
    fakeVideoBytes({ durationMs: 8000, width: 640, height: 360, codec: 'h264' }),
    'video',
  );

  const pack = await h.json<{ id: string }>('/api/sticker-packs', 'POST', {
    name: '常用',
    description: '测试用',
  });
  const stickerBytes = await noiseImage(13);
  const upload = await h.json<StickerUploadResponse>(
    `/api/sticker-packs/${pack.body.id}/stickers`,
    'POST',
    {
      shortCode: 'wave',
      description: '挥手打招呼',
      uploadId: await h.uploadFile('sticker', stickerBytes),
    },
  );
  expect(upload.status).toBe(201);
  const sticker = upload.body.contentId;
  const stickerCopy = await store(h, await nearCopy(stickerBytes), 'image');

  // Renditions are written last, so they are the most recently seen rows of all.
  const base = now - 60_000;
  const seen: Array<[string, number]> = [
    [manual, base],
    [manualCopy, base - 1000],
    [gif, base - 2000],
    [failed, base - 3000],
    [video, base - 3000],
    [sticker, base - 5000],
    [stickerCopy, base - 6000],
  ];
  for (const [id, at] of seen) setLastSeen(h, id, at);
  // The two seen at the same moment are ordered by content id, descending.
  const tie = [failed, video].sort().reverse();
  const order = [manual, manualCopy, gif, ...tie, sticker, stickerCopy];
  return { fx, h, manual, manualCopy, gif, failed, video, sticker, stickerCopy, order, tie };
}

describe('media library list', () => {
  it('lists source items newest first with the description each renders with', async () => {
    const s = await seedLibrary();
    const res = await s.h.json<MediaListResponse>('/api/media');
    expect(res.status).toBe(200);
    // The GIF's anim_video and frame_sheet are rows too, but never library items.
    expect(ids(res.body.items)).toEqual(s.order);
    expect(res.body.nextCursor).toBeNull();
    const byId = new Map(res.body.items.map((i) => [i.contentId, i]));
    expect(byId.get(s.manual)).toMatchObject({
      mediaKind: 'image',
      cached: true,
      description: { source: 'manual', text: '猫在睡觉', fromContentId: null },
      sticker: null,
    });
    expect(byId.get(s.manualCopy)?.description).toEqual({
      source: 'manual',
      text: '猫在睡觉',
      fromContentId: s.manual,
    });
    expect(byId.get(s.gif)).toMatchObject({
      mediaKind: 'gif',
      frameCount: 4,
      width: 120,
      height: 80,
      visualKind: 'meme',
      describeStatus: 'ok',
      describedBy: 'ga/gemini-describe',
      description: { source: 'auto', text: '一只猫挥手', fromContentId: null },
    });
    expect(byId.get(s.failed)).toMatchObject({
      cached: false,
      describeStatus: 'failed',
      description: null,
    });
    expect(byId.get(s.video)).toMatchObject({
      mediaKind: 'video',
      cached: true,
      durationMs: 8000,
      describeStatus: 'none',
      description: null,
      visualKind: null,
    });
    expect(byId.get(s.sticker)).toMatchObject({
      description: { source: 'sticker', text: '挥手打招呼', fromContentId: null },
      sticker: { packName: '常用', shortCode: 'wave', via: 'md5' },
    });
    expect(byId.get(s.stickerCopy)).toMatchObject({
      description: { source: 'sticker', text: '挥手打招呼', fromContentId: null },
      sticker: { packName: '常用', shortCode: 'wave', via: 'visual' },
    });
  });

  it('filters by kind, shown description, cache and text', async () => {
    const s = await seedLibrary();
    const page = async (query: string) => {
      const res = await s.h.json<MediaListResponse>(`/api/media?${query}`);
      expect(res.status).toBe(200);
      return res.body;
    };
    const list = async (query: string) => ids((await page(query)).items);
    expect(await list('kind=gif')).toEqual([s.gif]);
    expect(await list('kind=video')).toEqual([s.video]);
    expect(await list('kind=image')).toEqual(
      s.order.filter((id) => id !== s.gif && id !== s.video),
    );
    // States follow the description a row shows: the near copy shows the owner's text, and the
    // sticker and its copy show the sticker's, which is none of the four.
    expect(await list('state=manual')).toEqual([s.manual, s.manualCopy]);
    expect(await list('state=auto')).toEqual([s.gif]);
    expect(await list('state=failed')).toEqual([s.failed]);
    expect(await list('state=pending')).toEqual([s.video]);
    expect(await list('cached=no')).toEqual([s.failed]);
    expect(await list('cached=yes')).toEqual(s.order.filter((id) => id !== s.failed));
    expect(await list('state=manual&kind=image&cached=yes')).toEqual([s.manual, s.manualCopy]);
    expect(await list('state=pending&kind=image')).toEqual([]);
    // A repeated key is refused, not read as its first value.
    const repeated = await s.h.json<{ error: string }>('/api/media?kind=image&kind=video');
    expect(repeated).toMatchObject({ status: 400, body: { error: '查询参数 kind 重复' } });
    // A page fills past rows that do not show the state, and continues after its last row.
    const firstManual = await page('state=manual&limit=1');
    expect(ids(firstManual.items)).toEqual([s.manual]);
    const secondManual = await page(`state=manual&limit=1&cursor=${firstManual.nextCursor}`);
    expect(ids(secondManual.items)).toEqual([s.manualCopy]);
    expect(secondManual.nextCursor).toBeNull();
    const pending = await page('state=pending&limit=1');
    expect(ids(pending.items)).toEqual([s.video]);
    expect(pending.nextCursor).toBeNull();
    // Manual and auto descriptions and picture text; LIKE wildcards are matched literally.
    expect(await list(`q=${encodeURIComponent('猫')}`)).toEqual([s.manual, s.gif]);
    expect(await list(`q=${encodeURIComponent('你好')}`)).toEqual([s.gif]);
    expect(await list(`q=${encodeURIComponent('%')}`)).toEqual([s.gif]);
    expect(await list(`q=${encodeURIComponent('_')}`)).toEqual([]);
    expect(await list(`q=${encodeURIComponent('挥手打招呼')}`)).toEqual([]);

    // Transcoded videos whose originals were dropped: one still has its 360p copy, the other's
    // copy was cleared as well. Both were seen before everything else.
    const transcoded = async (durationMs: number, seenAt: number) => {
      const source = await store(
        s.h,
        fakeVideoBytes({ durationMs, width: 1280, height: 720, codec: 'vp9' }),
        'video',
      );
      const copy = await s.h.services.mediaFiles.storeRendition(
        source,
        'video_cache',
        fakeVideoBytes({ durationMs, width: 640, height: 360, codec: 'h264' }),
        'video',
        { height: 360 },
      );
      await s.h.services.mediaFiles.dropFile(source);
      setLastSeen(s.h, source, seenAt);
      return { source, copy: copy.contentId };
    };
    const kept = await transcoded(9000, 2);
    const gone = await transcoded(7000, 1);
    await s.h.services.mediaFiles.dropFile(gone.copy);
    const videos = await page('kind=video');
    expect(ids(videos.items)).toEqual([s.video, kept.source, gone.source]);
    expect(videos.items.map((i) => i.cached)).toEqual([true, true, false]);
    expect(await list('kind=video&cached=yes')).toEqual([s.video, kept.source]);
    expect(await list('cached=no')).toEqual([s.failed, gone.source]);
  });

  it('pages with a cursor that splits rows seen at the same moment', async () => {
    const s = await seedLibrary();
    const page = (query: string) => s.h.json<MediaListResponse>(`/api/media?${query}`);
    const first = await page('limit=4');
    expect(ids(first.body.items)).toEqual(s.order.slice(0, 4));
    const cursor = first.body.nextCursor;
    expect(cursor).toMatch(new RegExp(`^\\d+:${s.tie[0]}$`));
    const second = await page(`limit=4&cursor=${cursor}`);
    expect(ids(second.body.items)).toEqual(s.order.slice(4));
    expect(second.body.nextCursor).toBeNull();
    // A full last page has no cursor either.
    expect((await page('limit=7')).body.nextCursor).toBeNull();
    const filtered = await page(`kind=image&limit=2&cursor=${cursor}`);
    expect(ids(filtered.body.items)).toEqual(
      s.order
        .slice(4)
        .filter((id) => id !== s.video)
        .slice(0, 2),
    );

    for (const bad of [
      'limit=0',
      'limit=101',
      'limit=05',
      'limit=%205',
      'kind=audio',
      'state=sticker',
      'cached=true',
      'q=',
      'cursor=abc',
      `cursor=99999999999999999999:${s.gif}`,
      'other=1',
    ]) {
      const res = await page(bad);
      expect({ bad, status: res.status }).toEqual({ bad, status: 400 });
    }
  });

  it('summarises the cache, the automatic descriptions of the day and which chats can be described', async () => {
    // Provider keys are read from this environment when a chain is resolved.
    const env: NodeJS.ProcessEnv = {};
    const s = await seedLibrary({ env });
    const settings = s.h.services.settings.get();
    const now = s.h.clock.now();
    const logs = new MediaDescribeLogRepository(s.h.handle);
    for (const [contentId, demand, createdAt] of [
      [s.gif, 'background', now],
      [s.manualCopy, 'judgment', now],
      [s.gif, 'reply', now],
      [s.gif, 'background', now - 86_400_000],
    ] as const) {
      logs.start({
        contentId,
        demand,
        mediaClass: 'picture',
        inputForm: 'image',
        question: null,
        createdAt,
      });
    }
    const summary = async () =>
      (await s.h.json<MediaListResponse>('/api/media?limit=1')).body.summary;
    const usage = s.h.services.mediaCache.usage();
    expect(await summary()).toEqual({
      cacheBytes: usage.totalBytes,
      cacheMaxBytes: settings.media.cacheMaxBytes,
      pinnedBytes: usage.pinnedBytes,
      today: { pictures: 2, videos: 0 },
      entities: 1,
      describeConfiguredEntities: 0,
      ffmpegAvailable: true,
    });
    expect(usage.pinnedBytes).toBeGreaterThan(0);

    // A model for pictures in the chat's model group.
    s.h.handle.db
      .insert(providers)
      .values({
        id: 'gg',
        name: 'gg',
        kind: 'google',
        secretSource: 'env',
        envVarName: 'KEY_GG',
        createdAt: 0,
        updatedAt: 0,
      })
      .run();
    s.h.handle.db
      .insert(providerModels)
      .values({
        id: 'pm_gg',
        providerId: 'gg',
        modelId: 'gemini-describe',
        displayName: 'gemini-describe',
        category: 'llm',
        visionMode: 'on_demand',
      })
      .run();
    s.h.handle.db
      .update(modelGroups)
      .set({
        rolesJson: JSON.stringify({
          media_describe: [{ providerId: 'gg', modelId: 'gemini-describe' }],
        }),
      })
      .where(eq(modelGroups.id, s.fx.entity().modelGroupId))
      .run();
    // Without its key the step is not usable.
    expect((await summary()).describeConfiguredEntities).toBe(0);
    env.KEY_GG = 'key';
    expect((await summary()).describeConfiguredEntities).toBe(1);
  });
});

describe('media library detail and manual descriptions', () => {
  it('shows renditions, appearances and describe logs', async () => {
    const s = await seedLibrary();
    const member = s.fx.member({ nickname: '阿澄' });
    const at = Date.parse('2026-12-24T10:00:00Z');
    const first = s.fx.say(member, { at, media: [{ kind: 'gif', contentId: s.gif }] });
    const twice = s.fx.say(member, {
      at: at + 1000,
      media: [
        { kind: 'gif', contentId: s.gif },
        { kind: 'gif', contentId: s.gif },
      ],
    });
    const out = s.fx.say('self', { at: at + 2000, media: [{ kind: 'gif', contentId: s.gif }] });
    // Private chats: one with a member the bot knows by name, one with a stranger.
    const accountId = s.fx.view.accountId;
    const identity = new IdentityRepository(s.h.handle);
    const known = identity.resolveOrCreateUser({
      accountId,
      platformUserId: 'openid-acheng',
      platformUsername: '阿澄',
      now: 0,
    });
    const inDm = (platformGroupId: string, userId: string | null, createdAt: number) => {
      const { groupId } = identity.resolveOrCreateGroup({ accountId, platformGroupId, now: 0 });
      const id = newId('msg');
      new MessageRepository(s.h.handle).insertMessage(
        { id, groupId, accountId, userId, platformMsgId: id, direction: 'in', createdAt },
        [{ ordinal: 0, kind: 'gif', status: 'ok', contentId: s.gif, updatedAt: createdAt }],
      );
      return id;
    };
    const dmKnown = inDm('dm:openid-acheng', known.userId, at + 3000);
    const dmStranger = inDm('dm:1a2b3c4d5e6f7a8b', null, at + 4000);
    const logs = new MediaDescribeLogRepository(s.h.handle);
    const logId = logs.start({
      contentId: s.gif,
      demand: 'reply',
      mediaClass: 'picture',
      inputForm: 'animation',
      question: null,
      createdAt: at,
    });
    logs.finish(logId, {
      outcome: 'ok',
      providerId: 'gb',
      modelId: 'gemini-describe',
      thinkingLevel: null,
      durationMs: 2300,
      inputTokens: 900,
      outputTokens: 40,
      mediaTokens: 800,
      attempts: [
        {
          step: 'ga/gemini-describe@default',
          category: 'rate_limit',
          error: '429',
          durationMs: 300,
        },
        { step: 'gb/gemini-describe@default', category: null, error: null, durationMs: 2000 },
      ],
      answer: null,
      error: null,
    });

    const res = await s.h.json<MediaDetailDto>(`/api/media/${s.gif}`);
    expect(res.status).toBe(200);
    const d = res.body;
    expect(d).toMatchObject({
      contentId: s.gif,
      mediaKind: 'gif',
      manualDescription: null,
      autoDescription: '一只猫挥手',
      autoOcrText: '你好\n100%',
      describeError: null,
      analysisError: null,
      description: { source: 'auto', text: '一只猫挥手', fromContentId: null },
    });
    const sheet = s.h.services.mediaFiles.linked(s.gif, 'frame_sheet');
    const video = s.h.services.mediaFiles.linked(s.gif, 'anim_video');
    expect(d.renditions).toEqual([
      {
        relation: 'anim_video',
        contentId: video?.contentId,
        byteSize: video?.byteSize,
        cached: true,
      },
      {
        relation: 'frame_sheet',
        contentId: sheet?.contentId,
        byteSize: sheet?.byteSize,
        cached: true,
      },
    ]);
    // Newest first, a message carrying it twice listed once; the group's name as pages show it,
    // and a private chat's as the member's.
    expect(d.appearances.slice(0, 2)).toEqual([
      expect.objectContaining({ messageId: dmStranger, groupName: '与用户 1a2b3c的私聊' }),
      expect.objectContaining({ messageId: dmKnown, groupName: '与阿澄的私聊' }),
    ]);
    expect(d.appearances.slice(2)).toEqual(
      [out, twice, first].map((m: MessageRow) => ({
        messageId: m.id,
        groupName: '群 g1',
        seq: m.seq,
        direction: m.direction,
        createdAt: m.createdAt,
      })),
    );
    expect(d.logs).toEqual([
      {
        id: logId,
        demand: 'reply',
        inputForm: 'animation',
        outcome: 'ok',
        providerId: 'gb',
        modelId: 'gemini-describe',
        thinkingLevel: null,
        durationMs: 2300,
        inputTokens: 900,
        outputTokens: 40,
        mediaTokens: 800,
        attempts: [
          {
            step: 'ga/gemini-describe@default',
            category: 'rate_limit',
            error: '429',
            durationMs: 300,
          },
          { step: 'gb/gemini-describe@default', category: null, error: null, durationMs: 2000 },
        ],
        question: null,
        answer: null,
        error: null,
        createdAt: at,
      },
    ]);

    const failed = await s.h.json<MediaDetailDto>(`/api/media/${s.failed}`);
    expect(failed.body).toMatchObject({
      cached: false,
      describeStatus: 'failed',
      describeError: 'describe failed: 503',
      renditions: [],
      appearances: [],
      logs: [],
    });
    // Renditions are rows of their own, but not library items.
    expect((await s.h.request(`/api/media/${sheet?.contentId}`)).status).toBe(404);
    expect((await s.h.request('/api/media/0123456789abcdef0123456789abcdef')).status).toBe(404);
  });

  it('stores a checked manual description that renders at once for the item and its near copy', async () => {
    const fx = JudgmentFixture.create();
    const member = fx.member({ nickname: '阿澄' });
    const h = await serve(fx);
    const picture = await noiseImage(21, { width: 180, height: 120 });
    const own = await store(h, picture, 'image');
    describedBy(h, own, { kind: 'photo', description: '一只黑狗', ocrText: '' });
    const copy = await store(h, await nearCopy(picture), 'image');
    const at = Date.parse('2026-12-24T10:00:00Z');
    const rows = [
      fx.say(member, { at, media: [{ kind: 'image', contentId: own }] }),
      fx.say(member, { at: at + 1000, media: [{ kind: 'image', contentId: copy }] }),
    ];
    const builder = new MessageViewBuilder(h.handle, DEFAULT_VIEW_OPTIONS);
    const rendered = (): SerializableAttachment[] =>
      builder
        .build({ view: fx.view, selfDisplayName: '艾可' }, rows)
        .map((m) => m.attachments[0] as SerializableAttachment);
    const patch = (contentId: string, body: unknown) =>
      h.json<MediaDetailDto>(`/api/media/${contentId}`, 'PATCH', body);

    expect(rendered()).toEqual([
      expect.objectContaining({ describedBy: 'auto', description: '一只黑狗' }),
      expect.objectContaining({ describeState: 'pending' }),
    ]);

    for (const body of [
      { manualDescription: '第一行\n第二行' },
      { manualDescription: '回车\r' },
      { manualDescription: ' 前面有空格' },
      { manualDescription: '后面有空格 ' },
      { manualDescription: '' },
      { manualDescription: '长'.repeat(501) },
      {},
      { manualDescription: '多了字段', note: 'x' },
    ]) {
      const res = await patch(own, body);
      expect({ body, status: res.status }).toEqual({ body, status: 400 });
    }
    expect(new MediaItemRepository(h.handle).get(own)?.manualDescription).toBeNull();

    const saved = await patch(own, { manualDescription: '小黑在晒太阳' });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({
      manualDescription: '小黑在晒太阳',
      autoDescription: '一只黑狗',
      description: { source: 'manual', text: '小黑在晒太阳', fromContentId: null },
    });
    expect(rendered()).toEqual([
      expect.objectContaining({ describedBy: 'manual', description: '小黑在晒太阳' }),
      expect.objectContaining({ describedBy: 'manual', description: '小黑在晒太阳' }),
    ]);
    const listed = await h.json<MediaListResponse>('/api/media');
    expect(listed.body.items.find((i) => i.contentId === copy)?.description).toEqual({
      source: 'manual',
      text: '小黑在晒太阳',
      fromContentId: own,
    });
    expect((await patch(own, { manualDescription: '长'.repeat(500) })).status).toBe(200);

    const cleared = await patch(own, { manualDescription: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toMatchObject({
      manualDescription: null,
      description: { source: 'auto', text: '一只黑狗', fromContentId: null },
    });
    // The copy lost the text it showed, so it is described: here by copying its twin's text.
    await h.services.describer.idle();
    expect(rendered()).toEqual([
      expect.objectContaining({ describedBy: 'auto', description: '一只黑狗' }),
      expect.objectContaining({ describedBy: 'auto', description: '一只黑狗' }),
    ]);
    expect(new MediaItemRepository(h.handle).get(copy)?.describedFrom).toBe(own);

    // Only library items take a description.
    const variant = await h.services.mediaFiles.storeRendition(
      own,
      'send_variant',
      await noiseImage(22, { width: 90, height: 60 }),
      'image',
      {},
    );
    expect((await patch(variant.contentId, { manualDescription: '变体' })).status).toBe(404);
    expect(
      (await patch('0123456789abcdef0123456789abcdef', { manualDescription: '没有' })).status,
    ).toBe(404);
  });
});

/** A Google model that can see as the describer of the fixture's model group, with its key. */
function useDescribeModel(h: ServerHarness, fx: JudgmentFixture, env: NodeJS.ProcessEnv): void {
  h.handle.db
    .insert(providers)
    .values({
      id: 'gg',
      name: 'gg',
      kind: 'google',
      secretSource: 'env',
      envVarName: 'KEY_GG',
      createdAt: 0,
      updatedAt: 0,
    })
    .run();
  h.handle.db
    .insert(providerModels)
    .values({
      id: 'pm_gg',
      providerId: 'gg',
      modelId: 'gemini-describe',
      displayName: 'gemini-describe',
      category: 'llm',
      visionMode: 'on_demand',
    })
    .run();
  h.handle.db
    .update(modelGroups)
    .set({
      rolesJson: JSON.stringify({
        media_describe: [{ providerId: 'gg', modelId: 'gemini-describe' }],
      }),
    })
    .where(eq(modelGroups.id, fx.entity().modelGroupId))
    .run();
  env.KEY_GG = 'key';
}

describe('media library describing again', () => {
  it("describes an item without a description at the owner's request", async () => {
    const env: NodeJS.ProcessEnv = {};
    const transport = new FakeDescribeTransport(new VirtualClock(0));
    const fx = JudgmentFixture.create();
    const member = fx.member({ nickname: '阿澄' });
    const h = await serve(fx, { env, describeTransports: [transport] });
    const items = new MediaItemRepository(h.handle);
    const picture = await noiseImage(41, { width: 180, height: 120 });
    const failed = await store(h, picture, 'image');
    items.markDescribeFailed(failed, 'describe failed: 503', h.clock.now());
    const twin = await store(h, await nearCopy(picture), 'image');
    describedBy(h, twin, { kind: 'photo', description: '一只白猫', ocrText: '' });
    const lone = await store(h, await noiseImage(42), 'image');
    const gone = await store(h, await noiseImage(43), 'image');
    const unseen = await store(h, await noiseImage(44), 'image');
    fx.say(member, {
      at: Date.parse('2026-12-24T10:00:00Z'),
      media: [failed, lone, gone].map((contentId) => ({ kind: 'image' as const, contentId })),
    });
    await h.services.mediaFiles.dropFile(gone);
    const post = (contentId: string) =>
      h.json<MediaDetailDto | { error: string }>(`/api/media/${contentId}/describe`, 'POST');

    expect(await post(lone)).toEqual({
      status: 409,
      body: { error: '收到它的接入没有可用的看图模型' },
    });
    useDescribeModel(h, fx, env);

    // Within its retry interval, which only an arrival would wait for.
    const again = await post(failed);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({
      describeStatus: 'ok',
      description: { source: 'auto', text: '一只白猫', fromContentId: twin },
    });
    expect(await post(failed)).toEqual({ status: 409, body: { error: '它已经有描述了' } });
    expect((await post(lone)).status).toBe(200);
    await h.services.describer.idle();
    expect(transport.calls).toHaveLength(1);
    expect(items.get(lone)?.describeStatus).toBe('ok');

    expect(await post(unseen)).toEqual({
      status: 409,
      body: { error: '没有启用中的接入收到过它' },
    });
    expect(await post(gone)).toEqual({
      status: 409,
      body: { error: '文件已清理，没法描述' },
    });
    expect((await post('0123456789abcdef0123456789abcdef')).status).toBe(404);
  });

  it('describes the pictures that showed a sticker once it is deleted', async () => {
    const fx = JudgmentFixture.create();
    const member = fx.member({ nickname: '阿澄' });
    const h = await serve(fx);
    const pack = async (name: string) =>
      (await h.json<{ id: string }>('/api/sticker-packs', 'POST', { name, description: '测试用' }))
        .body.id;
    const upload = async (packId: string, shortCode: string, bytes: Buffer) => {
      const res = await h.json<StickerUploadResponse>(
        `/api/sticker-packs/${packId}/stickers`,
        'POST',
        {
          shortCode,
          description: `${shortCode} 的说明`,
          uploadId: await h.uploadFile('sticker', bytes),
        },
      );
      expect(res.status).toBe(201);
      return res.body;
    };
    const first = await noiseImage(31, { width: 180, height: 120 });
    const second = await noiseImage(32, { width: 180, height: 120 });
    const kept = await pack('留着');
    const dropped = await pack('要删');
    const one = await upload(kept, 'one', first);
    const two = await upload(dropped, 'two', second);
    // Near copies described on their own, whose text the received pictures can reuse.
    for (const [bytes, text] of [
      [first, '第一张'],
      [second, '第二张'],
    ] as const) {
      describedBy(h, await store(h, await nearCopy(bytes), 'image'), {
        kind: 'meme',
        description: text,
        ocrText: '',
      });
    }
    const at = Date.parse('2026-12-24T10:00:00Z');
    const rows = [one.contentId, two.contentId].map((contentId, i) =>
      fx.say(member, { at: at + i, media: [{ kind: 'image', contentId }] }),
    );
    const builder = new MessageViewBuilder(h.handle, DEFAULT_VIEW_OPTIONS);
    const rendered = (): SerializableAttachment[] =>
      builder
        .build({ view: fx.view, selfDisplayName: '艾可' }, rows)
        .map((m) => m.attachments[0] as SerializableAttachment);
    expect(rendered()).toEqual([
      expect.objectContaining({ describedBy: 'sticker', description: 'one 的说明' }),
      expect.objectContaining({ describedBy: 'sticker', description: 'two 的说明' }),
    ]);

    // Only her own sends count, not a member's repost of the same picture.
    fx.say('self', { at: at + 10, media: [{ kind: 'sticker', contentId: two.contentId }] });
    fx.say('self', { at: at + 20, media: [{ kind: 'sticker', contentId: two.contentId }] });
    const listed = await h.json<{
      stickerPacks: Array<{
        stickers: Array<{ id: string; sentCount: number; lastSentAt: number | null }>;
      }>;
    }>('/api/sticker-packs');
    const sends = new Map(
      listed.body.stickerPacks
        .flatMap((p) => p.stickers)
        .map((s) => [s.id, { sentCount: s.sentCount, lastSentAt: s.lastSentAt }]),
    );
    expect(sends.get(one.id)).toEqual({ sentCount: 0, lastSentAt: null });
    expect(sends.get(two.id)).toEqual({ sentCount: 2, lastSentAt: at + 20 });

    expect((await h.json(`/api/stickers/${one.id}`, 'DELETE')).status).toBe(200);
    await h.services.describer.idle();
    expect(rendered()).toEqual([
      expect.objectContaining({ describedBy: 'auto', description: '第一张' }),
      expect.objectContaining({ describedBy: 'sticker', description: 'two 的说明' }),
    ]);
    expect((await h.json(`/api/sticker-packs/${dropped}`, 'DELETE')).status).toBe(200);
    await h.services.describer.idle();
    expect(rendered()).toEqual([
      expect.objectContaining({ describedBy: 'auto', description: '第一张' }),
      expect.objectContaining({ describedBy: 'auto', description: '第二张' }),
    ]);
  });
});

describe('media library deletion', () => {
  it('deletes an item with its renditions and files, and leaves its messages', async () => {
    const s = await seedLibrary();
    const { mediaFiles, mediaStore } = s.h.services;
    const items = new MediaItemRepository(s.h.handle);
    const row = s.fx.say(s.fx.member({ nickname: '阿澄' }), {
      at: Date.parse('2026-12-24T10:00:00Z'),
      media: [{ kind: 'gif', contentId: s.gif }],
    });
    const renditions = items.listRenditions(s.gif).map((r) => r.contentId);
    expect(renditions).toHaveLength(2);
    const paths = [s.gif, ...renditions].map((id) =>
      mediaStore.resolvePath(mediaFiles.item(id)?.filePath ?? ''),
    );
    expect(paths.every((p) => fs.existsSync(p))).toBe(true);

    const url = `/api/media/${s.gif}`;
    expect((await s.h.json(url, 'DELETE')).status).toBe(200);
    expect(paths.filter((p) => fs.existsSync(p))).toEqual([]);
    expect([s.gif, ...renditions].filter((id) => items.get(id) !== undefined)).toEqual([]);
    expect((await s.h.json(url)).status).toBe(404);
    expect((await s.h.json(url, 'DELETE')).status).toBe(404);
    const listed = await s.h.json<MediaListResponse>('/api/media');
    expect(ids(listed.body.items)).toEqual(s.order.filter((id) => id !== s.gif));

    const [view] = new MessageViewBuilder(s.h.handle, DEFAULT_VIEW_OPTIONS).build(
      { view: s.fx.view, selfDisplayName: '艾可' },
      [row],
    );
    expect(view?.attachments).toMatchObject([{ kind: 'gif', describeState: 'unavailable' }]);
  });

  it('keeps a file another item is made into, and the text a near copy took over', async () => {
    const s = await seedLibrary();
    const items = new MediaItemRepository(s.h.handle);
    const sheet = items.listRenditions(s.gif).find((r) => r.relation === 'frame_sheet');
    items.upsertLink(s.video, 'frame_sheet', sheet?.contentId ?? '', 0);
    // Without the owner's description, the copy takes over what a model wrote about the picture.
    describedBy(s.h, s.manual, { kind: 'photo', description: '一只猫', ocrText: '' });
    items.setManualDescription(s.manual, null);
    items.copyAutoDescription(s.manualCopy, s.manual, 0);

    expect((await s.h.json(`/api/media/${s.gif}`, 'DELETE')).status).toBe(200);
    expect(items.get(sheet?.contentId ?? '')?.filePath).not.toBeNull();
    expect((await s.h.json(`/api/media/${s.manual}`, 'DELETE')).status).toBe(200);
    expect(items.get(s.manualCopy)).toMatchObject({
      autoDescription: '一只猫',
      describedFrom: null,
    });
  });

  it('refuses the picture of a sticker, and an item something is working on', async () => {
    const s = await seedLibrary();
    expect(await s.h.json(`/api/media/${s.sticker}`, 'DELETE')).toMatchObject({
      status: 409,
      body: { error: '表情包在用这张图，先到「表情包」里删除那个表情' },
    });
    // A near copy is only recognised as the sticker.
    expect((await s.h.json(`/api/media/${s.stickerCopy}`, 'DELETE')).status).toBe(200);

    const release = s.h.services.mediaFiles.pin(s.video);
    expect(await s.h.json(`/api/media/${s.video}`, 'DELETE')).toMatchObject({
      status: 409,
      body: { error: '正在处理它，过一会儿再删除' },
    });
    release();
    expect((await s.h.json(`/api/media/${s.video}`, 'DELETE')).status).toBe(200);
  });
});

describe('media files and thumbnails', () => {
  it('serves linked renditions and first-frame thumbnails', async () => {
    const s = await seedLibrary();
    const { h } = s;
    const file = (query: string) => h.request(`/api/media/${query}`);

    const original = await file(`${s.gif}/file`);
    expect(original.status).toBe(200);
    expect(original.headers.get('content-type')).toBe('image/gif');
    const sheet = h.services.mediaFiles.linked(s.gif, 'frame_sheet');
    if (sheet === null) throw new Error('no frame sheet');
    const sheetRes = await file(`${s.gif}/file?rendition=frame_sheet`);
    expect(sheetRes.status).toBe(200);
    expect(sheetRes.headers.get('content-type')).toBe('image/jpeg');
    expect(Buffer.from(await sheetRes.arrayBuffer()).equals(fs.readFileSync(sheet.absPath))).toBe(
      true,
    );
    expect((await file(`${s.gif}/file?rendition=send_variant`)).status).toBe(400);
    expect((await file(`${s.gif}/file?size=64`)).status).toBe(400);
    expect((await file(`${s.gif}/file?rendition=frame_sheet&rendition=frame_sheet`)).status).toBe(
      400,
    );
    expect((await file(`${s.failed}/file`)).status).toBe(404);

    // A video served from its 360p copy.
    const source = await store(
      h,
      fakeVideoBytes({ durationMs: 6000, width: 1280, height: 720, codec: 'vp9' }),
      'video',
    );
    const cacheBytes = fakeVideoBytes({ durationMs: 6000, width: 640, height: 360, codec: 'h264' });
    await h.services.mediaFiles.storeRendition(source, 'video_cache', cacheBytes, 'video', {
      shortSide: 360,
    });
    await h.services.mediaFiles.dropFile(source);
    const whole = await file(`${source}/file`);
    expect(whole.status).toBe(200);
    expect(whole.headers.get('content-type')).toBe('video/mp4');
    expect(whole.headers.get('accept-ranges')).toBe('bytes');
    expect(Buffer.from(await whole.arrayBuffer()).equals(cacheBytes)).toBe(true);

    // Players ask for byte ranges, and Safari plays nothing served without them.
    const size = cacheBytes.length;
    const ranged = (range: string) =>
      h.request(`/api/media/${source}/file`, 'GET', undefined, { range });
    for (const [range, start, end] of [
      ['bytes=0-1', 0, 1],
      ['bytes=10-', 10, size - 1],
      ['bytes=-5', size - 5, size - 1],
      [`bytes=4-${size + 100}`, 4, size - 1],
      [`bytes=-${size + 100}`, 0, size - 1],
    ] as const) {
      const res = await ranged(range);
      expect({ range, status: res.status }).toEqual({ range, status: 206 });
      expect(res.headers.get('content-type')).toBe('video/mp4');
      expect(res.headers.get('accept-ranges')).toBe('bytes');
      expect(res.headers.get('content-range')).toBe(`bytes ${start}-${end}/${size}`);
      expect(Buffer.from(await res.arrayBuffer()).equals(cacheBytes.subarray(start, end + 1))).toBe(
        true,
      );
    }
    for (const range of [`bytes=${size}-`, 'bytes=5-2', 'bytes=-0', 'bytes=0-1,4-5', 'bytes=x-']) {
      const res = await ranged(range);
      expect({ range, status: res.status }).toEqual({ range, status: 416 });
      expect(res.headers.get('content-range')).toBe(`bytes */${size}`);
    }
    // Another unit is ignored: the whole file.
    const otherUnit = await ranged('items=0-1');
    expect(otherUnit.status).toBe(200);
    expect(Buffer.from(await otherUnit.arrayBuffer()).equals(cacheBytes)).toBe(true);
    // An evicted copy has no bytes to give.
    const copy = h.services.mediaFiles.linked(source, 'video_cache');
    if (copy === null) throw new Error('no video cache');
    await h.services.mediaFiles.dropFile(copy.contentId);
    expect((await ranged('bytes=0-1')).status).toBe(404);

    const thumb = async (contentId: string, size: string) => {
      const res = await file(`${contentId}/thumb?size=${size}`);
      if (res.status !== 200) return { status: res.status, meta: null };
      expect(res.headers.get('content-type')).toBe('image/jpeg');
      expect(res.headers.get('cache-control')).toBe('private, max-age=604800, immutable');
      const meta = await sharp(Buffer.from(await res.arrayBuffer())).metadata();
      return { status: 200, meta };
    };
    const still = await thumb(s.manual, '64');
    expect(still.meta).toMatchObject({ format: 'jpeg', width: 64, height: 48 });
    // The first frame of an animation.
    const gifThumb = await thumb(s.gif, '64');
    expect(gifThumb.meta).toMatchObject({ format: 'jpeg', width: 64 });
    expect(gifThumb.meta?.pages ?? 1).toBe(1);
    // Never enlarged.
    expect((await thumb(s.manual, '512')).meta).toMatchObject({ width: 200, height: 150 });
    expect((await thumb(s.manual, '32')).status).toBe(200);
    for (const size of ['31', '513', '064', 'abc', '']) {
      expect({ size, status: (await thumb(s.manual, size)).status }).toEqual({
        size,
        status: 400,
      });
    }
    expect((await file(`${s.manual}/thumb`)).status).toBe(400);
    expect((await file(`${s.manual}/thumb?size=64&size=9999`)).status).toBe(400);
    expect((await thumb(s.video, '64')).status).toBe(400);
    expect((await thumb(s.failed, '64')).status).toBe(404);
    expect((await thumb('0123456789abcdef0123456789abcdef', '64')).status).toBe(404);

    // A picture that cannot be decoded has no thumbnail.
    const broken = (await solidPng(8, 8, [1, 2, 3])).subarray(0, 40);
    const pinned = await h.services.mediaStore.putBuffer(broken, { kindHint: 'image' });
    new MediaItemRepository(h.handle).upsertMediaItem({ ...pinned.stored, now: h.clock.now() });
    pinned.release();
    expect((await thumb(pinned.stored.contentId, '64')).status).toBe(422);
  });
});
