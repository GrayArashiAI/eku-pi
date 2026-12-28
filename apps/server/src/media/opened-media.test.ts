import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MessageViewBuilder } from '../messages/message-view.js';
import { SafeFetcher } from '../net/safe-fetch.js';
import {
  createDescribeFixture,
  type DescribeFixture,
  describeStep,
  stepKey,
} from '../test-harness/describe-fixture.js';
import { pictureReply, videoReply } from '../test-harness/fake-describe.js';
import { FakeHopClient, type FakeHopRoute, FakeResolver } from '../test-harness/fake-net.js';
import { fakeVideoBytes } from '../test-harness/fake-video-tool.js';
import { noiseImage } from '../test-harness/media-fixtures.js';
import { DEFAULT_VIEW_OPTIONS } from '../test-harness/view-options.js';
import { ToolDeadlineError } from '../util/tool-budget.js';
import { OpenedMedia } from './opened-media.js';

const dirs: string[] = [];
const open: DescribeFixture[] = [];

afterEach(async () => {
  for (const d of open.splice(0)) await d.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const URL_A = 'https://a.example/a.png';

function setup(routes: Record<string, FakeHopRoute>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-opened-'));
  dirs.push(dir);
  const d = createDescribeFixture({ mediaDir: dir });
  open.push(d);
  d.useSteps([describeStep('ga')]);
  const hop = new FakeHopClient(routes);
  const fetcher = new SafeFetcher({
    resolver: new FakeResolver({ 'a.example': ['93.184.216.34'] }),
    hop,
    clock: d.clock,
  });
  const opened = new OpenedMedia({
    handle: d.handle,
    fetcher,
    store: d.store,
    pipeline: d.pipeline,
    describer: d.describer,
    viewBuilder: new MessageViewBuilder(d.handle, DEFAULT_VIEW_OPTIONS),
    settings: d.settings,
    clock: d.clock,
  });
  d.keepsOriginal.fn = (contentId) => opened.isOpened(contentId);
  const slot = (ms = 600_000) => {
    const controller = new AbortController();
    d.clock.setTimeout(() => controller.abort(new ToolDeadlineError('budget ran out')), ms);
    return { signal: controller.signal, deadline: d.clock.now() + ms, controller };
  };
  return { d, hop, opened, slot };
}

const picture = (body: Buffer): FakeHopRoute => ({
  status: 200,
  headers: { 'content-type': 'image/png' },
  body,
});

describe('OpenedMedia', () => {
  it('opens a picture into the library, described, and finds it by its id for that entity', async () => {
    const png = await noiseImage(1);
    const { d, opened, slot } = setup({ [URL_A]: picture(png) });
    d.transport.script(stepKey('ga'), {
      reply: pictureReply({ kind: 'photo', description: '湖边的猫' }),
    });
    const res = await opened.open(URL_A, 'image', d.fx.entityId, slot());
    if (!res.ok) throw new Error(res.reason);
    const id = res.contentId.slice(0, 8);
    expect(res.line).toBe(`[图片 #${id} 照片：湖边的猫]`);
    expect(d.items.get(res.contentId)).toMatchObject({ mediaKind: 'image', describeStatus: 'ok' });
    expect(opened.resolve(d.fx.entityId, id)).toEqual({ kind: 'found', contentId: res.contentId });
    expect(opened.resolve('ent_other', id)).toEqual({ kind: 'not_found' });
    expect(opened.resolve(d.fx.entityId, 'zz')).toEqual({ kind: 'not_found' });

    // Opened again, its description is there already.
    expect(await opened.open(URL_A, 'image', d.fx.entityId, slot())).toEqual(res);
    expect(d.transport.calls).toHaveLength(1);
  });

  it('gives the picture without a description when the time runs out first', async () => {
    const { d, opened, slot } = setup({ [URL_A]: picture(await noiseImage(2)) });
    d.transport.script(stepKey('ga'), { hang: true });
    const running = opened.open(URL_A, 'image', d.fx.entityId, slot(5_000));
    while (d.transport.calls.length === 0) await new Promise((r) => setImmediate(r));
    await d.clock.advanceBy(5_000);
    const res = await running;
    if (!res.ok) throw new Error(res.reason);
    expect(res.line).toBe(`[图片 #${res.contentId.slice(0, 8)}]`);
    expect(opened.resolve(d.fx.entityId, res.contentId).kind).toBe('found');
  });

  it('opens a video, and keeps its own file to send when a smaller copy is described', async () => {
    const url = 'https://a.example/a.mp4';
    const mp4 = fakeVideoBytes({
      durationMs: 15_000,
      width: 1288,
      height: 1608,
      codec: 'h264',
      padBytes: 1_200_000,
    });
    const { d, opened, slot } = setup({
      [url]: { status: 200, headers: { 'content-type': 'video/mp4' }, body: mp4 },
    });
    const settings = d.settings.get();
    d.settings.override({
      ...settings,
      media: { ...settings.media, describeInlineMaxBytes: 1_000_000 },
    });
    d.transport.script(stepKey('ga'), { reply: videoReply({ description: '滑冰的人' }) });
    const res = await opened.open(url, 'video', d.fx.entityId, slot());
    if (!res.ok) throw new Error(res.reason);
    expect(res.line).toBe(`[视频 #${res.contentId.slice(0, 8)}：滑冰的人]`);
    expect(d.video.transcodes).toHaveLength(1);
    expect(d.files.locate(res.contentId, 'original')).toMatchObject({
      contentId: res.contentId,
      byteSize: mp4.byteLength,
    });
  });

  it('refuses a video over its size limit before downloading it', async () => {
    const url = 'https://a.example/long.mp4';
    const { d, opened, slot } = setup({
      [url]: {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'content-length': '50000001' },
        body: 'x',
      },
    });
    expect(await opened.open(url, 'video', d.fx.entityId, slot())).toEqual({
      ok: false,
      reason: 'too_large',
    });
  });

  it('passes a halted turn on', async () => {
    const { d, opened, slot } = setup({ [URL_A]: { status: 200, hang: true } });
    const time = slot();
    const running = opened.open(URL_A, 'image', d.fx.entityId, time);
    const halt = new Error('halt');
    time.controller.abort(halt);
    await expect(running).rejects.toBe(halt);
  });

  it('says why a picture was not opened', async () => {
    const { d, opened, slot } = setup({
      'https://a.example/404.png': { status: 404 },
      'https://a.example/page': {
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: '<p>x</p>',
      },
      'https://a.example/fake.png': picture(Buffer.from('not a picture')),
    });
    const reasons = {
      'https://a.example/404.png': 'http_status',
      'https://a.example/page': 'content_type',
      'https://a.example/fake.png': 'not_media',
      'http://127.0.0.1/a.png': 'blocked_address',
    };
    for (const [url, reason] of Object.entries(reasons)) {
      expect(await opened.open(url, 'image', d.fx.entityId, slot()), url).toMatchObject({
        ok: false,
        reason,
      });
    }
  });

  it('stores a file to send as what it is, without a description or an id to open', async () => {
    const { d, opened } = setup({});
    const text = await opened.addFile(Buffer.from('第一章'));
    const png = await opened.addFile(await noiseImage(3));
    await d.settle();
    expect(d.items.get(text)).toMatchObject({ mediaKind: 'file' });
    expect(d.items.get(png)).toMatchObject({ mediaKind: 'image', mimeType: 'image/png' });
    expect(d.transport.calls).toEqual([]);
    expect(opened.resolve(d.fx.entityId, png)).toEqual({ kind: 'not_found' });
  });
});
