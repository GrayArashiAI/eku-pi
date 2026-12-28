import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VisionMode } from '@eku-pi/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { MessageRepository, type NewMessageMedia } from '../db/messages.js';
import type { AskResult, MediaDescriptionService } from '../media/describe/service.js';
import type { ModelImage } from '../media/media-files.js';
import { createDescribeFixture, type DescribeFixture } from '../test-harness/describe-fixture.js';
import { animatedGif, noiseFrames, noiseImage } from '../test-harness/media-fixtures.js';
import { createInspectMediaTool } from './inspect-media.js';
import { MediaIdResolver } from './media-id.js';

type AskInput = Parameters<MediaDescriptionService['ask']>[0];
type AskReason = Extract<AskResult, { ok: false }>['reason'];

const dirs: string[] = [];
const open: DescribeFixture[] = [];

afterEach(async () => {
  for (const d of open.splice(0)) await d.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-inspect-'));
  dirs.push(dir);
  const d = createDescribeFixture({ mediaDir: dir });
  open.push(d);

  const asks: AskInput[] = [];
  const attached: Array<{ toolCallId: string; image: ModelImage }> = [];
  const shown: Array<{ toolCallId: string; contentId: string }> = [];
  const state: {
    mode: VisionMode;
    auto: Set<string>;
    answer: AskResult;
    /** A picture the entity opened. */
    opened: string | null;
  } = {
    mode: 'on_demand',
    auto: new Set(),
    answer: { ok: true, answer: '是一只橘猫。' },
    opened: null,
  };
  const tool = createInspectMediaTool({
    handle: d.handle,
    files: d.files,
    describer: {
      ask: async (input) => {
        asks.push(input);
        return state.answer;
      },
    },
    mediaIds: new MediaIdResolver({
      messages: new MessageRepository(d.handle),
      opened: {
        resolve: (entityId, prefix) => {
          const contentId = state.opened;
          return entityId === d.fx.entityId && contentId?.startsWith(prefix)
            ? { kind: 'found', contentId }
            : { kind: 'not_found' };
        },
      },
      entityId: d.fx.entityId,
    }),
    opensMedia: true,
    getTurn: () => ({
      entityId: d.fx.entityId,
      view: d.fx.view,
      visionMode: () => state.mode,
      attachShownImage: (toolCallId, contentId) => {
        if (!state.auto.has(contentId)) return false;
        shown.push({ toolCallId, contentId });
        return true;
      },
      attachToolImage: (toolCallId, image) => {
        attached.push({ toolCallId, image });
      },
    }),
  });
  type ToolCtx = Parameters<typeof tool.execute>[4];
  const inspect = async (mediaId: string, signal?: AbortSignal) => {
    const res = await tool.execute(
      'call_1',
      { media_id: mediaId, question: '图里是什么？' },
      signal,
      undefined,
      {} as ToolCtx,
    );
    const [block] = res.content;
    if (block?.type !== 'text' || res.content.length !== 1) throw new Error('expected one text');
    return { text: block.text, isError: (res as { isError?: boolean }).isError ?? false };
  };
  /** A member's message with these attachment rows, in the fixture's view. */
  const post = (media: readonly Omit<NewMessageMedia, 'ordinal' | 'updatedAt'>[]) =>
    d.fx.say(d.member, { at: d.clock.now(), media });
  return { d, tool, inspect, post, asks, attached, shown, state };
}

const id8 = (contentId: string) => `#${contentId.slice(0, 8)}`;
const hex = (digit: string) => digit.repeat(32);

describe('inspect_media', () => {
  it('rejects an id that is not one, names none or names several', async () => {
    const { inspect, post } = setup();
    post([
      { kind: 'image', status: 'ok', contentId: `abcd1234${'0'.repeat(24)}` },
      { kind: 'image', status: 'ok', contentId: `abcd1234${'1'.repeat(24)}` },
    ]);
    expect(await inspect('猫图')).toEqual({
      text: 'media_id 要写附件的 #编号，例如 #1a2b3c4d。',
      isError: true,
    });
    expect(await inspect('#abc')).toMatchObject({ isError: true });
    expect(await inspect('#ffffffff')).toEqual({ text: '没有找到附件 #ffffffff。', isError: true });
    expect(await inspect('#abcd1234')).toEqual({
      text: '#abcd1234 对应多个附件，多写几位编号。',
      isError: true,
    });
  });

  it('rejects audio and files', async () => {
    const { inspect, post } = setup();
    post([
      { kind: 'audio', status: 'ok', contentId: hex('a') },
      { kind: 'file', status: 'ok', contentId: hex('b'), label: 'a.zip' },
    ]);
    expect(await inspect(`#${hex('a')}`)).toEqual({
      text: `#${hex('a')} 不是图片、动图或视频。`,
      isError: true,
    });
    expect(await inspect('bbbbbbbb')).toEqual({
      text: 'bbbbbbbb 不是图片、动图或视频。',
      isError: true,
    });
  });

  it('goes by the newest attachment row of the content for downloads not finished', async () => {
    const { inspect, post, d } = setup();
    const p = await d.storeMedia(await noiseImage(1), 'image');
    post([{ kind: 'image', status: 'ok', contentId: p }]);
    post([{ kind: 'image', status: 'pending', contentId: p }]);
    expect(await inspect(id8(p))).toEqual({
      text: `看不了 ${id8(p)}：还没下载好。`,
      isError: false,
    });
    for (const status of ['failed', 'expired', 'too_large']) {
      post([{ kind: 'image', status, contentId: p }]);
      expect(await inspect(id8(p))).toEqual({
        text: `看不了 ${id8(p)}：下载失败了。`,
        isError: false,
      });
    }
    post([{ kind: 'image', status: 'skipped', contentId: p }]);
    await expect(inspect(id8(p))).rejects.toThrow(/never downloaded/);
  });

  it('attaches a picture for a step that sees images and marks it as seen', async () => {
    const { inspect, post, d, attached, asks } = setup();
    const still = await d.storeMedia(await noiseImage(2), 'image');
    const gif = await d.storeMedia(await animatedGif(noiseFrames(4)), 'gif');
    post([
      { kind: 'image', status: 'ok', contentId: still },
      { kind: 'image', status: 'ok', contentId: gif },
    ]);
    const seenBefore = d.items.get(still)?.lastSeenAt;
    await d.clock.advanceBy(60_000);

    expect(await inspect(id8(still))).toEqual({
      text: `已附上 ${id8(still)} 的原图。`,
      isError: false,
    });
    const sheet = await d.files.readForModel(gif, { create: true });
    expect(await inspect(id8(gif))).toEqual({
      text: `已附上 ${id8(gif)} 的动图，${sheet?.frames} 帧按时间从左到右、从上到下拼成一张。`,
      isError: false,
    });
    expect(sheet?.frames).toBeGreaterThan(1);
    const view = await d.files.readForModel(still, { create: true });
    expect(attached).toEqual([
      { toolCallId: 'call_1', image: view },
      { toolCallId: 'call_1', image: sheet },
    ]);
    expect(view).toMatchObject({ mimeType: 'image/jpeg', frames: null });
    expect(d.items.get(still)?.lastSeenAt).toBe(d.clock.now());
    expect(d.items.get(still)?.lastSeenAt).not.toBe(seenBefore);
    expect(asks).toEqual([]);
  });

  it('does not attach a picture the turn already shows, and records it as shown', async () => {
    const { inspect, post, d, attached, shown, state } = setup();
    const p = await d.storeMedia(await noiseImage(3), 'image');
    post([{ kind: 'image', status: 'ok', contentId: p }]);
    state.mode = 'auto_current_turn';
    state.auto = new Set([p]);
    expect(await inspect(id8(p))).toEqual({
      text: `${id8(p)} 的原图已经在本轮消息里。`,
      isError: false,
    });
    expect(attached).toEqual([]);
    expect(shown).toEqual([{ toolCallId: 'call_1', contentId: p }]);
  });

  it('says a picture without its file is cleared and one it cannot read cannot be opened', async () => {
    const { inspect, post, d, attached } = setup();
    const cleared = await d.storeMedia(await noiseImage(4), 'image');
    const broken = await d.storeMedia(await noiseImage(5), 'image');
    post([
      { kind: 'image', status: 'ok', contentId: cleared },
      { kind: 'image', status: 'ok', contentId: broken },
    ]);
    expect(await d.files.evict(cleared, () => true)).toBe('evicted');
    const file = d.files.locate(broken, 'original');
    if (!file) throw new Error('file missing');
    fs.writeFileSync(file.absPath, (await noiseImage(5)).subarray(0, 64));

    expect(await inspect(id8(cleared))).toEqual({
      text: `看不了 ${id8(cleared)}：原文件已经清理了。`,
      isError: false,
    });
    expect(await inspect(id8(broken))).toEqual({
      text: `看不了 ${id8(broken)}：这个文件打不开。`,
      isError: false,
    });
    expect(attached).toEqual([]);
  });

  it('looks at a picture the entity opened, which no message carries', async () => {
    const { d, inspect, asks, attached, state } = setup();
    const picture = await d.storeMedia(await noiseImage(3), 'image');
    expect(await inspect(id8(picture))).toEqual({
      text: `没有找到附件 ${id8(picture)}。`,
      isError: true,
    });
    state.opened = picture;
    expect((await inspect(id8(picture))).text).toBe(`已附上 ${id8(picture)} 的原图。`);
    expect(attached.map((a) => a.image)).toEqual([
      await d.files.readForModel(picture, { create: true }),
    ]);
    state.mode = 'disabled';
    expect((await inspect(id8(picture))).text).toBe(`${id8(picture)}：是一只橘猫。`);
    expect(asks.map((a) => a.contentId)).toEqual([picture]);
  });

  it('asks the describer about a video, and about a picture while the step cannot see', async () => {
    const { inspect, post, d, asks, attached, state } = setup();
    const p = await d.storeMedia(await noiseImage(6), 'image');
    const video = hex('c');
    post([
      { kind: 'image', status: 'ok', contentId: p },
      { kind: 'video', status: 'ok', contentId: video },
    ]);
    const abort = new AbortController();
    expect(await inspect(id8(video), abort.signal)).toEqual({
      text: `${id8(video)}：是一只橘猫。`,
      isError: false,
    });
    state.mode = 'disabled';
    expect(await inspect(id8(p))).toEqual({ text: `${id8(p)}：是一只橘猫。`, isError: false });
    expect(attached).toEqual([]);
    expect(asks).toEqual([
      {
        contentId: video,
        entityId: d.fx.entityId,
        groupId: d.fx.view.groupId,
        question: '图里是什么？',
        signal: abort.signal,
      },
      expect.objectContaining({ contentId: p, question: '图里是什么？' }),
    ]);
  });

  it('turns every reason the describer gives into a normal result', async () => {
    const { inspect, post, state } = setup();
    const video = hex('d');
    post([{ kind: 'video', status: 'ok', contentId: video }]);
    const texts: Record<AskReason, string> = {
      evicted: '原文件已经清理了',
      unsupported: '这个文件打不开',
      too_long: '视频太长了',
      processing: '视频还没处理好',
      unavailable: '看图模型暂时不可用',
      timeout: '看图超时了',
    };
    for (const [reason, text] of Object.entries(texts) as Array<[AskReason, string]>) {
      state.answer = { ok: false, reason };
      expect(await inspect(id8(video))).toEqual({
        text: `看不了 ${id8(video)}：${text}。`,
        isError: false,
      });
    }
  });

  it('is described to the model as the tool it is', () => {
    const { tool } = setup();
    expect(tool).toMatchObject({
      name: 'inspect_media',
      description:
        '细看聊天记录里的图片、动图或视频，或打开过的图片和视频。描述可能不准，描述回答不了的问题用它看。',
      executionMode: 'parallel',
    });
    expect(tool.parameters.properties).toMatchObject({
      media_id: { description: '附件的 #编号，例如 #1a2b3c4d。' },
      question: { description: '想确认什么，写清楚看哪里、问什么。' },
    });
  });
});
