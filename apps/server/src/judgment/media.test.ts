import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MessageRow } from '../db/messages.js';
import {
  createDescribeFixture,
  type DescribeFixture,
  describeStep,
  stepKey,
} from '../test-harness/describe-fixture.js';
import {
  createFakeDecisionClient,
  type FakeDecisionClient,
} from '../test-harness/fake-decision.js';
import { pictureReply } from '../test-harness/fake-describe.js';
import { fakeVideoBytes } from '../test-harness/fake-video-tool.js';
import type { JudgmentFixtureOptions } from '../test-harness/judgment-fixture.js';
import { animatedGif, noiseFrames, noiseImage } from '../test-harness/media-fixtures.js';
import { JudgmentEngine, type OnMessageRequest } from './engine.js';
import { NO_DESCRIBER, StoredMediaSource } from './media.js';

const dirs: string[] = [];
const fixtures: DescribeFixture[] = [];

afterEach(async () => {
  for (const d of fixtures.splice(0)) await d.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup(o: Omit<JudgmentFixtureOptions, 'dbPath'> = {}): DescribeFixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-judgment-media-'));
  dirs.push(dir);
  const d = createDescribeFixture({ mediaDir: dir, ...o });
  fixtures.push(d);
  return d;
}

function source(d: DescribeFixture, createRenditions: boolean): StoredMediaSource {
  return new StoredMediaSource(d.files, { createRenditions });
}

describe('StoredMediaSource', () => {
  it('shows a still picture as a JPEG view no larger than viewImageLongSide', async () => {
    const d = setup();
    d.settings.override({
      ...d.settings.get(),
      media: { ...d.settings.get().media, viewImageLongSide: 512 },
    });
    const id = await d.storeMedia(await noiseImage(1, { width: 1200, height: 600 }), 'image');

    const image = await source(d, false).readImage(id);

    expect(image?.mimeType).toBe('image/jpeg');
    const meta = await sharp(image?.data).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 512, 256]);
  });

  it('shows a GIF as its contact sheet, built when renditions may be created', async () => {
    const d = setup();
    const id = await d.storeMedia(await animatedGif(noiseFrames(6)), 'gif');

    expect(await source(d, false).readImage(id)).toBeNull();
    const built = await source(d, true).readImage(id);
    const sheet = d.files.linked(id, 'frame_sheet');
    expect(sheet).not.toBeNull();
    expect(built).toEqual({
      mimeType: 'image/jpeg',
      data: fs.readFileSync(sheet?.absPath ?? ''),
    });
    // Once built, the read-only source finds it too.
    expect(await source(d, false).readImage(id)).toEqual(built);
  });

  it('returns null when the item is unknown or its file was evicted', async () => {
    const d = setup();
    const id = await d.storeMedia(await noiseImage(2), 'image');
    await d.files.dropFile(id);

    expect(await source(d, true).readImage('0'.repeat(32))).toBeNull();
    expect(await source(d, true).readImage(id)).toBeNull();
  });

  it('refuses media that is not a picture', async () => {
    const d = setup();
    const id = await d.storeMedia(
      fakeVideoBytes({ durationMs: 5000, width: 640, height: 360, codec: 'h264' }),
      'video',
    );
    await expect(source(d, true).readImage(id)).rejects.toThrow('is video, not a picture');
  });
});

describe('NO_DESCRIBER', () => {
  it('has nothing to wait for', async () => {
    await expect(NO_DESCRIBER.waitForDescriptions(['msg_1'], 10_000)).resolves.toBeUndefined();
  });
});

describe('judgment input with the describer', () => {
  function engine(d: DescribeFixture): { engine: JudgmentEngine; fake: FakeDecisionClient } {
    const fake = createFakeDecisionClient({ clock: d.clock });
    return {
      fake,
      engine: new JudgmentEngine({
        handle: d.handle,
        client: fake.client,
        settings: d.settings,
        clock: d.clock,
        logger: pino({ level: 'silent' }),
        media: new StoredMediaSource(d.files, { createRenditions: true }),
        descriptions: d.describer.waiter('judgment'),
        downloads: { waitForMessages: async () => {} },
      }),
    };
  }

  function request(d: DescribeFixture, row: MessageRow): OnMessageRequest {
    return {
      entity: d.fx.entity(),
      messages: [{ row, signal: null }],
      chime: null,
      allowChime: true,
      recovered: false,
      runningTurnStartedAt: null,
      clockWait: (wait) => wait(),
    };
  }

  /** A judged message with the picture, its download committed but not yet followed up. */
  async function judgedPicture(d: DescribeFixture): Promise<{ id: string; row: MessageRow }> {
    const id = await d.storeMedia(await noiseImage(1), 'image');
    const row = d.fx.say(d.member, {
      at: d.clock.now(),
      text: '看看这个',
      media: [{ kind: 'image', contentId: id }],
    });
    return { id, row };
  }

  it('waits for the description on judgment demand and shows it', async () => {
    const d = setup();
    d.useSteps([describeStep('ga')]);
    d.transport.script(stepKey('ga'), {
      reply: pictureReply({ kind: 'photo', description: '一只橘猫趴在键盘上' }),
      delayMs: 3000,
    });
    const { engine: e, fake } = engine(d);
    const { id, row } = await judgedPicture(d);
    const started = d.clock.now();

    const judging = e.judgeMessages(request(d, row), new AbortController().signal);
    await vi.waitFor(() => expect(d.transport.calls).toHaveLength(1));
    await d.clock.advanceBy(3000);
    await judging;

    expect(fake.requests[0]?.at).toBe(started + 3000);
    expect(fake.requests[0]?.inputText).toContain('[图片 照片：一只橘猫趴在键盘上]');
    expect(d.logs.listForContent(id, 10)).toMatchObject([{ demand: 'judgment', outcome: 'ok' }]);
  });

  it('stops waiting after judgmentMediaWaitMs and judges without the description', async () => {
    const d = setup();
    d.useSteps([describeStep('ga')]);
    d.transport.script(stepKey('ga'), { hang: true });
    const { engine: e, fake } = engine(d);
    const { id, row } = await judgedPicture(d);
    const started = d.clock.now();

    const judging = e.judgeMessages(request(d, row), new AbortController().signal);
    await vi.waitFor(() => expect(d.transport.calls).toHaveLength(1));
    await d.clock.advanceBy(10_000);
    await judging;

    expect(fake.requests[0]?.at).toBe(started + 10_000);
    expect(fake.requests[0]?.inputText).toMatch(/看看这个.*\[图片\]<\/msg>/);
    expect(d.logs.listForContent(id, 10)).toMatchObject([{ outcome: 'running' }]);
  });

  it('sends the contact sheet of a GIF in raw_image mode', async () => {
    const d = setup({ modelOptions: { judgmentImageMode: 'raw_image' } });
    const { engine: e, fake } = engine(d);
    const gif = await d.storeMedia(await animatedGif(noiseFrames(6)), 'gif');
    const row = d.fx.say(d.member, {
      at: d.clock.now(),
      media: [{ kind: 'gif', contentId: gif }],
    });

    await e.judgeMessages(request(d, row), new AbortController().signal);

    const sheet = d.files.linked(gif, 'frame_sheet');
    expect(fake.requests[0]?.request.input.filter((b) => b.type === 'image')).toEqual([
      { type: 'image', mimeType: 'image/jpeg', data: fs.readFileSync(sheet?.absPath ?? '') },
    ]);
  });
});
