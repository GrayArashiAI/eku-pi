import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newId } from '../../db/ids.js';
import {
  accounts,
  alerts,
  entities,
  mediaDescribeLogs,
  mediaPendingUpdates,
  modelGroups,
  ownerFiles,
  providerModels,
  providers,
  stickerPacks,
  stickers,
  usageLedger,
} from '../../db/schema.js';
import type { RuntimeSettings } from '../../settings/runtime-settings.js';
import {
  createDescribeFixture,
  type DescribeFixture,
  describeStep,
  stepKey,
} from '../../test-harness/describe-fixture.js';
import {
  answerReply,
  defaultOutcome,
  type FakeDescribeCall,
  pictureReply,
  statusError,
} from '../../test-harness/fake-describe.js';
import { fakeVideoBytes } from '../../test-harness/fake-video-tool.js';
import { animatedGif, nearCopy, noiseImage, noiseRaw } from '../../test-harness/media-fixtures.js';
import { nearestDescribed, visualMatchConfig, visualSigOf } from '../visual-match.js';
import { DescribeBlockedError, DescribeResponseError } from './types.js';

const GA = stepKey('ga');
const GB = stepKey('gb');
const GC = stepKey('gc');
const HEAD_GA = 'ga/gemini-describe@default';
const HEAD_GB = 'gb/gemini-describe@default';
const SEC = 1000;

const dirs: string[] = [];
const open: DescribeFixture[] = [];

