import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import type { OpenableForwardedFile } from '../messages/forwarded-record.js';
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
import { ForwardedMedia } from './forwarded-media.js';
import { OpenedMedia } from './opened-media.js';

const dirs: string[] = [];
const open: DescribeFixture[] = [];

afterEach(async () => {
  for (const d of open.splice(0)) await d.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const PICTURE = 'https://a.example/download?fileid=p';
const VIDEO = 'https://a.example/download?fileid=v';

function setup(routes: Record<string, FakeHopRoute>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-forwarded-'));
  dirs.push(dir);
  const d = createDescribeFixture({ mediaDir: dir });
  open.push(d);
  d.useSteps([describeStep('ga')]);
  const live = { ...routes };
  const hop = new FakeHopClient(live);
  const opened = new OpenedMedia({
    handle: d.handle,
    fetcher: new SafeFetcher({
      resolver: new FakeResolver({ 'a.example': ['93.184.216.34'] }),
      hop,
      clock: d.clock,
    }),
    store: d.store,
    pipeline: d.pipeline,
    describer: d.describer,
    viewBuilder: new MessageViewBuilder(d.handle, DEFAULT_VIEW_OPTIONS),
    settings: d.settings,
    clock: d.clock,
  });
  d.keepsOriginal.fn = (contentId) => opened.isOpened(contentId);
  const forwarded = new ForwardedMedia({
    handle: d.handle,
    opened,
    settings: d.settings,
    clock: d.clock,
    logger: pino({ level: 'silent' }),
  });
  /** What the platform answers once the hour is over. */
  const expire = () => {
    for (const url of Object.keys(live)) live[url] = { status: 400 };
  };
  const show = (file: OpenableForwardedFile, entityId = d.fx.entityId) =>
    forwarded.open(file, entityId, {
      signal: new AbortController().signal,
      deadline: d.clock.now() + 600_000,
    });
  return { d, hop, opened, forwarded, expire, show };
}

const answer = (type: string, body: Buffer): FakeHopRoute => ({
  status: 200,
  headers: { 'content-type': type },
  body,
});

const file = (over: Partial<OpenableForwardedFile> = {}): OpenableForwardedFile => ({
  label: '图片',
  name: 'p.png',
  openAs: 'image',
  downloadUrl: PICTURE,
  contentId: null,
  ...over,
});

const video = file({ label: '视频', name: 'v.mp4', openAs: 'video', downloadUrl: VIDEO });

describe('ForwardedMedia', () => {
  it('keeps the files without describing them, and opens them after their addresses expired', async () => {
    const mp4 = fakeVideoBytes({ durationMs: 3_000, width: 640, height: 360, codec: 'h264' });
    const { d, hop, forwarded, expire, show } = setup({
      [PICTURE]: answer('image/png', await noiseImage(1)),
      // QQ gives the videos of a record no type of their own.
      [VIDEO]: answer('application/octet-stream', mp4),
    });
    forwarded.keep([file(), video]);
    await forwarded.idle();
    await d.settle();
    expect(hop.urls).toEqual([PICTURE, VIDEO]);
    expect(d.transport.calls).toEqual([]);

    expire();
    d.transport.script(stepKey('ga'), {
      reply: pictureReply({ kind: 'photo', description: '湖边的猫' }),
    });
    const first = await show(file());
    if (!first.ok) throw new Error(first.reason);
    expect(first.line).toBe(`[图片 #${first.contentId.slice(0, 8)} 照片：湖边的猫]`);
    d.transport.script(stepKey('ga'), { reply: videoReply({ description: '滑冰的人' }) });
    expect(await show(video)).toMatchObject({
      ok: true,
      line: expect.stringContaining('滑冰的人'),
    });
    expect(hop.urls).toHaveLength(2);
  });

  it('opens a kept video from its transcoded copy once the original is gone', async () => {
    const mp4 = fakeVideoBytes({ durationMs: 3_000, width: 640, height: 480, codec: 'hevc' });
    const { d, hop, forwarded, expire, show } = setup({ [VIDEO]: answer('video/mp4', mp4) });
    forwarded.keep([video]);
    await forwarded.idle();
    await d.settle();
    expect(d.items.listFilePaths()).toHaveLength(1);

    expire();
    d.transport.script(stepKey('ga'), { reply: videoReply({ description: '滑冰的人' }) });
    const shown = await show(video);
    if (!shown.ok) throw new Error(shown.reason);
    expect(shown.line).toContain('滑冰的人');
    expect(d.items.get(shown.contentId)?.filePath).toBeNull();
    forwarded.keep([video]);
    await forwarded.idle();
    expect(hop.urls).toEqual([VIDEO]);
  });

  it('knows a picture by its name, whatever address it comes under', async () => {
    const { d, hop, opened, forwarded, expire, show } = setup({
      [PICTURE]: answer('image/png', await noiseImage(1)),
    });
    forwarded.keep([file()]);
    await forwarded.idle();
    const [item] = d.items.listFilePaths();
    const contentId = path.posix.basename(item ?? '', '.png');
    expire();
    const again = file({ downloadUrl: 'https://a.example/download?fileid=q', contentId });
    forwarded.keep([again]);
    await forwarded.idle();
    expect(await show(again)).toMatchObject({ ok: true, contentId });
    expect(opened.resolve(d.fx.entityId, contentId).kind).toBe('found');
    expect(hop.urls).toEqual([PICTURE]);
    // A file the cache removed has to be downloaded again.
    d.items.markEvicted(contentId, d.clock.now());
    expect(await show(file({ contentId }))).toMatchObject({ ok: false, reason: 'http_status' });
  });

  it('downloads on opening what it did not keep, and goes on after a failure', async () => {
    const { d, hop, forwarded, show } = setup({
      'https://a.example/gone': { status: 400 },
      [PICTURE]: answer('image/png', await noiseImage(2)),
      [VIDEO]: answer('video/mp4', Buffer.from('x')),
    });
    const settings = d.settings.get();
    d.settings.override({ ...settings, media: { ...settings.media, downloadKinds: ['image'] } });
    forwarded.keep([file({ downloadUrl: 'https://a.example/gone' }), video, file()]);
    await forwarded.idle();
    expect(hop.urls).toEqual(['https://a.example/gone', PICTURE]);
    expect(await show(file({ downloadUrl: 'https://a.example/gone' }))).toEqual({
      ok: false,
      reason: 'http_status',
      detail: { status: 400 },
    });
  });

  it('downloads a limited number of files in advance', async () => {
    const urls = Array.from({ length: 260 }, (_, i) => `https://a.example/f${i}`);
    const { hop, forwarded } = setup(Object.fromEntries(urls.map((url) => [url, { status: 404 }])));
    const files = urls.map((downloadUrl) => file({ downloadUrl }));
    // 50 of one record, and 200 waiting in all.
    for (let i = 0; i < 5; i += 1) forwarded.keep(files.slice(i * 52, (i + 1) * 52));
    await forwarded.idle();
    const kept = [0, 1, 2, 3].flatMap((i) => urls.slice(i * 52, i * 52 + 50));
    expect(hop.urls).toEqual(kept);
    // Room again once those were tried.
    forwarded.keep(files.slice(-1));
    await forwarded.idle();
    expect(hop.urls.at(-1)).toBe(urls.at(-1));
  });

  it('stops in the middle of a download', async () => {
    const { hop, forwarded } = setup({ [PICTURE]: { status: 200, hang: true } });
    forwarded.keep([file(), video]);
    while (hop.urls.length === 0) await new Promise((r) => setImmediate(r));
    await forwarded.stop();
    expect(hop.urls).toEqual([PICTURE]);
  });
});
