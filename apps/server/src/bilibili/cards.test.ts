import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PersonaCapabilities } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import pino from 'pino';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretCipher } from '../config/crypto.js';
import { AlertRepository } from '../db/alerts.js';
import { AppSecretRepository } from '../db/app-secrets.js';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import { MessageRepository } from '../db/messages.js';
import { accounts, entities, messageMedia, modelGroups, personas, urlCache } from '../db/schema.js';
import { UrlCacheRepository } from '../db/url-cache.js';
import { hammingHex } from '../media/dhash.js';
import { imageLimits, visualSignature } from '../media/image-ops.js';
import { SafeFetcher } from '../net/safe-fetch.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { DEFAULT_SETTINGS } from '../settings/runtime-settings.js';
import { FakeHopClient, type FakeHopRoute, FakeResolver } from '../test-harness/fake-net.js';
import {
  FakeProcessRunner,
  type FakeProcessScript,
  recordedRun,
  replay,
} from '../test-harness/fake-process.js';
import { noiseImage } from '../test-harness/media-fixtures.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { BiliCardResolver, type CardResolution, cardResolutionSchema } from './cards.js';
import { searchArgs } from './search.js';
import { SessdataStore } from './sessdata.js';
import { YtDlpRunner } from './yt-dlp.js';

const PUBLIC = '93.184.215.14';
const PREVIEW = 'https://qq.ugcimg.cn/PREVIEW_PATH';
const PREFIX = [
  '--ignore-config',
  '--no-cache-dir',
  '--no-progress',
  '--encoding',
  'utf-8',
  '--sleep-requests',
  '0.5',
];
const searchRun = (title: string) => [...PREFIX, ...searchArgs(title, 20)];
const PROBE: FakeProcessScript = { args: ['--version'], stdout: '2026.12.01\n' };
const SINGLE = '纸箱猫的一百种做法';
const TWINS = '猫猫开会';
const EMPTY_SEARCH = JSON.stringify({ _type: 'playlist', id: '没有', entries: [] });
const video = (bvid: string) => `https://www.bilibili.com/video/${bvid}`;
/** The run that fetches one video's cover; without `cover` it writes none. */
const coverRun = (bvid: string, cover?: Buffer): FakeProcessScript => ({
  args: [
    ...PREFIX,
    '--no-playlist',
    '--skip-download',
    '--write-thumbnail',
    '-o',
    'thumbnail:cover.%(ext)s',
    video(bvid),
  ],
  ...(cover
    ? { during: (call) => fs.writeFileSync(path.join(call.opts.cwd, 'cover.jpg'), cover) }
    : {}),
});

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

/** A resized, re-encoded copy: what a cover looks like next to the card's preview of it. */
function reencoded(buf: Buffer): Promise<Buffer> {
  return sharp(buf).resize({ width: 160 }).jpeg({ quality: 75 }).toBuffer();
}