afterEach(async () => {
  for (const d of open.splice(0)) await d.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup(o: { now?: number } = {}): DescribeFixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-describe-'));
  dirs.push(dir);
  const d = createDescribeFixture({ mediaDir: dir, ...o });
  open.push(d);
  d.useSteps([describeStep('ga'), describeStep('gb')]);
  return d;
}

function configure(
  d: DescribeFixture,
  media: Partial<RuntimeSettings['media']>,
  top: { timeZone?: string } = {},
): void {
  const current = d.settings.get();
  d.settings.override({ ...current, ...top, media: { ...current.media, ...media } });
}

/** Stored pictures by the bytes the describer is sent, so calls can be told apart. */
class Pictures {
  private readonly byData = new Map<string, string>();
  constructor(private readonly d: DescribeFixture) {}

  async add(name: string, bytes: Promise<Buffer> | Buffer): Promise<string> {
    const data = await bytes;
    const id = await this.d.storeMedia(data, 'image');
    this.byData.set(data.toString('base64'), name);
    return id;
  }

  of(call: FakeDescribeCall): string {
    return this.byData.get(call.request.data.toString('base64')) ?? '?';
  }
}

function hevc(tag: string): Buffer {
  return fakeVideoBytes({ durationMs: 5000, width: 640, height: 360, codec: 'hevc', tag });
}

function alertsOf(d: DescribeFixture, code: string) {
  return d.handle.db.select().from(alerts).where(eq(alerts.code, code)).all();
}

function logsOf(d: DescribeFixture, contentId: string) {
  return d.handle.db
    .select()
    .from(mediaDescribeLogs)
    .where(eq(mediaDescribeLogs.contentId, contentId))
    .all();
}

function attemptsOf(row: { attemptsJson: string }): Array<{ step: string; category: unknown }> {
  return (JSON.parse(row.attemptsJson) as Array<{ step: string; category: unknown }>).map(
    ({ step, category }) => ({ step, category }),
  );
}

async function calls(d: DescribeFixture, n: number): Promise<void> {
  await vi.waitFor(() => expect(d.transport.calls).toHaveLength(n), {
    timeout: 5000,
    interval: 5,
  });
}

function sticker(d: DescribeFixture, contentId: string, description: string): void {
  const packId = newId('pack');
  d.handle.db
    .insert(stickerPacks)
    .values({ id: packId, name: '包', createdAt: 0, updatedAt: 0 })
    .run();
  d.handle.db
    .insert(stickers)
    .values({
      id: newId('stk'),
      packId,
      contentId,
      shortCode: 's1',
      description,
      createdAt: 0,
      updatedAt: 0,
    })
    .run();
}

describe('MediaDescriptionService queue', () => {
  it('runs reply demands before judgment before background, FIFO within each', async () => {
    const d = setup();
    configure(d, { describeConcurrency: 1 });
    const pics = new Pictures(d);
    const [p1, p2, p3, p4, p5] = [
      await pics.add('p1', noiseImage(1)),
      await pics.add('p2', noiseImage(2)),
      await pics.add('p3', noiseImage(3)),
      await pics.add('p4', noiseImage(4)),
      await pics.add('p5', noiseImage(5)),
    ];
    d.transport.script(GA, { reply: pictureReply({ description: '第一张' }), delayMs: 1000 });
    d.receive([p1]);
    await calls(d, 1);
    d.receive([p2]);
    const m3 = d.receive([p3]);
    const m4 = d.receive([p4]);
    d.receive([p5]);
    const judged = d.describer.waiter('judgment').waitForDescriptions([m3.id], 10_000);
    const replied = d.describer.waiter('reply').waitForDescriptions([m4.id], 20_000);
    await vi.waitFor(() => expect(d.downloadWaits).toHaveLength(2));
    await new Promise((r) => setImmediate(r));

    await d.clock.advanceBy(1000);
    await d.settle();
    await Promise.all([judged, replied]);

    expect(d.transport.calls.map((c) => pics.of(c))).toEqual(['p1', 'p4', 'p3', 'p2', 'p5']);
    expect(d.transport.maxInFlight).toBe(1);
    expect(logsOf(d, p4)[0]?.demand).toBe('reply');
    expect(logsOf(d, p3)[0]?.demand).toBe('judgment');
    expect(logsOf(d, p2)[0]?.demand).toBe('background');
  });

  it('runs up to describeConcurrency jobs at once', async () => {
    const d = setup();
    configure(d, { describeConcurrency: 2 });
    d.transport.fallback = (req) => ({ ...defaultOutcome(req), delayMs: 1000 });
    const pics = new Pictures(d);
    const ids = [];
    for (let i = 1; i <= 4; i += 1) ids.push(await pics.add(`p${i}`, noiseImage(i)));
    d.receive(ids);

    await calls(d, 2);
    expect(d.transport.inFlight).toBe(2);
    await d.clock.advanceBy(1000);
    await calls(d, 4);
    await d.clock.advanceBy(1000);
    await d.settle();

    expect(d.transport.maxInFlight).toBe(2);
    for (const id of ids) expect(d.items.get(id)?.describeStatus).toBe('ok');
  });

  it('drops a waiting job, and leaves one that runs', async () => {
    const d = setup();
    configure(d, { describeConcurrency: 1 });
    d.transport.fallback = (req) => ({ ...defaultOutcome(req), delayMs: 1000 });
    const pics = new Pictures(d);
    const [running, waiting, last] = [
      await pics.add('running', noiseImage(1)),
      await pics.add('waiting', noiseImage(2)),
      await pics.add('last', noiseImage(3)),
    ];
    d.receive([running, waiting, last]);
    await calls(d, 1);

    expect(d.describer.dropWaiting(running)).toBe(false);
    expect(d.describer.dropWaiting(waiting)).toBe(true);
    expect(d.describer.dropWaiting('0'.repeat(32))).toBe(true);
    await d.clock.advanceBy(1000);
    await calls(d, 2);
    await d.clock.advanceBy(1000);
    await d.settle();

    expect(d.transport.calls.map((c) => pics.of(c))).toEqual(['running', 'last']);
    expect(d.items.get(waiting)?.describeStatus).toBe('none');
  });

  it('keeps videos waiting for their transcodes out of the slots a reply needs', async () => {
    const d = setup();
    configure(d, { describeConcurrency: 1 });
    const release = d.video.hold();
    const v1 = await d.storeMedia(hevc('a'), 'video');
    const v2 = await d.storeMedia(hevc('b'), 'video');
    d.receive([v1]);
    d.receive([v2]);
    const pics = new Pictures(d);
    const p = await pics.add('p', noiseImage(1));
    const m = d.receive([p]);

    await d.describer.waiter('reply').waitForDescriptions([m.id], 20_000);

    expect(d.items.get(p)?.describeStatus).toBe('ok');
    expect(d.transport.calls.map((c) => c.request.form)).toEqual(['image']);
    expect([v1, v2].map((id) => d.items.get(id)?.describeStatus)).toEqual(['none', 'none']);

    release();
    await d.settle();
    const videoCalls = d.transport.calls.filter((c) => c.request.form === 'video');
    expect(videoCalls.map((c) => [c.request.mimeType, c.request.fps, c.request.schema])).toEqual([
      ['video/mp4', 2, 'video'],
      ['video/mp4', 2, 'video'],
    ]);
    expect([v1, v2].map((id) => d.items.get(id)?.autoDescription)).toEqual([
      '视频里有人在说话',
      '视频里有人在说话',
    ]);
  });

  it('sends a direct-eligible video as it is, at videoFps when it is long', async () => {
    const d = setup();
    const v = await d.storeMedia(
      fakeVideoBytes({ durationMs: 45_000, width: 640, height: 360, codec: 'h264' }),
      'video',
    );
    d.receive([v]);
    await d.settle();
    expect(d.video.transcodes).toEqual([]);
    expect(
      d.transport.calls.map((c) => [c.request.form, c.request.mimeType, c.request.fps]),
    ).toEqual([['video', 'video/mp4', 1]]);
    expect(logsOf(d, v)[0]).toMatchObject({ mediaClass: 'video', inputForm: 'video' });
  });
});

describe('MediaDescriptionService owner descriptions and reuse', () => {
  it('never sends stickers, manually described pictures or their near copies', async () => {
    const d = setup();
    const stickerImage = await noiseImage(11);
    const stickerId = await d.storeMedia(stickerImage, 'image');
    sticker(d, stickerId, '比心');
    const stickerCopy = await d.storeMedia(await nearCopy(stickerImage), 'image');
    const own = await d.storeMedia(await noiseImage(12), 'image');
    d.items.setManualDescription(own, '主人写的说明');
    const manualImage = await noiseImage(13);
    const manual = await d.storeMedia(manualImage, 'image');
    d.items.setManualDescription(manual, '另一张的说明');
    const manualCopy = await d.storeMedia(await nearCopy(manualImage), 'image');
    const ids = [stickerId, stickerCopy, own, manualCopy];

    const m = d.receive(ids);
    await d.describer.waiter('reply').waitForDescriptions([m.id], 20_000);
    await d.settle();

    expect(d.transport.calls).toEqual([]);
    expect(d.handle.db.select().from(mediaDescribeLogs).all()).toEqual([]);
    expect(ids.map((id) => d.items.get(id)?.describeStatus)).toEqual([
      'none',
      'none',
      'none',
      'none',
    ]);
  });

  it('copies the description of a near copy without a call, log or cap count', async () => {
    const d = setup();
    const original = await noiseImage(11, { width: 200, height: 160 });
    const p = await d.storeMedia(original, 'image');
    d.receive([p]);
    await d.settle();
    expect(d.transport.calls).toHaveLength(1);

    const copy = await d.storeMedia(await nearCopy(original), 'image');
    d.receive([copy]);
    await d.settle();

    expect(d.transport.calls).toHaveLength(1);
    const [described, copied] = [d.items.get(p), d.items.get(copy)];
    expect(copied).toMatchObject({
      describeStatus: 'ok',
      describedFrom: p,
      autoKind: described?.autoKind,
      autoDescription: described?.autoDescription,
      autoOcrText: described?.autoOcrText,
      describedStep: HEAD_GA,
    });
    expect(logsOf(d, copy)).toEqual([]);
    expect(d.logs.countAutomaticSince(0, 'picture')).toBe(1);
  });

  it('gives a copy the heads tried on its twin, so the copy is described again only when it would be', async () => {
    const d = setup();
    d.transport.script(GA, { error: statusError(503, 'The model is overloaded.') });
    const original = await noiseImage(11, { width: 200, height: 160 });
    const p = await d.storeMedia(original, 'image');
    d.receive([p]);
    await d.settle();
    expect(d.items.get(p)).toMatchObject({ describedStep: HEAD_GB });
    expect(JSON.parse(d.items.get(p)?.describeHeadsJson ?? '')).toEqual([HEAD_GA]);

    const copy = await d.storeMedia(await nearCopy(original), 'image');
    d.receive([copy]);
    await d.settle();
    expect(d.items.get(copy)).toMatchObject({ describedFrom: p, describedStep: HEAD_GB });
    expect(JSON.parse(d.items.get(copy)?.describeHeadsJson ?? '')).toEqual([HEAD_GA]);

    // ga still heads the chain and was tried on the twin, so neither is described again.
    d.receive([p], { created: false });
    d.receive([copy], { created: false });
    await d.settle();
    expect(d.transport.calls.map((c) => c.step)).toEqual([GA, GB]);
  });

  it('does not reuse a description across media kinds', async () => {
    const d = setup();
    const p = await d.storeMedia(await noiseImage(11, { width: 200, height: 160 }), 'image');
    d.receive([p]);
    await d.settle();
    const gif = await d.storeMedia(
      await animatedGif({
        frames: [{ seed: 11 }, { seed: 12 }, { seed: 13 }],
        delays: [100, 100, 100],
        width: 200,
        height: 160,
      }),
      'gif',
    );
    const gifItem = d.items.get(gif);
    const described = d.items.get(p);
    if (!gifItem || !described) throw new Error('items missing');
    // Its first frame matches the picture, so only the kind keeps them apart.
    expect(
      nearestDescribed(
        { contentId: gif, ...visualSigOf(gifItem) },
        [{ contentId: p, text: 'x', createdAt: 0, ...visualSigOf(described) }],
        visualMatchConfig(d.settings.get().media),
      ),
    ).not.toBeNull();

    d.receive([gif]);
    await d.settle();

    expect(
      d.transport.calls.map((c) => [c.request.form, c.request.mimeType, c.request.fps]),
    ).toEqual([
      ['image', 'image/png', null],
      ['animation', 'video/avi', 1],
    ]);
    expect(d.items.get(gif)).toMatchObject({ describeStatus: 'ok', describedFrom: null });
  });
});

describe('MediaDescriptionService chain', () => {
  it('skips steps it cannot ask, alerting once for each across jobs', async () => {
    const d = setup();
    d.useSteps([describeStep('oa'), describeStep('ga')]);
    const pics = new Pictures(d);
    const ids: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const id = await pics.add(`p${i}`, noiseImage(i));
      ids.push(id);
      d.receive([id]);
    }
    await d.settle();

    expect(d.transport.calls.map((c) => c.step)).toEqual([GA, GA, GA]);
    expect(alertsOf(d, 'MODEL_STEP_UNUSABLE').map((a) => JSON.parse(a.detailJson))).toEqual([
      {
        role: 'media_describe',
        providerId: 'oa',
        modelId: 'gemini-describe',
        reason: 'not_media_capable',
      },
    ]);
    for (const id of ids) {
      expect(JSON.parse(d.items.get(id)?.describeHeadsJson ?? '')).toEqual([HEAD_GA]);
    }
  });

  it('asks the model picked for pictures even when its row says that it sees none', async () => {
    const d = setup();
    d.useSteps([describeStep('gn')]);
    const p = await d.storeMedia(await noiseImage(1), 'image');
    d.receive([p]);
    await d.settle();

    expect(d.transport.calls.map((c) => c.step)).toEqual([stepKey('gn')]);
    expect(d.items.get(p)?.describeStatus).toBe('ok');
    expect(alertsOf(d, 'MODEL_STEP_UNUSABLE')).toEqual([]);
  });

  it('describes nothing when there is no step, without an alert for the empty chain', async () => {
    const d = setup();
    d.useSteps([]);
    const p = await d.storeMedia(await noiseImage(1), 'image');
    d.receive([p]);
    await d.settle();
    expect(d.transport.calls).toEqual([]);
    expect(d.items.get(p)?.describeStatus).toBe('none');
    expect(d.handle.db.select().from(alerts).all()).toEqual([]);
  });

  it('falls back past blocked, unparsable, media-less and overloaded replies', async () => {
    const d = setup();
    const pics = new Pictures(d);
    const failures = [
      { error: new DescribeBlockedError('SAFETY') },
      { reply: answerReply('这不是 JSON') },
      { error: new DescribeResponseError('media not received') },
      { error: statusError(503, 'The model is overloaded.') },
    ];
    const categories = ['content_filter', 'unknown', 'unknown', 'transient'];
    for (const [i, failure] of failures.entries()) {
      d.transport.script(GA, failure);
      const p = await pics.add(`p${i}`, noiseImage(i + 1));
      d.receive([p]);
      await d.settle();
      expect(d.items.get(p)).toMatchObject({
        describeStatus: 'ok',
        describedStep: HEAD_GB,
      });
      expect(JSON.parse(d.items.get(p)?.describeHeadsJson ?? '')).toEqual([HEAD_GA]);
      const [log] = logsOf(d, p);
      expect(log).toMatchObject({ outcome: 'ok', providerId: 'gb' });
      expect(attemptsOf(log ?? { attemptsJson: '[]' })).toEqual([
        { step: HEAD_GA, category: categories[i] },
        { step: HEAD_GB, category: null },
      ]);
    }
    // Only the overload cooled ga down; the next picture goes to gb first.
    expect(d.transport.calls.map((c) => c.step)).toEqual([GA, GB, GA, GB, GA, GB, GA, GB]);
    d.receive([await pics.add('after', noiseImage(9))]);
    await d.settle();
    expect(d.transport.calls.at(-1)?.step).toBe(GB);
    expect(d.transport.calls).toHaveLength(9);
    expect(alertsOf(d, 'MEDIA_DESCRIBE_UNAVAILABLE')).toEqual([]);
  });

  it('stops the chain at a timeout and logs it', async () => {
    const d = setup();
    d.transport.script(GA, { hang: true });
    const p = await d.storeMedia(await noiseImage(1), 'image');
    const started = d.clock.now();
    d.receive([p]);
    await calls(d, 1);

    await d.clock.advanceBy(d.settings.get().media.describeImageTimeoutMs);
    await d.settle();

    expect(d.transport.callsOf(GB)).toEqual([]);
    expect(d.transport.calls[0]?.abortedAt).toBe(started + 30_000);
    expect(d.items.get(p)).toMatchObject({
      describeStatus: 'failed',
      describeError: 'describe request timed out after 30000 ms',
      describeFailedAt: started + 30_000,
    });
    const [log] = logsOf(d, p);
    expect(log).toMatchObject({ outcome: 'timeout', providerId: 'ga', durationMs: 30_000 });
    expect(attemptsOf(log ?? { attemptsJson: '[]' })).toEqual([
      { step: HEAD_GA, category: 'timeout' },
    ]);
    expect(d.keyPool.isInCooldown('ga')).toBe(true);
  });

  it('gives a video longer than a picture', async () => {
    const d = setup();
    d.transport.script(GA, { hang: true });
    const v = await d.storeMedia(
      fakeVideoBytes({ durationMs: 5000, width: 640, height: 360, codec: 'h264' }),
      'video',
    );
    const started = d.clock.now();
    d.receive([v]);
    await calls(d, 1);
    await d.clock.advanceBy(30_000);
    expect(d.transport.calls[0]?.abortedAt).toBeNull();
    await d.clock.advanceBy(60_000);
    await d.settle();
    expect(d.transport.calls[0]?.abortedAt).toBe(started + 90_000);
  });

  it('marks a model the provider retired and lets the next step answer', async () => {
    const d = setup();
    d.transport.script(GA, {
      error: statusError(404, 'models/gemini-describe is no longer available to new users.'),
    });
    const p = await d.storeMedia(await noiseImage(1), 'image');
    d.receive([p]);
    await d.settle();

    expect(d.items.get(p)).toMatchObject({ describeStatus: 'ok', describedStep: HEAD_GB });
    expect(alertsOf(d, 'MODEL_DEPRECATED').map((a) => JSON.parse(a.detailJson))).toMatchObject([
      { providerId: 'ga', modelId: 'gemini-describe', status: 404 },
    ]);
    const row = d.handle.db
      .select()
      .from(providerModels)
      .where(eq(providerModels.id, 'pm_ga'))
      .get();
    expect(row?.deprecatedAt).toBe(d.clock.now());

    // Later chains leave the retired step out.
    const q = await d.storeMedia(await noiseImage(2), 'image');
    d.receive([q]);
    await d.settle();
    expect(d.transport.calls.map((c) => c.step)).toEqual([GA, GB, GB]);
    expect(JSON.parse(d.items.get(q)?.describeHeadsJson ?? '')).toEqual([HEAD_GB]);
  });

  it('marks an item failed when every step fails, alerting once per failure streak', async () => {
    const d = setup();
    const bad = { reply: answerReply('不是 JSON') };
    d.transport.script(GA, bad, bad);
    d.transport.script(GB, bad, bad);
    const pics = new Pictures(d);
    const [p1, p2] = [await pics.add('p1', noiseImage(1)), await pics.add('p2', noiseImage(2))];
    d.receive([p1]);
    await d.settle();
    d.receive([p2]);
    await d.settle();

    for (const p of [p1, p2]) {
      expect(d.items.get(p)).toMatchObject({
        describeStatus: 'failed',
        describeError: expect.stringMatching(
          /^All fallback steps failed .*ga\/gemini-describe: describe response invalid: reply is not JSON \| gb\/gemini-describe: /,
        ),
        autoDescription: null,
      });
      expect(JSON.parse(d.items.get(p)?.describeHeadsJson ?? '')).toEqual([HEAD_GA]);
      expect(logsOf(d, p)[0]).toMatchObject({ outcome: 'failed', providerId: 'gb' });
    }
    expect(alertsOf(d, 'MEDIA_DESCRIBE_UNAVAILABLE')).toHaveLength(1);
    expect(alertsOf(d, 'ALL_FALLBACK_STEPS_FAILED')).toEqual([]);

    // A success ends the streak; the next failure starts a new one.
    d.transport.script(GA, { reply: pictureReply({ description: '这次好了' }) });
    d.receive([await pics.add('p3', noiseImage(3))]);
    await d.settle();
    d.transport.script(GA, bad);
    d.transport.script(GB, bad);
    d.receive([await pics.add('p4', noiseImage(4))]);
    await d.settle();
    expect(alertsOf(d, 'MEDIA_DESCRIBE_UNAVAILABLE')).toHaveLength(2);
  });

  it('retries a failed item when it arrives again after describeFailedRetrySec', async () => {
    const d = setup();
    const bad = { reply: answerReply('不是 JSON') };
    d.transport.script(GA, bad);
    d.transport.script(GB, bad);
    const p = await d.storeMedia(await noiseImage(1), 'image');
    d.receive([p]);
    await d.settle();
    expect(d.items.get(p)?.describeStatus).toBe('failed');

    d.receive([p], { created: false });
    await d.settle();
    expect(d.transport.calls).toHaveLength(2);

    await d.clock.advanceBy(d.settings.get().media.describeFailedRetrySec * SEC);
    d.receive([p], { created: false });
    await d.settle();
    expect(d.transport.calls).toHaveLength(3);
    expect(d.items.get(p)).toMatchObject({ describeStatus: 'ok', describeError: null });
  });
});

