import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Message } from '@earendil-works/pi-ai';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { alerts, entities, mediaItems } from '../db/schema.js';
import { withMediaPendingNote } from '../gateway/turn-input.js';
import type { SteerInput } from '../gateway/types.js';
import type { CapturedLLMRequest, FakeLLMResponsePlan } from '../test-harness/fake-llm.js';
import { animatedGif, noiseFrames, noiseImage } from '../test-harness/media-fixtures.js';
import {
  allText,
  cleanups,
  hang,
  sendCall,
  setup,
  userCount,
} from '../test-harness/session-world.js';
import { NO_VISION_TOOL_NOTE } from './turn-images.js';
import { MAIN_REQUEST_TIMEOUT_MS } from './turn-state.js';

describe('vision', () => {
  type AnyBlock = Exclude<Message['content'], string>[number];

  function tempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  const inspectCall = (contentId: string, id: string): FakeLLMResponsePlan => ({
    toolCalls: [
      {
        id,
        name: 'inspect_media',
        arguments: { media_id: `#${contentId.slice(0, 8)}`, question: '这是什么' },
      },
    ],
  });

  const digest = (base64: string) =>
    crypto.createHash('sha1').update(base64).digest('hex').slice(0, 12);

  /** A message's blocks as strings: text as is, an image as its type and a digest of its data. */
  function shape(m: Message | undefined): string[] {
    if (!m) throw new Error('message missing');
    const content: readonly AnyBlock[] =
      typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    return content.map((b) => {
      if (b.type === 'text') return b.text;
      if (b.type === 'image') return `<${b.mimeType} ${digest(b.data)}>`;
      return `<${b.type}>`;
    });
  }

  function imageCount(req: CapturedLLMRequest | undefined): number {
    if (!req) throw new Error('request missing');
    return req.messages.flatMap(shape).filter((s) => s.startsWith('<image/')).length;
  }

  function toolResult(req: CapturedLLMRequest | undefined, toolCallId: string): Message {
    const found = req?.messages.find((m) => m.role === 'toolResult' && m.toolCallId === toolCallId);
    if (!found) throw new Error(`no result of ${toolCallId}`);
    return found;
  }

  /** The picture as the turn's model gets it, shaped like `shape` renders an image block. */
  async function seen(h: ReturnType<typeof setup>, contentId: string): Promise<string> {
    const image = await h.files.readForModel(contentId, { create: false });
    if (!image) throw new Error(`${contentId} cannot be read`);
    return `<${image.mimeType} ${digest(image.data.toString('base64'))}>`;
  }

  async function frames(h: ReturnType<typeof setup>, contentId: string): Promise<number> {
    const image = await h.files.readForModel(contentId, { create: false });
    if (image?.frames == null) throw new Error(`${contentId} has no frame sheet`);
    return image.frames;
  }

  const id8 = (contentId: string) => `#${contentId.slice(0, 8)}`;

  it('in auto mode attaches the labelled pictures to the turn only, never to the session', async () => {
    const sessionsDir = tempDir('eku-pi-sessions-');
    let still = '';
    const h = setup({
      providers: [
        {
          id: 'prvA',
          visionMode: 'auto_current_turn',
          script: [() => inspectCall(still, 'call_1'), sendCall('看到了'), sendCall('第二轮')],
        },
      ],
      main: ['prvA'],
      inMemorySessions: false,
      sessionsDir,
      mediaDir: tempDir('eku-pi-media-'),
    });
    still = await h.storePicture(await noiseImage(1), 'image');
    const gif = await h.storePicture(await animatedGif(noiseFrames(4)), 'gif');
    const failed = await h.storePicture(await noiseImage(2), 'image');
    // Whether a picture goes with the turn depends on its file, not on its description.
    h.handle.db
      .update(mediaItems)
      .set({ describeStatus: 'failed' })
      .where(eq(mediaItems.contentId, failed))
      .run();
    const input = h.turnInput('看图', { media: [still, gif, failed], visible: true });
    expect(await h.manager.runTurn(input)).toMatchObject({ outcome: 'completed' });

    const m = `m${input.viewMaxSeq}`;
    const pictures = [
      `${m} 的第 1 张图片（${id8(still)}）：`,
      await seen(h, still),
      `${m} 的第 2 张图片（${id8(gif)}，动图，${await frames(h, gif)} 帧按时间从左到右、从上到下拼成一张）：`,
      await seen(h, gif),
      `${m} 的第 3 张图片（${id8(failed)}）：`,
      await seen(h, failed),
    ];
    const [first, second] = h.requests('prvA');
    expect(shape(first?.messages[0])).toEqual([input.userMessage, ...pictures, input.turnNote]);
    // Every request of the turn carries the same blocks, so the provider's prefix cache holds.
    expect(shape(second?.messages[0])).toEqual([input.userMessage, ...pictures]);
    expect(shape(toolResult(second, 'call_1'))).toEqual([`${id8(still)} 的原图已经在本轮消息里。`]);

    await h.manager.runTurn(h.turnInput('还在吗'));
    const next = h.requests('prvA')[2];
    expect(imageCount(next)).toBe(0);
    expect(allText(next)).toContain('看图');

    const files = fs
      .readdirSync(sessionsDir, { recursive: true, encoding: 'utf8' })
      .map((f) => path.join(sessionsDir, f))
      .filter((f) => fs.statSync(f).isFile());
    expect(files.length).toBeGreaterThan(0);
    const stored = files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    expect(stored).toContain('看图');
    expect(stored).not.toContain('"type":"image"');
  });

  it('reports auto vision when the first usable main step sees the turn', async () => {
    const autoFirst = setup({
      providers: [
        { id: 'prvA', visionMode: 'auto_current_turn', script: [] },
        { id: 'prvB', visionMode: 'on_demand', script: [] },
      ],
      main: ['prvA', 'prvB'],
    });
    expect(await autoFirst.manager.prepareSession(autoFirst.world.entityId)).toMatchObject({
      autoVision: true,
    });

    // A step may narrow its model's mode; a model that cannot see stays disabled.
    const narrowed = setup({
      providers: [
        { id: 'prvA', visionMode: 'auto_current_turn', script: [] },
        { id: 'prvB', visionMode: 'disabled', script: [] },
      ],
      main: [{ providerId: 'prvA', visionMode: 'on_demand' }, 'prvB'],
    });
    expect(await narrowed.manager.prepareSession(narrowed.world.entityId)).toMatchObject({
      autoVision: false,
    });
    const blind = setup({
      providers: [{ id: 'prvA', script: [] }],
      main: [{ providerId: 'prvA', visionMode: 'auto_current_turn' }],
    });
    expect(await blind.manager.prepareSession(blind.world.entityId)).toMatchObject({
      autoVision: false,
    });

    blind.handle.db
      .update(entities)
      .set({ enabled: false })
      .where(eq(entities.id, blind.world.entityId))
      .run();
    blind.manager.invalidate({ kind: 'entity', entityId: blind.world.entityId });
    expect(await blind.manager.prepareSession(blind.world.entityId)).toEqual({
      restarted: false,
      toolNames: new Set(),
      webSearch: null,
      thinkingSupported: false,
      autoVision: false,
    });
  });

  it('reports auto vision for the step the turn starts on, skipping one that cools down', async () => {
    const coolDown = (h: ReturnType<typeof setup>, providerId: string, retryAfterMs: number) =>
      h.keyPool.markFailure(providerId, { category: 'rate_limit', retryAfterMs, message: '429' });

    const autoCooling = setup({
      providers: [
        { id: 'prvA', visionMode: 'auto_current_turn', script: [] },
        { id: 'prvB', visionMode: 'on_demand', script: [sendCall('B')] },
      ],
      main: ['prvA', 'prvB'],
    });
    coolDown(autoCooling, 'prvA', 60_000);
    expect(await autoCooling.manager.prepareSession(autoCooling.world.entityId)).toMatchObject({
      autoVision: false,
    });
    expect(
      autoCooling.snapshot((await autoCooling.manager.runTurn(autoCooling.turnInput())).snapshotId),
    ).toMatchObject({
      outcome: 'completed',
      providerId: 'prvB',
    });
    expect(autoCooling.requests('prvA')).toHaveLength(0);

    const onDemandCooling = setup({
      providers: [
        { id: 'prvA', visionMode: 'on_demand', script: [] },
        { id: 'prvB', visionMode: 'auto_current_turn', script: [] },
      ],
      main: ['prvA', 'prvB'],
    });
    coolDown(onDemandCooling, 'prvA', 60_000);
    expect(
      await onDemandCooling.manager.prepareSession(onDemandCooling.world.entityId),
    ).toMatchObject({ autoVision: true });

    // With every step cooling down, the turn starts on the one whose cooldown ends first.
    const allCooling = setup({
      providers: [
        { id: 'prvA', visionMode: 'auto_current_turn', script: [] },
        { id: 'prvB', visionMode: 'on_demand', script: [] },
      ],
      main: ['prvA', 'prvB'],
    });
    coolDown(allCooling, 'prvA', 60_000);
    coolDown(allCooling, 'prvB', 10_000);
    expect(await allCooling.manager.prepareSession(allCooling.world.entityId)).toMatchObject({
      autoVision: false,
    });
  });

  it('in on_demand mode attaches an inspected picture to its tool result for the turn', async () => {
    let gif = '';
    const h = setup({
      providers: [
        {
          id: 'prvA',
          visionMode: 'on_demand',
          script: [
            () => inspectCall(gif, 'call_1'),
            sendCall('一', { continue: true }),
            sendCall('二'),
            sendCall('下一轮'),
          ],
        },
      ],
      main: ['prvA'],
      mediaDir: tempDir('eku-pi-media-'),
    });
    gif = await h.storePicture(await animatedGif(noiseFrames(4)), 'gif');
    // A list from a step that saw the turn does not reach a step that only looks on demand,
    // which is pointed to inspect_media instead.
    const input = h.turnInput('看看', { media: [gif], visible: true });
    await h.manager.runTurn(input);

    const [first, second, third] = h.requests('prvA');
    expect(shape(first?.messages[0])).toEqual([
      `${input.userMessage}\n${withMediaPendingNote(input.turnNote)}`,
    ]);
    const attached = [
      `已附上 ${id8(gif)} 的动图，${await frames(h, gif)} 帧按时间从左到右、从上到下拼成一张。`,
      await seen(h, gif),
    ];
    expect(shape(toolResult(second, 'call_1'))).toEqual(attached);
    expect(shape(toolResult(third, 'call_1'))).toEqual(attached);
    expect(imageCount(third)).toBe(1);
    expect(h.asks).toEqual([]);

    await h.manager.runTurn(h.turnInput('还在吗'));
    const next = h.requests('prvA')[3];
    expect(shape(toolResult(next, 'call_1'))).toEqual([attached[0]]);
    expect(imageCount(next)).toBe(0);
  });

  it('drops the images and notes the tool result after a fallback to a step that cannot see', async () => {
    let older = '';
    const h = setup({
      providers: [
        {
          id: 'prvA',
          visionMode: 'auto_current_turn',
          script: [() => inspectCall(older, 'call_1'), { status: 401 }],
        },
        { id: 'prvB', script: [sendCall('看不到图')] },
      ],
      main: ['prvA', 'prvB'],
      mediaDir: tempDir('eku-pi-media-'),
    });
    older = await h.storePicture(await noiseImage(3), 'image');
    const still = await h.storePicture(await noiseImage(4), 'image');
    h.turnInput('之前那张', { media: [older] });
    const input = h.turnInput('看这张', { media: [still], visible: true });
    expect(h.snapshot((await h.manager.runTurn(input)).snapshotId)).toMatchObject({
      outcome: 'completed',
      providerId: 'prvB',
    });

    const [, failedRequest] = h.requests('prvA');
    expect(imageCount(failedRequest)).toBe(2);
    expect(shape(toolResult(failedRequest, 'call_1'))).toEqual([
      `已附上 ${id8(older)} 的原图。`,
      await seen(h, older),
    ]);
    const fallback = h.requests('prvB')[0];
    expect(imageCount(fallback)).toBe(0);
    expect(shape(fallback?.messages[0])).toEqual([input.userMessage]);
    expect(shape(toolResult(fallback, 'call_1'))).toEqual([
      `已附上 ${id8(older)} 的原图。`,
      NO_VISION_TOOL_NOTE,
    ]);
  });

  it('goes on without the pictures on a step that refuses them, asking the describer', async () => {
    let still = '';
    const h = setup({
      providers: [
        {
          id: 'prvA',
          visionMode: 'on_demand',
          script: [
            () => inspectCall(still, 'call_1'),
            { status: 500, errorMessage: 'image input is not supported' },
            () => inspectCall(still, 'call_2'),
            sendCall('是只猫'),
          ],
        },
        { id: 'prvB', script: [] },
      ],
      main: ['prvA', 'prvB'],
      mediaDir: tempDir('eku-pi-media-'),
      askAnswer: () => ({ ok: true, answer: '一只猫' }),
    });
    still = await h.storePicture(await noiseImage(5), 'image');
    const result = await h.manager.runTurn(h.turnInput('看这张', { media: [still] }));
    expect(h.snapshot(result.snapshotId)).toMatchObject({
      outcome: 'completed',
      providerId: 'prvA',
    });

    const [, refused, again, last] = h.requests('prvA');
    expect([refused, again, last].map(imageCount)).toEqual([1, 0, 0]);
    expect(shape(toolResult(again, 'call_1')).at(-1)).toBe(NO_VISION_TOOL_NOTE);
    expect(shape(toolResult(last, 'call_2'))).toEqual([`${id8(still)}：一只猫`]);
    // The service answers everything else, so it is neither blamed nor left.
    expect(h.keyPool.isInCooldown('prvA')).toBe(false);
    expect(
      h.handle.db.select().from(alerts).where(eq(alerts.source, 'provider:prvA/m1')).all(),
    ).toMatchObject([{ code: 'MODEL_REFUSED_PICTURE', severity: 'info' }]);
  });

  it('falls back when the step refuses the request without pictures too', async () => {
    const refusal = { status: 400, errorMessage: '400: bad request' };
    const h = setup({
      providers: [
        { id: 'prvA', visionMode: 'auto_current_turn', script: [refusal, refusal] },
        { id: 'prvB', visionMode: 'auto_current_turn', script: [sendCall('看到了')] },
      ],
      main: ['prvA', 'prvB'],
      mediaDir: tempDir('eku-pi-media-'),
    });
    const still = await h.storePicture(await noiseImage(6), 'image');
    const input = h.turnInput('看这张', { media: [still], visible: true });
    expect(h.snapshot((await h.manager.runTurn(input)).snapshotId)).toMatchObject({
      outcome: 'completed',
      providerId: 'prvB',
    });
    expect(h.requests('prvA').map(imageCount)).toEqual([1, 0]);
    expect(h.requests('prvB').map(imageCount)).toEqual([1]);
  });

  it('gives a fallback step the picture an earlier step found in its user message', async () => {
    const run = async (fallback: { visionMode?: 'on_demand' }) => {
      let still = '';
      const h = setup({
        providers: [
          {
            id: 'prvA',
            visionMode: 'auto_current_turn',
            script: [() => inspectCall(still, 'call_1'), { status: 401 }],
          },
          { id: 'prvB', ...fallback, script: [sendCall('B')] },
        ],
        main: ['prvA', 'prvB'],
        mediaDir: tempDir('eku-pi-media-'),
      });
      still = await h.storePicture(await noiseImage(7), 'image');
      const input = h.turnInput('看这张', { media: [still], visible: true });
      expect(h.snapshot((await h.manager.runTurn(input)).snapshotId)).toMatchObject({
        outcome: 'completed',
        providerId: 'prvB',
      });
      const said = `${id8(still)} 的原图已经在本轮消息里。`;
      const [, failedRequest] = h.requests('prvA');
      expect(shape(toolResult(failedRequest, 'call_1'))).toEqual([said]);
      expect(imageCount(failedRequest)).toBe(1);
      return { said, image: await seen(h, still), request: h.requests('prvB')[0] };
    };

    // A step that looks on demand does not get the user message's images: the result has it.
    const onDemand = await run({ visionMode: 'on_demand' });
    expect(shape(toolResult(onDemand.request, 'call_1'))).toEqual([onDemand.said, onDemand.image]);
    expect(imageCount(onDemand.request)).toBe(1);
    const blind = await run({});
    expect(shape(toolResult(blind.request, 'call_1'))).toEqual([blind.said, NO_VISION_TOOL_NOTE]);
    expect(imageCount(blind.request)).toBe(0);
  });

  it("attaches a delivered steer's pictures to its own message, where inspect_media finds them", async () => {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let steerGif = '';
    const h = setup({
      providers: [
        {
          id: 'prvA',
          visionMode: 'auto_current_turn',
          script: [
            { ...sendCall('先说'), waitFor: answered },
            () => inspectCall(steerGif, 'call_1'),
            sendCall('看到了'),
          ],
        },
      ],
      main: ['prvA'],
      chatType: 'dm',
      mediaDir: tempDir('eku-pi-media-'),
    });
    const still = await h.storePicture(await noiseImage(8), 'image');
    steerGif = await h.storePicture(await animatedGif(noiseFrames(3, 20)), 'gif');
    const input = h.turnInput('看这张', { media: [still], visible: true });
    const running = h.manager.runTurn(input);
    await h.fake('prvA').waitForRequests(1);
    const extra = h.turnInput('还有这张', { media: [steerGif], visible: true });
    const trigger = extra.triggers[0];
    if (!trigger) throw new Error('trigger missing');
    const steer: SteerInput = {
      steerId: 'str_1',
      userMessage: `${extra.userMessage}\n<reply_target>m${trigger.seq}</reply_target>`,
      turnNote: '<turn_note>【被叫】又有人叫你</turn_note>',
      toSeq: trigger.seq,
      triggers: [...input.triggers, trigger],
      triggerType: 'addressed',
      triggeredByNonOperator: true,
      visibleMedia: extra.visibleMedia,
      announced: false,
    };
    expect(await h.manager.steer(h.world.entityId, steer)).toBe('queued');
    answer();
    expect(await running).toMatchObject({
      outcome: 'completed',
      steers: [{ steerId: 'str_1', delivered: true }],
    });

    const [, second, third] = h.requests('prvA');
    const users = (req: CapturedLLMRequest | undefined) =>
      req?.messages.filter((m) => m.role === 'user') ?? [];
    const batchPictures = [
      `m${input.viewMaxSeq} 的第 1 张图片（${id8(still)}）：`,
      await seen(h, still),
    ];
    const steerPictures = [
      `m${trigger.seq} 的第 1 张图片（${id8(steerGif)}，动图，${await frames(h, steerGif)} 帧按时间从左到右、从上到下拼成一张）：`,
      await seen(h, steerGif),
    ];
    expect(users(second).map(shape)).toEqual([
      [input.userMessage, ...batchPictures],
      [steer.userMessage, ...steerPictures, steer.turnNote],
    ]);
    expect(shape(toolResult(third, 'call_1'))).toEqual([
      `${id8(steerGif)} 的原图已经在本轮消息里。`,
    ]);
    expect(imageCount(third)).toBe(2);
  });

  it('points to inspect_media for an undescribed picture whose image the fallback step does not get', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', visionMode: 'auto_current_turn', script: [{ status: 401 }] },
        { id: 'prvB', visionMode: 'on_demand', script: [sendCall('B')] },
      ],
      main: ['prvA', 'prvB'],
      mediaDir: tempDir('eku-pi-media-'),
    });
    const still = await h.storePicture(await noiseImage(6), 'image');
    const input = h.turnInput('看这张', { media: [still], visible: true });
    expect(h.snapshot((await h.manager.runTurn(input)).snapshotId)).toMatchObject({
      outcome: 'completed',
      providerId: 'prvB',
    });

    const auto = h.requests('prvA')[0];
    expect(shape(auto?.messages[0])).toEqual([
      input.userMessage,
      `m${input.viewMaxSeq} 的第 1 张图片（${id8(still)}）：`,
      await seen(h, still),
      input.turnNote,
    ]);
    const fallback = h.requests('prvB')[0];
    expect(shape(fallback?.messages[0])).toEqual([
      `${input.userMessage}\n${withMediaPendingNote(input.turnNote)}`,
    ]);
  });

  it('carries the batch and steer pictures on the prompt a timeout retry folds', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', visionMode: 'auto_current_turn', script: [hang] },
        { id: 'prvB', visionMode: 'auto_current_turn', script: [sendCall('B')] },
      ],
      main: ['prvA', 'prvB'],
      mediaDir: tempDir('eku-pi-media-'),
    });
    const still = await h.storePicture(await noiseImage(5), 'image');
    const gif = await h.storePicture(await animatedGif(noiseFrames(3, 10)), 'gif');
    const input = h.turnInput('在吗', { media: [still], visible: true });
    const running = h.manager.runTurn(input);
    await h.fake('prvA').waitForRequests(1);
    const extra = h.turnInput('还有这张', { media: [gif], visible: true });
    const trigger = extra.triggers[0];
    if (!trigger) throw new Error('trigger missing');
    const steer: SteerInput = {
      steerId: 'str_1',
      userMessage: extra.userMessage,
      turnNote: '<turn_note>【被叫】又有人叫你</turn_note>',
      toSeq: trigger.seq,
      triggers: [...input.triggers, trigger],
      triggerType: 'addressed',
      triggeredByNonOperator: true,
      visibleMedia: extra.visibleMedia,
      announced: false,
    };
    expect(await h.manager.steer(h.world.entityId, steer)).toBe('queued');
    await h.clock.advanceBy(MAIN_REQUEST_TIMEOUT_MS);
    expect(h.snapshot((await running).snapshotId)).toMatchObject({
      outcome: 'completed',
      providerId: 'prvB',
    });

    const retried = h.requests('prvB')[0];
    expect(userCount(retried)).toBe(1);
    expect(shape(retried?.messages[0])).toEqual([
      `${input.userMessage}\n${steer.userMessage}`,
      `m${input.viewMaxSeq} 的第 1 张图片（${id8(still)}）：`,
      await seen(h, still),
      `m${trigger.seq} 的第 1 张图片（${id8(gif)}，动图，${await frames(h, gif)} 帧按时间从左到右、从上到下拼成一张）：`,
      await seen(h, gif),
      steer.turnNote,
    ]);
  });
});