async function setup(
  opts: {
    entity?: 'enabled' | 'disabled' | 'none';
    capabilities?: Partial<PersonaCapabilities>;
    probe?: 'ok' | 'missing';
    sessdata?: boolean;
  } = {},
) {
  const handle: DatabaseHandle = openDatabase(':memory:');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-test-cards-'));
  const clock = new VirtualClock();
  const settings = new AppSettingsService(handle, clock);
  settings.override({ ...DEFAULT_SETTINGS, timeZone: 'Asia/Tokyo' });
  const logger = pino({ level: 'silent' });
  const alerts = new AlertRepository(handle);
  const now = clock.now();
  const accountId = newId('acc');
  handle.db
    .insert(accounts)
    .values({
      id: accountId,
      platform: 'qq_official',
      name: 'bot',
      credentialsEnc: 'x',
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const { groupId } = new IdentityRepository(handle).resolveOrCreateGroup({
    accountId,
    platformGroupId: 'grp_1',
    now,
  });
  const personaId = newId('per');
  handle.db
    .insert(personas)
    .values({
      id: personaId,
      name: '艾可',
      capabilitiesJson: JSON.stringify(opts.capabilities ?? {}),
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const modelGroupId = newId('mg');
  handle.db
    .insert(modelGroups)
    .values({ id: modelGroupId, name: 'mg', createdAt: now, updatedAt: now })
    .run();
  if (opts.entity !== 'none') {
    const id = newId('ent');
    handle.db
      .insert(entities)
      .values({
        id,
        accountId,
        groupId,
        personaId,
        modelGroupId,
        enabled: opts.entity !== 'disabled',
        activePiSessionPath: `/sessions/${id}.jsonl`,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }
  const sessdata = new SessdataStore({
    secrets: new AppSecretRepository(handle, new SecretCipher(crypto.randomBytes(32))),
    alerts,
    clock,
    logger,
  });
  if (opts.sessdata) sessdata.set('f4k3s3ss%2C1767225600%2Cab*cd');
  const proc = new FakeProcessRunner(clock);
  const runner = new YtDlpRunner({
    binary: 'yt-dlp',
    run: proc.run,
    sessdata,
    settings,
    clock,
    logger,
    alerts,
    tmpRoot,
  });
  proc.expect(
    opts.probe === 'missing'
      ? {
          args: ['--version'],
          spawnError: Object.assign(new Error('spawn yt-dlp ENOENT'), { code: 'ENOENT' }),
        }
      : PROBE,
  );
  await runner.probe();
  const routes: Record<string, FakeHopRoute> = {};
  const hop = new FakeHopClient(routes);
  const cache = new UrlCacheRepository(handle);
  const cards = new BiliCardResolver({
    handle,
    runner,
    fetcher: new SafeFetcher({
      resolver: new FakeResolver({ 'qq.ugcimg.cn': [PUBLIC] }),
      hop,
      clock,
    }),
    cache,
    settings,
    clock,
    logger,
  });
  cleanups.push(async () => {
    await cards.stop();
    handle.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const repo = new MessageRepository(handle);
  let n = 0;
  /** Stores a message holding one pending Bilibili card, as the gateway does. */
  const addCard = (
    title: string,
    o: { previewUrl?: string | null; createdAt?: number } = {},
  ): string => {
    n += 1;
    const id = newId('msg');
    const createdAt = o.createdAt ?? clock.now();
    repo.insertMessage(
      { id, groupId, accountId, platformMsgId: `pm_${n}`, direction: 'in', createdAt },
      [
        {
          ordinal: 0,
          kind: 'card',
          status: 'skipped',
          label: title,
          cardApp: 'bilibili',
          cardStatus: 'pending',
          cardPreviewUrl: o.previewUrl === undefined ? PREVIEW : o.previewUrl,
          updatedAt: createdAt,
        },
      ],
    );
    return id;
  };
  const row = (messageId: string) => {
    const r = handle.db
      .select()
      .from(messageMedia)
      .where(eq(messageMedia.messageId, messageId))
      .get();
    if (!r) throw new Error(`No media row for ${messageId}`);
    return r;
  };
  const resultOf = (messageId: string): CardResolution | null => {
    const json = row(messageId).cardResultJson;
    return json === null ? null : cardResolutionSchema.parse(JSON.parse(json));
  };
  /** Queues the message's cards and waits until they settle. */
  const resolve = async (messageId: string) => {
    cards.enqueueMessage(messageId);
    await cards.waitForMessages([messageId], 3_600_000);
  };
  const searches = () =>
    proc.calls.flatMap((c) => (c.args.includes('--flat-playlist') ? [c.args.at(-1)] : []));
  const searchRuns = () => searches().length;
  const cacheRows = () => handle.db.select().from(urlCache).all();
  return {
    handle,
    clock,
    settings,
    proc,
    hop,
    routes,
    cards,
    addCard,
    row,
    resultOf,
    resolve,
    searches,
    searchRuns,
    cacheRows,
  };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

async function servePreview(fx: Fixture, bytes: Buffer, url = PREVIEW): Promise<void> {
  fx.routes[url] = { status: 200, headers: { 'content-type': 'image/png' }, body: bytes };
}

describe('BiliCardResolver', () => {
  it('resolves the one exact title without fetching a cover', async () => {
    const fx = await setup();
    await servePreview(fx, await noiseImage(1));
    fx.proc.expect(replay('card-search', searchRun(SINGLE)));
    const id = fx.addCard(SINGLE);
    await fx.resolve(id);

    expect(fx.resultOf(id)).toEqual({
      status: 'resolved',
      bvid: 'BV1FakeCrdA1',
      title: SINGLE,
      uploader: '纸箱工坊',
      url: video('BV1FakeCrdA1'),
      via: 'unique_title',
      distances: {},
    });
    const r = fx.row(id);
    expect(r.cardStatus).toBe('resolved');
    expect(r.cardPreviewUrl).toBeNull();
    expect(r.error).toBeNull();
    expect(fx.hop.urls).toEqual([PREVIEW]);
    expect(fx.cacheRows().map((c) => c.cacheKey.split(':')[0])).toEqual(['bili_card']);
  });

  it('skips a card whose title holds a control character without a fetch or a run', async () => {
    const fx = await setup();
    for (const title of ['纸箱猫\u0000教程', '纸箱猫\n教程']) {
      const id = fx.addCard(title);
      await fx.resolve(id);
      const r = fx.row(id);
      expect(r.label).toBe(title);
      expect(r.cardStatus).toBe('skipped');
      expect(r.error).toBe('invalid_title');
      expect(r.cardPreviewUrl).toBeNull();
    }
    expect(fx.hop.urls).toEqual([]);
    expect(fx.searchRuns()).toBe(0);
  });

  it('searches without the stored login', async () => {
    const fx = await setup({ sessdata: true });
    await servePreview(fx, await noiseImage(1));
    fx.proc.expect(replay('card-search', searchRun(SINGLE)));
    const id = fx.addCard(SINGLE);
    await fx.resolve(id);
    expect(fx.row(id).cardStatus).toBe('resolved');
  });

  it('tells two exact titles apart by the cover nearest the preview', async () => {
    const fx = await setup();
    const shared = await noiseImage(7);
    await servePreview(fx, shared);
    // Only the exact titles' covers are fetched.
    fx.proc.expect(
      replay('card-search-twins', searchRun(TWINS)),
      coverRun('BV1FakeCrdB1', await noiseImage(8, { format: 'jpeg' })),
      coverRun('BV1FakeCrdB2', await reencoded(shared)),
    );
    const id = fx.addCard(TWINS);
    await fx.resolve(id);

    const result = fx.resultOf(id);
    expect(result).toMatchObject({
      status: 'resolved',
      bvid: 'BV1FakeCrdB2',
      title: TWINS,
      uploader: '猫会社',
      url: video('BV1FakeCrdB2'),
      via: 'cover',
    });
    expect(Object.keys(result?.distances ?? {}).sort()).toEqual(['BV1FakeCrdB1', 'BV1FakeCrdB2']);
    expect(result?.distances.BV1FakeCrdB2).toBeLessThanOrEqual(10);
    expect(result?.distances.BV1FakeCrdB1).toBeGreaterThan(10);
  });

  it('leaves two exact titles ambiguous on equal distances, too far a cover, or no preview', async () => {
    const fx = await setup();
    const preview = await noiseImage(7);
    await servePreview(fx, preview);
    const twin = await reencoded(preview);
    fx.proc.expect(
      replay('card-search-twins', searchRun(TWINS)),
      coverRun('BV1FakeCrdB1', twin),
      coverRun('BV1FakeCrdB2', twin),
    );
    const tie = fx.addCard(TWINS);
    await fx.resolve(tie);
    const tied = fx.resultOf(tie);
    expect(tied).toMatchObject({
      status: 'unresolved',
      reason: 'ambiguous',
      candidates: ['BV1FakeCrdB1', 'BV1FakeCrdB2'],
    });
    expect(tied?.distances.BV1FakeCrdB1).toBe(tied?.distances.BV1FakeCrdB2);
    expect(fx.row(tie).cardStatus).toBe('unresolved');
    expect(fx.row(tie).cardPreviewUrl).toBeNull();

    // Another preview, so the first result is not taken from the cache.
    const far = 'https://qq.ugcimg.cn/PREVIEW_FAR';
    await servePreview(fx, await noiseImage(20), far);
    fx.proc.expect(
      replay('card-search-twins', searchRun(TWINS)),
      coverRun('BV1FakeCrdB1', await noiseImage(21)),
      coverRun('BV1FakeCrdB2', await noiseImage(22)),
    );
    const distant = fx.addCard(TWINS, { previewUrl: far });
    await fx.resolve(distant);
    const apart = fx.resultOf(distant);
    expect(apart).toMatchObject({ status: 'unresolved', reason: 'ambiguous' });
    expect(Math.min(...Object.values(apart?.distances ?? {}))).toBeGreaterThan(10);

    fx.proc.expect(replay('card-search-twins', searchRun(TWINS)));
    const blind = fx.addCard(TWINS, { previewUrl: null });
    await fx.resolve(blind);
    expect(fx.resultOf(blind)).toEqual({
      status: 'unresolved',
      reason: 'ambiguous',
      candidates: ['BV1FakeCrdB1', 'BV1FakeCrdB2'],
      distances: {},
    });
    expect(fx.hop.urls).toEqual([PREVIEW, far]);
  });

  it('goes by the covers it could read when another one is missing', async () => {
    const fx = await setup();
    const preview = await noiseImage(7);
    await servePreview(fx, preview);
    fx.proc.expect(
      replay('card-search-twins', searchRun(TWINS)),
      coverRun('BV1FakeCrdB1'),
      coverRun('BV1FakeCrdB2', preview),
    );
    const id = fx.addCard(TWINS);
    await fx.resolve(id);
    expect(fx.resultOf(id)).toMatchObject({
      status: 'resolved',
      bvid: 'BV1FakeCrdB2',
      distances: { BV1FakeCrdB2: 0 },
    });
  });

  it('compares the covers of the first five exact titles only', async () => {
    const fx = await setup();
    await servePreview(fx, await noiseImage(7));
    const ids = [1, 2, 3, 4, 5, 6].map((n) => `BV1FakeCrdD${n}`);
    fx.proc.expect(
      {
        args: searchRun(TWINS),
        stdout: JSON.stringify({ entries: ids.map((id) => ({ id, title: TWINS })) }),
      },
      ...ids.slice(0, 5).map((id) => coverRun(id)),
    );
    const id = fx.addCard(TWINS);
    await fx.resolve(id);
    expect(fx.resultOf(id)).toMatchObject({ reason: 'ambiguous', candidates: ids });
    expect(fx.proc.pending).toEqual([]);
  });

  it('answers a card it resolved from the cache within cardCacheHours', async () => {
    const fx = await setup();
    await servePreview(fx, await noiseImage(1));
    fx.proc.expect(replay('card-search', searchRun(SINGLE)));
    const first = fx.addCard(SINGLE);
    await fx.resolve(first);

    await fx.clock.advanceBy(24 * 3_600_000 - 1);
    const second = fx.addCard(SINGLE);
    await fx.resolve(second);
    expect(fx.resultOf(second)).toEqual(fx.resultOf(first));
    expect(fx.row(second).cardPreviewUrl).toBeNull();
    expect(fx.searchRuns()).toBe(1);

    await fx.clock.advanceBy(1);
    fx.proc.expect(replay('card-search', searchRun(SINGLE)));
    await fx.resolve(fx.addCard(SINGLE));
    expect(fx.searchRuns()).toBe(2);
  });

  it('keeps the cache apart for another preview of the same title', async () => {
    const fx = await setup();
    await servePreview(fx, await noiseImage(1));
    fx.proc.expect(
      replay('card-search', searchRun(SINGLE)),
      replay('card-search', searchRun(SINGLE)),
    );
    await fx.resolve(fx.addCard(SINGLE));
    await fx.resolve(fx.addCard(SINGLE, { previewUrl: null }));
    expect(fx.searchRuns()).toBe(2);
  });

  it.each([
    [
      'no_exact_title',
      '纸箱猫',
      { args: searchRun('纸箱猫'), stdout: JSON.stringify(recordedRun('card-search').stdout) },
    ],
    ['empty_search', '没有', { args: searchRun('没有'), stdout: EMPTY_SEARCH }],
  ])('searches again for a card it could not resolve (%s)', async (reason, title, run) => {
    const fx = await setup();
    await servePreview(fx, await noiseImage(1));
    fx.proc.expect(run, run);
    const first = fx.addCard(title);
    await fx.resolve(first);
    expect(fx.resultOf(first)).toEqual({
      status: 'unresolved',
      reason,
      candidates: [],
      distances: {},
    });
    expect(fx.row(first).cardPreviewUrl).toBeNull();
    await fx.resolve(fx.addCard(title));
    expect(fx.searchRuns()).toBe(2);
    expect(fx.cacheRows()).toEqual([]);
  });

  it('fails a card Bilibili refused, caches nothing, and lets the next card try again', async () => {
    const fx = await setup();
    await servePreview(fx, await noiseImage(1));
    fx.proc.expect(replay('search-refused', searchRun(SINGLE)));
    const blocked = fx.addCard(SINGLE);
    await fx.resolve(blocked);
    let r = fx.row(blocked);
    expect(r.cardStatus).toBe('failed');
    expect(r.error).toBe('blocked');
    expect(r.cardPreviewUrl).toBeNull();
    expect(r.cardResultJson).toBeNull();
    expect(fx.cacheRows()).toEqual([]);

    // During the runner's cooldown the card fails without a run.
    const cooling = fx.addCard(SINGLE);
    await fx.resolve(cooling);
    expect(fx.row(cooling).error).toBe('cooling_down');
    expect(fx.searchRuns()).toBe(1);

    await fx.clock.advanceBy(fx.settings.get().bilibili.blockedCooldownSec * 1000);
    fx.proc.expect(replay('card-search', searchRun(SINGLE)));
    const retried = fx.addCard(SINGLE);
    await fx.resolve(retried);
    r = fx.row(retried);
    expect(r.cardStatus).toBe('resolved');
  });

  it('searches without a preview hash when the preview cannot be read', async () => {
    const fx = await setup();
    fx.routes[PREVIEW] = { status: 404 };
    fx.proc.expect(replay('card-search-twins', searchRun(TWINS)));
    const id = fx.addCard(TWINS);
    await fx.resolve(id);
    expect(fx.resultOf(id)).toEqual({
      status: 'unresolved',
      reason: 'ambiguous',
      candidates: ['BV1FakeCrdB1', 'BV1FakeCrdB2'],
      distances: {},
    });
  });

  it('never fetches a preview from a Bilibili host', async () => {
    const fx = await setup();
    fx.proc.expect(replay('card-search', searchRun(SINGLE)));
    const id = fx.addCard(SINGLE, { previewUrl: 'https://i0.hdslb.com/bfs/archive/PREVIEW.jpg' });
    await fx.resolve(id);
    expect(fx.hop.urls).toEqual([]);
    expect(fx.row(id).cardStatus).toBe('resolved');
  });

  it.each([
    ['bilibili_off', { capabilities: { bilibiliEnabled: false } }],
    ['no_entity', { entity: 'none' }],
    ['entity_disabled', { entity: 'disabled' }],
    ['ytdlp_unavailable', { probe: 'missing' }],
  ] as const)('skips the card (%s) without a fetch or a run', async (reason, opts) => {
    const fx = await setup(opts);
    const id = fx.addCard(SINGLE);
    await fx.resolve(id);
    const r = fx.row(id);
    expect(r.cardStatus).toBe('skipped');
    expect(r.error).toBe(reason);
    expect(r.cardPreviewUrl).toBeNull();
    expect(r.cardResultJson).toBeNull();
    expect(fx.hop.urls).toEqual([]);
    expect(fx.searchRuns()).toBe(0);
  });

  it('resolves cards one at a time, in arrival order', async () => {
    const fx = await setup();
    await servePreview(fx, await noiseImage(1));
    fx.proc.expect(
      replay('card-search', searchRun(SINGLE)),
      replay('card-search', searchRun('纸箱猫')),
    );
    const a = fx.addCard(SINGLE);
    const b = fx.addCard('纸箱猫');
    fx.cards.enqueueMessage(a);
    fx.cards.enqueueMessage(b);
    // Queuing a message twice does not search its card twice.
    fx.cards.enqueueMessage(a);
    await fx.cards.waitForMessages([a, b], 3_600_000);
    expect(fx.row(a).cardStatus).toBe('resolved');
    expect(fx.row(b).cardStatus).toBe('unresolved');
    expect(fx.searches()).toEqual([`biliwbisearch20:${SINGLE}`, 'biliwbisearch20:纸箱猫']);
  });

  it('stops waiting after the timeout, while the card stays pending', async () => {
    const fx = await setup();
    await servePreview(fx, await noiseImage(1));
    fx.proc.expect({ args: searchRun(SINGLE), hang: true });
    const id = fx.addCard(SINGLE);
    fx.cards.enqueueMessage(id);
    let waited = false;
    const wait = fx.cards.waitForMessages([id], 10_000).then(() => {
      waited = true;
    });
    await until(() => fx.searchRuns() === 1);
    await fx.clock.advanceBy(9_999);
    await flush();
    expect(waited).toBe(false);
    await fx.clock.advanceBy(1);
    await wait;
    expect(fx.row(id).cardStatus).toBe('pending');
    // A message with no queued card is not waited for.
    await fx.cards.waitForMessages([fx.addCard('别的')], 10_000);
  });

  it('stop() aborts the running search and leaves the card pending', async () => {
    const fx = await setup();
    await servePreview(fx, await noiseImage(1));
    fx.proc.expect({ args: searchRun(SINGLE), hang: true });
    const running = fx.addCard(SINGLE);
    const queued = fx.addCard('纸箱猫');
    fx.cards.enqueueMessage(running);
    fx.cards.enqueueMessage(queued);
    const wait = fx.cards.waitForMessages([running, queued], 3_600_000);
    await until(() => fx.searchRuns() === 1);
    await fx.cards.stop();
    await wait;
    expect(fx.proc.calls.at(-1)?.killedBy).toBe('signal');
    for (const id of [running, queued]) {
      expect(fx.row(id).cardStatus).toBe('pending');
      expect(fx.row(id).cardPreviewUrl).toBe(PREVIEW);
    }
    // Nothing is queued after a stop.
    fx.cards.enqueueMessage(queued);
    expect(fx.searchRuns()).toBe(1);
  });

  it('recoverPending requeues recent cards and expires old ones', async () => {
    const fx = await setup();
    await servePreview(fx, await noiseImage(1));
    const maxAgeMs = fx.settings.get().bilibili.cardRecoverMaxAgeSec * 1000;
    const old = fx.addCard('纸箱猫', { createdAt: fx.clock.now() - maxAgeMs });
    const recent = fx.addCard(SINGLE, { createdAt: fx.clock.now() - maxAgeMs + 1 });
    fx.proc.expect(replay('card-search', searchRun(SINGLE)));
    expect(fx.cards.recoverPending(fx.clock.now())).toEqual({ requeued: 1, expired: 1 });
    expect(fx.row(old)).toMatchObject({
      cardStatus: 'failed',
      error: 'expired',
      cardPreviewUrl: null,
    });
    await fx.cards.waitForMessages([recent], 3_600_000);
    expect(fx.row(recent).cardStatus).toBe('resolved');
    expect(fx.searchRuns()).toBe(1);
  });
});

describe('cover matching', () => {
  const limits = imageLimits(DEFAULT_SETTINGS.media);
  const hashOf = async (buf: Buffer) => (await visualSignature(buf, limits)).dhashHex;

  it('puts a cover and its re-encoded preview within cardCoverMaxDistance, other pictures past it', async () => {
    const max = DEFAULT_SETTINGS.bilibili.cardCoverMaxDistance;
    expect(max).toBe(10);
    const cover = await noiseImage(31, { width: 480, height: 300 });
    const coverHash = await hashOf(cover);
    expect(hammingHex(coverHash, await hashOf(cover))).toBe(0);
    expect(hammingHex(coverHash, await hashOf(await reencoded(cover)))).toBeLessThan(max);
    for (const seed of [32, 33, 34]) {
      expect(hammingHex(coverHash, await hashOf(await noiseImage(seed)))).toBeGreaterThan(max);
    }
  });
});

/** Lets fetches, sharp work and promise chains run until cond holds. */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !cond(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(cond()).toBe(true);
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}