describe('MediaDescriptionService re-describe', () => {
  it('tries a rotating role from the step it is on, without describing its items again', async () => {
    const d = setup();
    d.handle.db
      .update(modelGroups)
      .set({ roleModesJson: JSON.stringify({ media_describe: 'rotate' }) })
      .run();
    d.transport.script(GA, { error: statusError(503, 'overloaded') });
    const p = await d.storeMedia(await noiseImage(1), 'image');
    d.receive([p]);
    await d.settle();
    expect(d.items.get(p)).toMatchObject({ describeStatus: 'ok', describedStep: HEAD_GB });

    await d.clock.advanceBy(3_600_000);
    const q = await d.storeMedia(await noiseImage(2), 'image');
    d.receive([q]);
    await d.settle();
    expect(d.transport.calls.map((c) => c.step)).toEqual([GA, GB, GB]);

    d.receive([p, q], { created: false });
    await d.settle();
    expect(d.transport.calls).toHaveLength(3);
  });

  it('describes again on arrival with a new head, once per head, keeping text on failure', async () => {
    const d = setup();
    d.useSteps([describeStep('ga')]);
    d.transport.script(GA, { reply: pictureReply({ kind: 'photo', description: 'ga 的描述' }) });
    const p = await d.storeMedia(await noiseImage(1), 'image');
    d.receive([p]);
    await d.settle();
    expect(d.items.get(p)).toMatchObject({ autoDescription: 'ga 的描述', describedStep: HEAD_GA });

    // A new head alone changes nothing until the item is seen again.
    d.useSteps([describeStep('gb'), describeStep('ga')]);
    await d.settle();
    expect(d.transport.calls).toHaveLength(1);

    d.transport.script(GB, { reply: pictureReply({ kind: 'meme', description: 'gb 的描述' }) });
    d.receive([p], { created: false });
    await d.settle();
    expect(d.items.get(p)).toMatchObject({
      autoKind: 'meme',
      autoDescription: 'gb 的描述',
      describedStep: HEAD_GB,
    });
    expect(JSON.parse(d.items.get(p)?.describeHeadsJson ?? '')).toEqual([HEAD_GA, HEAD_GB]);
    expect(logsOf(d, p)).toHaveLength(2);

    d.receive([p], { created: false });
    await d.settle();
    expect(d.transport.calls).toHaveLength(2);

    // A failed re-describe keeps the text it had, and that head is not tried again.
    d.useSteps([describeStep('gc')]);
    d.transport.script(GC, { reply: answerReply('不是 JSON') });
    d.receive([p], { created: false });
    await d.settle();
    expect(d.items.get(p)).toMatchObject({
      describeStatus: 'ok',
      autoDescription: 'gb 的描述',
      describedStep: HEAD_GB,
      describeError: expect.stringContaining('describe response invalid: reply is not JSON'),
    });
    expect(JSON.parse(d.items.get(p)?.describeHeadsJson ?? '')).toEqual([
      HEAD_GA,
      HEAD_GB,
      'gc/gemini-describe@default',
    ]);
    d.receive([p], { created: false });
    await d.settle();
    expect(d.transport.calls).toHaveLength(3);

    // Another thinking level is another head.
    d.useSteps([describeStep('gc', { thinkingLevel: 'high' })]);
    d.receive([p], { created: false });
    await d.settle();
    expect(d.transport.calls.map((c) => [c.step, c.thinkingLevel])).toEqual([
      [GA, null],
      [GB, null],
      [GC, null],
      [GC, 'high'],
    ]);
    expect(d.items.get(p)?.describedStep).toBe('gc/gemini-describe@high');
  });

  it('keeps the text of a step listed before a head that only stands in for it', async () => {
    const d = setup();
    const p = await d.storeMedia(await noiseImage(1), 'image');
    d.receive([p]);
    await d.settle();
    expect(d.items.get(p)).toMatchObject({ autoDescription: '一张image', describedStep: HEAD_GA });
    const setModel = (patch: { deprecatedAt: number | null }) =>
      d.handle.db.update(providerModels).set(patch).where(eq(providerModels.id, 'pm_ga')).run();
    const setProvider = (enabled: boolean) =>
      d.handle.db.update(providers).set({ enabled }).where(eq(providers.id, 'ga')).run();

    // ga's model is retired, then its provider is turned off: gb heads the chain either way.
    setModel({ deprecatedAt: d.clock.now() });
    d.receive([p], { created: false });
    await d.settle();
    setModel({ deprecatedAt: null });
    setProvider(false);
    d.receive([p], { created: false });
    await d.settle();
    expect(d.transport.calls.map((c) => c.step)).toEqual([GA]);
    expect(d.items.get(p)).toMatchObject({
      autoDescription: '一张image',
      describedStep: HEAD_GA,
      describeHeadsJson: JSON.stringify([HEAD_GA]),
    });
    expect(logsOf(d, p)).toHaveLength(1);

    // A head the owner lists first ranks above ga, unusable or not.
    d.useSteps([describeStep('gc'), describeStep('ga'), describeStep('gb')]);
    d.receive([p], { created: false });
    await d.settle();
    expect(d.transport.calls.map((c) => c.step)).toEqual([GA, GC]);
    expect(d.items.get(p)?.describedStep).toBe('gc/gemini-describe@default');
  });
});

