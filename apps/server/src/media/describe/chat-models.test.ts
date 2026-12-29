import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelFallbackStep } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { alerts, mediaDescribeLogs, providerModels } from '../../db/schema.js';
import {
  createDescribeFixture,
  type DescribeFixture,
  describeStep,
  stepKey,
} from '../../test-harness/describe-fixture.js';
import {
  answerReply,
  FakeDescribeTransport,
  linesReply,
  pictureReply,
  statusError,
} from '../../test-harness/fake-describe.js';
import { fakeVideoBytes } from '../../test-harness/fake-video-tool.js';
import { animatedGif, noiseFrames, noiseImage } from '../../test-harness/media-fixtures.js';

const GA = stepKey('ga');
const OA = stepKey('oa');
const HEAD_OA = 'oa/gemini-describe@default';

const dirs: string[] = [];
const open: DescribeFixture[] = [];

afterEach(async () => {
  for (const d of open.splice(0)) await d.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** The describer with a Google transport and one for chat models, which take still pictures. */
function setup(roles: { main?: ModelFallbackStep[]; media_describe?: ModelFallbackStep[] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-describe-chat-'));
  dirs.push(dir);
  let google: FakeDescribeTransport | undefined;
  let chat: FakeDescribeTransport | undefined;
  const d = createDescribeFixture({
    mediaDir: dir,
    transports: (clock) => {
      google = new FakeDescribeTransport(clock);
      chat = new FakeDescribeTransport(clock, { kind: 'openai_compat', takes: 'stills' });
      return [google, chat];
    },
  });
  open.push(d);
  if (!google || !chat) throw new Error('The fixture asked for no transports');
  d.useRoles(roles);
  return { d, google, chat };
}

function ask(d: DescribeFixture, contentId: string) {
  return d.describer.ask({
    contentId,
    entityId: d.fx.entityId,
    groupId: d.fx.view.groupId,
    question: '他在做什么？',
    signal: new AbortController().signal,
  });
}

function logsOf(d: DescribeFixture, contentId: string) {
  return d.handle.db
    .select()
    .from(mediaDescribeLogs)
    .where(eq(mediaDescribeLogs.contentId, contentId))
    .all();
}

async function received(d: DescribeFixture, bytes: Buffer, kind: 'image' | 'gif' | 'video') {
  const id = await d.storeMedia(bytes, kind);
  d.receive([id]);
  await d.settle();
  return id;
}

const clip = (tag: string) =>
  fakeVideoBytes({ durationMs: 24_000, width: 640, height: 360, codec: 'h264', tag });

describe('a chat model that describes', () => {
  it('gets a picture as a JPEG and answers in lines', async () => {
    const { d, chat } = setup({ media_describe: [describeStep('oa')] });
    chat.script(OA, {
      reply: linesReply({ kind: 'meme', description: '一只猫瞪大了眼睛', text: '什么？' }),
    });
    const p = await received(d, await noiseImage(1), 'image');

    const [call] = chat.calls;
    expect(call?.request).toMatchObject({
      form: 'image',
      mimeType: 'image/jpeg',
      schema: null,
      fps: null,
      sessionId: `media_describe:${d.fx.entityId}`,
    });
    expect((await sharp(call?.request.data).metadata()).format).toBe('jpeg');
    expect(d.items.get(p)).toMatchObject({
      describeStatus: 'ok',
      autoKind: 'meme',
      autoDescription: '一只猫瞪大了眼睛',
      autoOcrText: '什么？',
      describedStep: HEAD_OA,
    });
  });

  it('gets the frames of an animation on one picture', async () => {
    const { d, chat } = setup({ media_describe: [describeStep('oa')] });
    const g = await received(d, await animatedGif(noiseFrames(6)), 'gif');
    const [call] = chat.calls;
    const rendition = await d.files.animationRenditions(g, { create: false });
    expect(call?.request).toMatchObject({ form: 'animation_sheet', mimeType: 'image/jpeg' });
    expect(call?.request.prompt).toContain(`${rendition?.frames} 帧`);
    expect(d.items.get(g)?.describeStatus).toBe('ok');
    expect(logsOf(d, g)[0]).toMatchObject({
      mediaClass: 'picture',
      inputForm: 'animation_sheet',
    });
  });

  it('gets frames of the whole video on one picture', async () => {
    const { d, chat } = setup({ media_describe: [describeStep('oa')] });
    chat.script(OA, { reply: linesReply({ description: '有人在做饭', text: '第一步' }) });
    const v = await received(d, clip('cook'), 'video');
    expect(d.video.frameSheets.map((s) => s.opts)).toMatchObject([
      { durationMs: 24_000, across: 4, down: 3 },
    ]);
    expect(chat.calls[0]?.request).toMatchObject({ form: 'video_sheet', mimeType: 'image/jpeg' });
    expect(chat.calls[0]?.request.data.toString()).toBe('EKU-FAKE-SHEET cook');
    expect(chat.calls[0]?.request.prompt).toContain('12 帧');
    expect(d.items.get(v)).toMatchObject({ autoDescription: '有人在做饭', autoOcrText: '第一步' });
  });

  it('answers a question about a video from its frames', async () => {
    const { d, chat } = setup({ media_describe: [describeStep('oa')] });
    const v = await d.storeMedia(clip('cook'), 'video');
    chat.script(OA, { reply: answerReply('在切菜。') });
    expect(await ask(d, v)).toEqual({ ok: true, answer: '在切菜。' });
    expect(chat.calls[0]?.request.prompt).toContain('问题：他在做什么？');
  });

  it('stands in for a Google model with its own form of the same media, and the other way', async () => {
    const { d, google, chat } = setup({ media_describe: [describeStep('ga'), describeStep('oa')] });
    google.script(GA, { error: statusError(503, 'overloaded') });
    await received(d, clip('a'), 'video');
    expect(google.calls.map((c) => c.request.form)).toEqual(['video']);
    expect(chat.calls.map((c) => c.request.form)).toEqual(['video_sheet']);

    d.useRoles({ media_describe: [describeStep('oa'), describeStep('gb')] });
    chat.script(OA, { reply: answerReply('看不出来') });
    const v = await received(d, clip('b'), 'video');
    expect(google.calls.at(-1)?.request).toMatchObject({ form: 'video', schema: 'video' });
    expect(d.items.get(v)?.describedStep).toBe('gb/gemini-describe@default');
    expect(logsOf(d, v)[0]).toMatchObject({ providerId: 'gb', inputForm: 'video' });
  });

  it('leaves a video to the next model when ffmpeg cannot take its frames', async () => {
    const { d, google, chat } = setup({ media_describe: [describeStep('oa'), describeStep('ga')] });
    d.video.frameSheetError = new Error('no frames');
    const v = await received(d, clip('a'), 'video');
    expect(chat.calls).toEqual([]);
    expect(google.calls.map((c) => c.request.form)).toEqual(['video']);
    expect(d.items.get(v)?.describeStatus).toBe('ok');
    expect(d.keyPool.isInCooldown('oa')).toBe(false);
  });

  it('fails a video without frames when nobody else can look, and waits before the next try', async () => {
    const { d, chat } = setup({ media_describe: [describeStep('oa')] });
    d.video.frameSheetError = new Error('no frames');
    const v = await received(d, clip('a'), 'video');
    expect(chat.calls).toEqual([]);
    expect(d.items.get(v)).toMatchObject({
      describeStatus: 'failed',
      describeError: expect.stringContaining('the media cannot be read for it'),
    });
    expect(logsOf(d, v)).toMatchObject([{ outcome: 'failed', inputForm: 'video_sheet' }]);
    expect(d.keyPool.isInCooldown('oa')).toBe(false);

    d.video.frameSheetError = null;
    d.receive([v], { created: false });
    await d.settle();
    expect(d.video.frameSheets).toHaveLength(1);

    await d.clock.advanceBy(d.settings.get().media.describeFailedRetrySec * 1000);
    d.receive([v], { created: false });
    await d.settle();
    expect(d.video.frameSheets).toHaveLength(2);
    expect(d.items.get(v)?.describeStatus).toBe('ok');
  });

  it('leaves a video as it was when stopped while its frames are taken', async () => {
    const { d, chat } = setup({ media_describe: [describeStep('oa')] });
    const v = await d.storeMedia(clip('a'), 'video');
    let begun = false;
    d.video.frameSheet = (_input, _opts, signal) =>
      new Promise((_resolve, reject) => {
        begun = true;
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    d.receive([v]);
    await vi.waitFor(() => expect(begun).toBe(true));
    await d.describer.stop();
    expect(chat.calls).toEqual([]);
    expect(d.items.get(v)?.describeStatus).toBe('none');
    expect(logsOf(d, v)).toEqual([]);
  });
});

describe('the main model without a model for pictures', () => {
  it('describes, with little thinking, and answers questions', async () => {
    const { d, chat } = setup({ main: [describeStep('oa', { thinkingLevel: 'high' })] });
    expect(d.describer.isAvailable(d.fx.entity().modelGroupId)).toBe(true);
    const p = await received(d, await noiseImage(1), 'image');
    expect(chat.calls.map((c) => c.thinkingLevel)).toEqual(['low']);
    expect(d.items.get(p)?.describeStatus).toBe('ok');
    expect(await ask(d, p)).toMatchObject({ ok: true });
  });

  it('is asked only when its model sees, whatever its step says about pictures', async () => {
    const { d, google, chat } = setup({
      main: [describeStep('gn'), describeStep('oa', { visionMode: 'disabled' })],
    });
    await received(d, await noiseImage(1), 'image');
    expect(google.calls).toEqual([]);
    expect(chat.calls.map((c) => c.step)).toEqual([OA]);
    // A chat model that cannot see is no mistake.
    expect(d.handle.db.select().from(alerts).all()).toEqual([]);

    d.handle.db
      .update(providerModels)
      .set({ visionMode: 'disabled' })
      .where(eq(providerModels.providerId, 'oa'))
      .run();
    expect(d.describer.isAvailable(d.fx.entity().modelGroupId)).toBe(false);
  });

  it('stands in for listed models none of which can be used', async () => {
    const { d, chat } = setup({
      main: [describeStep('oa')],
      media_describe: [{ providerId: 'ga', modelId: 'gone' }],
    });
    await received(d, await noiseImage(1), 'image');
    expect(chat.calls.map((c) => c.step)).toEqual([OA]);
  });

  it('is not asked while a listed model can be, even when that one fails', async () => {
    const { d, google, chat } = setup({
      main: [describeStep('oa')],
      media_describe: [describeStep('ga')],
    });
    google.script(GA, { reply: answerReply('不是 JSON') });
    const p = await received(d, await noiseImage(1), 'image');
    expect(chat.calls).toEqual([]);
    expect(d.items.get(p)?.describeStatus).toBe('failed');
  });

  it('describes nothing again that has a description', async () => {
    const { d, google, chat } = setup({ media_describe: [describeStep('ga')] });
    google.script(GA, { reply: pictureReply({ description: '谷歌写的' }) });
    const p = await received(d, await noiseImage(1), 'image');

    d.useRoles({ main: [describeStep('oa')] });
    d.receive([p], { created: false });
    await d.settle();
    expect(chat.calls).toEqual([]);
    expect(d.items.get(p)?.autoDescription).toBe('谷歌写的');
  });

  it('keeps its service for the chat when a picture takes too long', async () => {
    const { d, chat } = setup({ main: [describeStep('oa')] });
    chat.script(OA, { hang: true });
    const p = await d.storeMedia(await noiseImage(1), 'image');
    d.receive([p]);
    await vi.waitFor(() => expect(chat.calls).toHaveLength(1));
    await d.clock.advanceBy(d.settings.get().media.describeImageTimeoutMs);
    await d.settle();
    expect(d.items.get(p)?.describeStatus).toBe('failed');
    expect(logsOf(d, p)[0]).toMatchObject({ outcome: 'timeout', providerId: 'oa' });
    expect(d.keyPool.isInCooldown('oa')).toBe(false);
  });
});