describe('MediaDescriptionService automatic count', () => {
  it('counts judgment and background descriptions per class, and none that was asked for', async () => {
    const d = setup();
    const pics = new Pictures(d);
    const [p1, p2, p3] = [
      await pics.add('p1', noiseImage(1)),
      await pics.add('p2', noiseImage(2)),
      await pics.add('p3', noiseImage(3)),
    ];
    const start = d.clock.now();
    d.receive([p1]);
    const m2 = d.receive([p2]);
    await d.describer.waiter('judgment').waitForDescriptions([m2.id], 10_000);
    await d.settle();
    const m3 = d.receive([p3], { created: false });
    await d.describer.waiter('reply').waitForDescriptions([m3.id], 20_000);
    const asked = await d.describer.ask({
      contentId: p3,
      entityId: d.fx.entityId,
      groupId: d.fx.view.groupId,
      question: '这是什么？',
      signal: new AbortController().signal,
    });
    expect(asked.ok).toBe(true);

    expect(
      [p1, p2, p3].map((id) =>
        logsOf(d, id)
          .map((l) => l.demand)
          .sort(),
      ),
    ).toEqual([['background'], ['judgment'], ['inspect', 'reply']]);
    expect(d.logs.countAutomaticSince(start, 'picture')).toBe(2);
    expect(d.logs.countAutomaticSince(start, 'video')).toBe(0);
    expect(d.logs.countAutomaticSince(d.clock.now() + 1, 'picture')).toBe(0);
  });

  it('counts a job a reply joins while its input is read as asked for', async () => {
    const d = setup();
    const pics = new Pictures(d);
    const p1 = await pics.add('p1', noiseImage(1));
    const read = d.files.read.bind(d.files);
    let openRead!: () => void;
    const gate = new Promise<void>((resolve) => {
      openRead = resolve;
    });
    const reads = vi.spyOn(d.files, 'read').mockImplementationOnce(async (file) => {
      await gate;
      return read(file);
    });

    const m1 = d.receive([p1]);
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(1));
    const waiting = d.describer.waiter('reply').waitForDescriptions([m1.id], 20_000);
    // The wait raises the running job once the download wait has resolved.
    await new Promise((resolve) => setImmediate(resolve));
    openRead();
    await waiting;

    expect(logsOf(d, p1)).toMatchObject([{ demand: 'reply', outcome: 'ok' }]);
    expect(d.logs.countAutomaticSince(0, 'picture')).toBe(0);
  });
});

describe('MediaDescriptionService waits', () => {
  it('resolves when the descriptions settle', async () => {
    const d = setup();
    d.transport.script(GA, { reply: pictureReply({ description: '慢慢来' }), delayMs: 2000 });
    const p = await d.storeMedia(await noiseImage(1), 'image');
    const m = d.receive([p]);
    const started = d.clock.now();
    let resolvedAt: number | null = null;
    const waiting = d.describer
      .waiter('judgment')
      .waitForDescriptions([m.id], 10_000)
      .then(() => {
        resolvedAt = d.clock.now();
      });
    await calls(d, 1);
    await d.clock.advanceBy(2000);
    await waiting;

    expect(resolvedAt).toBe(started + 2000);
    expect(d.items.get(p)?.autoDescription).toBe('慢慢来');
    expect(d.downloadWaits).toEqual([{ ids: [m.id], ms: 10_000 }]);
  });

  it('resolves at the deadline while the job goes on', async () => {
    const d = setup();
    d.transport.script(GA, { hang: true });
    const p = await d.storeMedia(await noiseImage(1), 'image');
    const m = d.receive([p]);
    const started = d.clock.now();
    let resolvedAt: number | null = null;
    const waiting = d.describer
      .waiter('reply')
      .waitForDescriptions([m.id], 20_000)
      .then(() => {
        resolvedAt = d.clock.now();
      });
    await calls(d, 1);
    await d.clock.advanceBy(20_000);
    await waiting;

    expect(resolvedAt).toBe(started + 20_000);
    expect(logsOf(d, p)).toMatchObject([{ outcome: 'running' }]);
    await d.clock.advanceBy(10_000);
    await d.settle();
    expect(logsOf(d, p)).toMatchObject([{ outcome: 'timeout' }]);
  });

  it('neither waits for nor raises a re-describe of a picture that has a description', async () => {
    const d = setup();
    configure(d, { describeConcurrency: 1 });
    d.useSteps([describeStep('ga')]);
    const pics = new Pictures(d);
    const p = await pics.add('p', noiseImage(1));
    d.receive([p]);
    await d.settle();
    d.useSteps([describeStep('gb'), describeStep('ga')]);
    // Another picture holds the only slot, so p's re-describe stays queued.
    d.transport.script(GB, { reply: pictureReply({ description: '慢的' }), delayMs: 5000 });
    d.receive([await pics.add('q', noiseImage(2))]);
    await calls(d, 2);
    const m = d.receive([p], { created: false });

    let waited = false;
    void Promise.all([
      d.describer.waiter('judgment').waitForDescriptions([m.id], 10_000),
      d.describer.waiter('reply').waitForDescriptions([m.id], 20_000),
    ]).then(() => {
      waited = true;
    });
    await vi.waitFor(() => expect(waited).toBe(true));
    expect(d.transport.calls).toHaveLength(2);

    await d.clock.advanceBy(5000);
    await d.settle();
    expect(d.transport.calls.map((c) => pics.of(c))).toEqual(['p', 'q', 'p']);
    expect(logsOf(d, p).find((l) => l.providerId === 'gb')).toMatchObject({
      demand: 'background',
      outcome: 'ok',
    });
  });

  it('resolves at once when nothing needs describing', async () => {
    const d = setup();
    const text = d.fx.say(d.member, { at: d.clock.now(), text: '没有图' });
    const p = await d.storeMedia(await noiseImage(1), 'image');
    const m = d.receive([p]);
    await d.settle();
    await d.describer.waiter('reply').waitForDescriptions([text.id, m.id], 20_000);
    expect(d.transport.calls).toHaveLength(1);
  });
});

describe('MediaDescriptionService stop and recovery', () => {
  it('ends a running log as interrupted on stop and describes the item again after recovery', async () => {
    const d = setup();
    d.transport.script(GA, { hang: true });
    const p = await d.storeMedia(await noiseImage(1), 'image');
    d.receive([p]);
    await calls(d, 1);

    await d.describer.stop();

    expect(logsOf(d, p).map((l) => l.outcome)).toEqual(['interrupted']);
    expect(d.items.get(p)?.describeStatus).toBe('none');
    expect(d.keyPool.isInCooldown('ga')).toBe(false);

    const recovered = d.restart().recover(d.clock.now());
    expect(recovered).toEqual({ requeued: 1 });
    await d.settle();
    expect(d.items.get(p)?.describeStatus).toBe('ok');
    expect(
      logsOf(d, p)
        .map((l) => l.outcome)
        .sort(),
    ).toEqual(['interrupted', 'ok']);
  });

  it('marks logs a crash left running as interrupted', async () => {
    const d = setup();
    const p = await d.storeMedia(await noiseImage(1), 'image');
    const id = d.logs.start({
      contentId: p,
      demand: 'background',
      mediaClass: 'picture',
      inputForm: 'image',
      question: null,
      createdAt: d.clock.now(),
    });
    expect(d.logs.markInterrupted()).toBe(1);
    expect(logsOf(d, p)).toMatchObject([{ id, outcome: 'interrupted' }]);
    expect(d.logs.countAutomaticSince(0, 'picture')).toBe(1);
  });

  it('requeues only recent undescribed items', async () => {
    const d = setup();
    const old = await d.storeMedia(await noiseImage(1), 'image');
    d.fx.say(d.member, { at: d.clock.now(), media: [{ kind: 'image', contentId: old }] });
    await d.clock.advanceBy(2 * 3600 * SEC);
    const recent = await d.storeMedia(await noiseImage(2), 'image');
    d.fx.say(d.member, { at: d.clock.now(), media: [{ kind: 'image', contentId: recent }] });

    expect(d.describer.recover(d.clock.now())).toEqual({ requeued: 1 });
    await d.settle();
    expect([old, recent].map((id) => d.items.get(id)?.describeStatus)).toEqual(['none', 'ok']);
  });

  it('queues an item left unanalysed only once its analysis has run', async () => {
    const d = setup();
    d.video.isAvailable = false;
    const v = await d.storeMedia(hevc('waited'), 'video');
    d.receive([v]);
    expect(d.items.get(v)).toMatchObject({ analyzedAt: null, analysisError: 'ffmpeg_missing' });
    expect(d.describer.recover(d.clock.now())).toEqual({ requeued: 0 });
    await d.settle();
    expect(logsOf(d, v)).toEqual([]);

    d.video.isAvailable = true;
    expect(await d.analyzer.recoverVideos()).toBe(1);
    expect(d.describer.recover(d.clock.now())).toEqual({ requeued: 1 });
    await d.settle();
    expect(d.video.transcodes).toHaveLength(1);
    expect(d.items.get(v)).toMatchObject({
      describeStatus: 'ok',
      autoDescription: '视频里有人在说话',
    });
    expect(logsOf(d, v)).toMatchObject([{ demand: 'background', inputForm: 'video' }]);
  });

  it('requeues pending updates with their recorded demand', async () => {
    const d = setup();
    const pics = new Pictures(d);
    const background = await pics.add('background', noiseImage(2));
    const reply = await pics.add('reply', noiseImage(3));
    for (const [contentId, demand] of [
      [background, 'background'],
      [reply, 'reply'],
    ] as const) {
      const row = d.fx.say(d.member, { at: d.clock.now(), media: [{ kind: 'image', contentId }] });
      d.handle.db
        .insert(mediaPendingUpdates)
        .values({
          entityId: d.fx.entityId,
          messageId: row.id,
          contentId,
          demand,
          createdAt: d.clock.now(),
        })
        .run();
    }
    await d.describer.stop();

    expect(d.restart().recover(d.clock.now())).toEqual({ requeued: 2 });
    await d.settle();

    expect(logsOf(d, background)).toMatchObject([{ demand: 'background', outcome: 'ok' }]);
    expect(logsOf(d, reply)).toMatchObject([{ demand: 'reply', outcome: 'ok' }]);
  });
});

describe('MediaDescriptionService disabled entities', () => {
  function setEnabled(d: DescribeFixture, entityId: string, enabled: boolean): void {
    d.handle.db.update(entities).set({ enabled }).where(eq(entities.id, entityId)).run();
  }

  /** A second, enabled entity that sees the fixture's group through another account. */
  function secondEntity(d: DescribeFixture): { accountId: string; entityId: string } {
    const now = d.clock.now();
    const accountId = newId('acc');
    d.handle.db
      .insert(accounts)
      .values({
        id: accountId,
        platform: 'mock',
        name: 'bot2',
        credentialsEnc: 'x',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const base = d.fx.entity();
    const entityId = newId('ent');
    d.handle.db
      .insert(entities)
      .values({
        id: entityId,
        accountId,
        groupId: base.groupId,
        personaId: base.personaId,
        modelGroupId: base.modelGroupId,
        chatType: 'group',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return { accountId, entityId };
  }

  it('describes nothing a disabled chat receives, waits for or left pending', async () => {
    const d = setup();
    setEnabled(d, d.fx.entityId, false);
    const p = await d.storeMedia(await noiseImage(1), 'image');
    const m = d.receive([p]);
    await d.describer.waiter('judgment').waitForDescriptions([m.id], 10_000);
    d.handle.db
      .insert(mediaPendingUpdates)
      .values({
        entityId: d.fx.entityId,
        messageId: m.id,
        contentId: p,
        demand: 'reply',
        createdAt: d.clock.now(),
      })
      .run();
    expect(d.describer.recover(d.clock.now())).toEqual({ requeued: 0 });
    await d.settle();
    expect(d.transport.calls).toEqual([]);
    expect(logsOf(d, p)).toEqual([]);

    setEnabled(d, d.fx.entityId, true);
    expect(d.describer.recover(d.clock.now())).toEqual({ requeued: 1 });
    await d.settle();
    expect(logsOf(d, p)).toMatchObject([{ demand: 'reply', outcome: 'ok' }]);
  });

  it('recovers an item with the newest enabled entity that received it', async () => {
    const d = setup();
    const other = secondEntity(d);
    const p = await d.storeMedia(await noiseImage(1), 'image');
    const at = d.clock.now();
    d.fx.messages.insertMessage(
      {
        id: newId('msg'),
        groupId: d.fx.view.groupId,
        accountId: other.accountId,
        userId: d.member,
        direction: 'in',
        normalizedContent: '',
        createdAt: at,
      },
      [{ ordinal: 0, kind: 'image', status: 'ok', contentId: p, label: null, updatedAt: at }],
    );
    d.fx.say(d.member, { at: at + 1000, media: [{ kind: 'image', contentId: p }] });
    setEnabled(d, d.fx.entityId, false);

    expect(d.describer.recover(d.clock.now())).toEqual({ requeued: 1 });
    await d.settle();
    expect(logsOf(d, p)).toMatchObject([{ outcome: 'ok' }]);
    expect(d.handle.db.select().from(usageLedger).all()).toMatchObject([
      { role: 'media_describe', entityId: other.entityId },
    ]);
  });
});

describe('MediaDescriptionService owner requests', () => {
  it('describes an item again when the owner asks, within its retry interval', async () => {
    const d = setup();
    const bad = { reply: answerReply('不是 JSON') };
    d.transport.script(GA, bad);
    d.transport.script(GB, bad);
    const p = await d.storeMedia(await noiseImage(1), 'image');
    d.receive([p]);
    await d.settle();
    expect(d.items.get(p)?.describeStatus).toBe('failed');

    expect(d.describer.describeAgain(p)).toBe('queued');
    expect(d.describer.describeAgain(p)).toBe('queued');
    await d.settle();
    expect(d.transport.calls.map((c) => c.step)).toEqual([GA, GB, GA]);
    expect(d.items.get(p)).toMatchObject({ describeStatus: 'ok', describeError: null });
    expect(logsOf(d, p).map((l) => l.demand)).toEqual(['background', 'background']);
    expect(d.describer.describeAgain(p)).toBe('described');
  });

  it('says why it cannot describe an item', async () => {
    const d = setup();
    const owned = await d.storeMedia(await noiseImage(1), 'image');
    d.items.setManualDescription(owned, '主人写的说明');
    const gone = await d.storeMedia(await noiseImage(2), 'image');
    await d.files.dropFile(gone);
    const unseen = await d.storeMedia(await noiseImage(3), 'image');
    const seen = await d.storeMedia(await noiseImage(4), 'image');
    d.fx.say(d.member, { at: d.clock.now(), media: [{ kind: 'image', contentId: seen }] });

    expect(d.describer.describeAgain(owned)).toBe('described');
    expect(d.describer.describeAgain(gone)).toBe('unavailable');
    expect(d.describer.describeAgain(unseen)).toBe('no_entity');
    d.useSteps([]);
    // The owner sent it to her, which is as good as a message with it.
    d.handle.db
      .insert(ownerFiles)
      .values({ entityId: d.fx.entityId, path: 'a.png', sentAt: 1, contentId: unseen })
      .run();
    expect(d.describer.describeAgain(unseen)).toBe('no_model');
    expect(d.describer.describeAgain(seen)).toBe('no_model');
    d.handle.db
      .update(entities)
      .set({ enabled: false })
      .where(eq(entities.id, d.fx.entityId))
      .run();
    expect(d.describer.describeAgain(seen)).toBe('no_entity');
    await d.settle();
    expect(d.transport.calls).toEqual([]);
  });
});

describe('MediaDescriptionService still pictures', () => {
  it('sends a still over describeInlineMaxBytes as a JPEG view at describeImageLongSide', async () => {
    const d = setup();
    configure(d, { describeInlineMaxBytes: 1_000_000, describeImageLongSide: 512 });
    const pics = new Pictures(d);
    // Stored without compression, so it is over the limit at a small size.
    const large = await sharp(await noiseRaw(1, 800, 600), {
      raw: { width: 800, height: 600, channels: 3 },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();
    expect(large.length).toBeGreaterThan(1_000_000);
    const largeId = await pics.add('large', large);
    d.receive([largeId]);
    d.receive([await pics.add('small', noiseImage(2))]);
    await d.settle();

    expect(d.transport.calls).toHaveLength(2);
    // The view's bytes are not the stored ones, so only the small picture is found by its bytes.
    const small = d.transport.calls.find((c) => pics.of(c) === 'small');
    const view = d.transport.calls.find((c) => pics.of(c) !== 'small');
    expect(small?.request).toMatchObject({ form: 'image', mimeType: 'image/png' });
    expect(view?.request).toMatchObject({ form: 'image', mimeType: 'image/jpeg', fps: null });
    const meta = await sharp(view?.request.data).metadata();
    expect([meta.format, Math.max(meta.width ?? 0, meta.height ?? 0)]).toEqual(['jpeg', 512]);
    expect(logsOf(d, largeId)).toMatchObject([{ inputForm: 'image', outcome: 'ok' }]);
  });

  it('sends a still GIF and a GIF of fewer than animMinFrames frames as a JPEG view', async () => {
    const d = setup();
    const still = await d.storeMedia(
      await animatedGif({ frames: [{ seed: 1 }], delays: [100], width: 200, height: 160 }),
      'gif',
    );
    const twoFrames = await d.storeMedia(
      await animatedGif({
        frames: [{ seed: 2 }, { seed: 3 }],
        delays: [100, 100],
        width: 200,
        height: 160,
      }),
      'gif',
    );
    expect([still, twoFrames].map((id) => d.items.get(id)?.mimeType)).toEqual([
      'image/gif',
      'image/gif',
    ]);
    expect(d.items.get(twoFrames)).toMatchObject({ mediaKind: 'gif', frameCount: 2 });
    d.receive([still]);
    await d.settle();
    d.receive([twoFrames]);
    await d.settle();

    expect(
      d.transport.calls.map((c) => [c.request.form, c.request.mimeType, c.request.fps]),
    ).toEqual([
      ['image', 'image/jpeg', null],
      ['image', 'image/jpeg', null],
    ]);
    for (const call of d.transport.calls) {
      const meta = await sharp(call.request.data).metadata();
      expect([meta.format, meta.pages ?? 1, meta.width]).toEqual(['jpeg', 1, 200]);
    }
    expect(logsOf(d, twoFrames)).toMatchObject([{ inputForm: 'image', outcome: 'ok' }]);
  });

  it('drops a still it cannot decode without a call or a log', async () => {
    const d = setup();
    const p = await d.storeMedia(
      await animatedGif({ frames: [{ seed: 4 }], delays: [100], width: 200, height: 160 }),
      'gif',
    );
    const file = d.files.locate(p, 'original');
    if (file === null) throw new Error('stored file missing');
    // The file is damaged after its analysis.
    fs.writeFileSync(file.absPath, Buffer.from('GIF89a damaged'));
    d.receive([p]);
    await d.settle();

    expect(d.items.get(p)?.describeStatus).toBe('none');
    // A question about it reads as a file that cannot be opened.
    expect(
      await d.describer.ask({
        contentId: p,
        entityId: d.fx.entityId,
        groupId: d.fx.view.groupId,
        question: '这是什么？',
        signal: new AbortController().signal,
      }),
    ).toEqual({ ok: false, reason: 'unsupported' });
    expect(d.transport.calls).toEqual([]);
    expect(logsOf(d, p)).toEqual([]);
  });
});

describe('MediaDescriptionService.ask', () => {
  function ask(d: DescribeFixture, contentId: string, signal = new AbortController().signal) {
    return d.describer.ask({
      contentId,
      entityId: d.fx.entityId,
      groupId: d.fx.view.groupId,
      question: '图里的猫是什么颜色？',
      signal,
    });
  }

  it('answers in plain text, logs the question and stores nothing on the item', async () => {
    const d = setup();
    d.transport.script(GA, { reply: answerReply('是一只橘猫。\n') });
    const p = await d.storeMedia(await noiseImage(1), 'image');

    expect(await ask(d, p)).toEqual({ ok: true, answer: '是一只橘猫。' });

    const [call] = d.transport.calls;
    expect(call?.request).toMatchObject({ form: 'image', schema: null, fps: null });
    expect(call?.request.prompt).toContain('图里的猫是什么颜色？');
    expect(logsOf(d, p)).toMatchObject([
      {
        demand: 'inspect',
        question: '图里的猫是什么颜色？',
        answer: '是一只橘猫。',
        outcome: 'ok',
      },
    ]);
    expect(d.items.get(p)).toMatchObject({ describeStatus: 'none', autoDescription: null });
  });

  it('gives the owner note to the model', async () => {
    const d = setup();
    const p = await d.storeMedia(await noiseImage(1), 'image');
    d.items.setManualDescription(p, '这是我家的猫');
    await ask(d, p);
    expect(d.transport.calls[0]?.request.prompt).toContain('主人对它的说明：「这是我家的猫」。');
  });

  it('reports what it cannot ask about', async () => {
    const d = setup();
    expect(await ask(d, '0'.repeat(32))).toEqual({ ok: false, reason: 'evicted' });
    const p = await d.storeMedia(await noiseImage(1), 'image');
    await d.files.dropFile(p);
    expect(await ask(d, p)).toEqual({ ok: false, reason: 'evicted' });
    const q = await d.storeMedia(await noiseImage(2), 'image');
    d.useSteps([describeStep('oa')]);
    expect(await ask(d, q)).toEqual({ ok: false, reason: 'unavailable' });
    expect(d.transport.calls).toEqual([]);
  });

  it('returns processing when the transcode outlasts the deadline', async () => {
    const d = setup();
    const release = d.video.hold();
    const v = await d.storeMedia(hevc('slow'), 'video');
    d.receive([v]);
    const started = d.clock.now();
    let answeredAt: number | null = null;
    const asking = ask(d, v).then((r) => {
      answeredAt = d.clock.now();
      return r;
    });
    await vi.waitFor(() => expect(d.video.transcodes).toHaveLength(1));
    await d.clock.advanceBy(60_000);

    expect(await asking).toEqual({ ok: false, reason: 'processing' });
    expect(answeredAt).toBe(started + 60_000);
    expect(d.transport.calls).toEqual([]);
    expect(logsOf(d, v)).toEqual([]);
    release();
    await d.settle();
    expect(d.items.get(v)?.describeStatus).toBe('ok');
  });

  it('does not start a failed transcode again within the retry interval', async () => {
    const d = setup();
    d.video.transcodeError = new Error('Conversion failed!');
    const v = await d.storeMedia(hevc('broken'), 'video');
    d.receive([v]);
    await d.settle();
    expect(d.items.get(v)).toMatchObject({
      describeStatus: 'failed',
      describeError: 'transcode_failed: Conversion failed!',
    });
    expect(d.video.transcodes).toHaveLength(1);

    expect(await ask(d, v)).toEqual({ ok: false, reason: 'unsupported' });
    await d.settle();
    expect(d.video.transcodes).toHaveLength(1);
    expect(d.transport.calls).toEqual([]);

    d.video.transcodeError = null;
    await d.clock.advanceBy(d.settings.get().media.describeFailedRetrySec * SEC);
    expect(await ask(d, v)).toEqual({ ok: true, answer: '看得清：是一只猫。' });
    expect(d.video.transcodes).toHaveLength(2);
    expect(d.transport.calls.map((c) => c.request.form)).toEqual(['video']);
  });

  it('says a video not analysed yet is still being processed', async () => {
    const d = setup();
    // Without ffmpeg the analysis waits for a later start.
    d.video.isAvailable = false;
    const v = await d.storeMedia(
      fakeVideoBytes({ durationMs: 5000, width: 640, height: 360, codec: 'h264', tag: 'later' }),
      'video',
    );
    expect(d.items.get(v)).toMatchObject({ analyzedAt: null, videoCodec: null });
    expect(await ask(d, v)).toEqual({ ok: false, reason: 'processing' });
    expect(d.transport.calls).toEqual([]);
  });

  it('answers timeout when reading the input outlasts the deadline', async () => {
    const d = setup();
    const p = await d.storeMedia(await noiseImage(1), 'image');
    let finishRead!: () => void;
    const reading = new Promise<void>((resolve) => {
      finishRead = resolve;
    });
    const read = d.files.read.bind(d.files);
    const slowRead = vi.spyOn(d.files, 'read').mockImplementationOnce(async (file) => {
      await reading;
      return read(file);
    });
    const started = d.clock.now();
    let answeredAt: number | null = null;
    const asking = ask(d, p).then((r) => {
      answeredAt = d.clock.now();
      return r;
    });
    await vi.waitFor(() => expect(slowRead).toHaveBeenCalledTimes(1));
    await d.clock.advanceBy(60_000);

    await vi.waitFor(() => expect(answeredAt).toBe(started + 60_000));
    expect(await asking).toEqual({ ok: false, reason: 'timeout' });
    finishRead();
    await d.settle();
    expect(d.transport.calls).toEqual([]);
  });

  it('gives later steps only the time left before the one deadline', async () => {
    const d = setup();
    d.transport.script(GA, {
      error: new DescribeResponseError('media not received'),
      delayMs: 50_000,
    });
    d.transport.script(GB, { hang: true });
    const p = await d.storeMedia(await noiseImage(1), 'image');
    const started = d.clock.now();
    let answeredAt: number | null = null;
    const asking = ask(d, p).then((r) => {
      answeredAt = d.clock.now();
      return r;
    });
    await calls(d, 1);
    await d.clock.advanceBy(50_000);
    await calls(d, 2);
    await d.clock.advanceBy(10_000);

    expect(await asking).toEqual({ ok: false, reason: 'timeout' });
    expect(answeredAt).toBe(started + 60_000);
    expect(d.transport.callsOf(GB)[0]).toMatchObject({
      at: started + 50_000,
      abortedAt: started + 60_000,
    });
    const [log] = logsOf(d, p);
    expect(log).toMatchObject({
      demand: 'inspect',
      outcome: 'timeout',
      providerId: 'gb',
      durationMs: 60_000,
    });
    expect(attemptsOf(log ?? { attemptsJson: '[]' })).toEqual([
      { step: HEAD_GA, category: 'unknown' },
      { step: HEAD_GB, category: null },
    ]);
    // The deadline is the question's, not a fault of the step it cut short.
    expect(d.keyPool.isInCooldown('gb')).toBe(false);
  });

  it('rethrows the tool abort', async () => {
    const d = setup();
    d.transport.script(GA, { hang: true });
    const p = await d.storeMedia(await noiseImage(1), 'image');
    const controller = new AbortController();
    const asking = ask(d, p, controller.signal);
    await calls(d, 1);
    controller.abort(new Error('turn aborted'));
    await expect(asking).rejects.toThrow('turn aborted');
    expect(logsOf(d, p)[0]?.outcome).toBe('interrupted');
  });
});
