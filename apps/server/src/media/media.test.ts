import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../settings/runtime-settings.js';
import {
  bytesResponse,
  createIngestFixture,
  type IngestFixture,
} from '../test-harness/ingest-fixture.js';

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** PNG magic followed by filler: stored as a picture, unreadable for analysis. */
function pngBytes(size = 64, seed = 1): Buffer {
  const buf = Buffer.alloc(size, seed);
  PNG_HEADER.copy(buf, 0);
  return buf;
}

const md5 = (b: Buffer) => crypto.createHash('md5').update(b).digest('hex');

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-media-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('QueuedMediaIngestService', () => {
  let fx: IngestFixture;

  beforeEach(() => {
    fx = createIngestFixture({ mediaDir: tmpDir });
    fx.respond.next = async () => bytesResponse(pngBytes());
  });

  afterEach(async () => {
    await fx.close();
  });

  it('downloads without an Authorization header and stores the result', async () => {
    const png = pngBytes(128, 3);
    fx.respond.next = async () =>
      new Response(png, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    const id = fx.addMessage([{ label: `${md5(png)}.jpg`, width: 10, height: 20 }]);
    fx.service.enqueueMessage(id);
    await fx.service.waitForMessages([id], 60_000);

    expect(fx.requests).toHaveLength(1);
    const headers = new Headers(fx.requests[0]?.init?.headers);
    expect(headers.has('authorization')).toBe(false);
    expect([...headers.keys()]).toEqual([]);

    const [row] = fx.mediaRows(id);
    expect(row).toMatchObject({ status: 'ok', contentId: md5(png), downloadUrl: null });
    const item = fx.files.item(md5(png));
    expect(item).toMatchObject({ hashType: 'md5', mediaKind: 'image', width: 10, height: 20 });
  });

  it('marks a declared size above the cap too_large without a request', async () => {
    const id = fx.addMessage([{ declaredSize: DEFAULT_SETTINGS.media.maxDownloadBytes + 1 }]);
    fx.service.enqueueMessage(id);
    await fx.service.waitForMessages([id], 60_000);
    expect(fx.requests).toHaveLength(0);
    expect(fx.mediaRows(id)[0]).toMatchObject({ status: 'too_large', downloadUrl: null });
  });

  it('aborts a stream that grows past the cap', async () => {
    fx.settings.override({
      ...DEFAULT_SETTINGS,
      media: { ...DEFAULT_SETTINGS.media, maxDownloadBytes: 1_000_000 },
    });
    let pulled = 0;
    let cancelled = false;
    fx.respond.next = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1;
            controller.enqueue(
              pulled === 1 ? new Uint8Array(pngBytes(65_536)) : new Uint8Array(65_536),
            );
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 200, headers: { 'content-type': 'image/png' } },
      );
    const id = fx.addMessage([{}]);
    fx.service.enqueueMessage(id);
    await fx.service.waitForMessages([id], 60_000);
    expect(fx.mediaRows(id)[0]).toMatchObject({ status: 'too_large' });
    expect(cancelled).toBe(true);
    // 16 chunks of 64 KiB pass the 1 MB cap; the stream is never read to the end.
    expect(pulled).toBeLessThan(20);
  });

  it('marks an expired URL expired and does not retry it', async () => {
    fx.respond.next = async () =>
      new Response('{"code":403,"message":"download url has expired"}', {
        status: 403,
        headers: { 'content-type': 'application/json' },
      });
    const id = fx.addMessage([{}]);
    fx.service.enqueueMessage(id);
    await fx.service.waitForMessages([id], 60_000);
    expect(fx.requests).toHaveLength(1);
    expect(fx.mediaRows(id)[0]).toMatchObject({ status: 'expired', downloadUrl: null });
  });

  it('retries a 503 once', async () => {
    let calls = 0;
    fx.respond.next = async () => {
      calls += 1;
      if (calls === 1) return new Response('busy', { status: 503 });
      return new Response(pngBytes(), { status: 200, headers: { 'content-type': 'image/png' } });
    };
    const id = fx.addMessage([{}]);
    fx.service.enqueueMessage(id);
    await fx.service.waitForMessages([id], 60_000);
    expect(fx.requests).toHaveLength(2);
    expect(fx.mediaRows(id)[0]).toMatchObject({ status: 'ok' });
  });

  it('does not retry a 503 once the message is older than the URL lifetime allows', async () => {
    fx.respond.next = async () => new Response('busy', { status: 503 });
    const id = fx.addMessage([{}], fx.clock.now() - 55 * 60_000);
    fx.service.enqueueMessage(id);
    await fx.service.waitForMessages([id], 60_000);
    expect(fx.requests).toHaveLength(1);
    expect(fx.mediaRows(id)[0]).toMatchObject({ status: 'failed', error: 'HTTP 503' });
  });

  it('takes the retry age limit from the settings', async () => {
    fx.settings.override({
      ...DEFAULT_SETTINGS,
      media: { ...DEFAULT_SETTINGS.media, downloadRetryMaxAgeSec: 120 },
    });
    fx.respond.next = async () => new Response('busy', { status: 503 });
    const id = fx.addMessage([{}], fx.clock.now() - 5 * 60_000);
    fx.service.enqueueMessage(id);
    await fx.service.waitForMessages([id], 60_000);
    expect(fx.requests).toHaveLength(1);
    expect(fx.mediaRows(id)[0]).toMatchObject({ status: 'failed', error: 'HTTP 503' });
  });

  it('clears partial downloads of a crashed run at startup', async () => {
    const tmp = path.join(tmpDir, 'tmp');
    fs.mkdirSync(tmp, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'orphan-download'), Buffer.alloc(1024, 1));
    await fx.service.recoverPending(fx.clock.now());
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it('requeues young pending rows at startup and expires old ones', async () => {
    const young = fx.addMessage([{}], fx.clock.now() - 10 * 60_000);
    const old = fx.addMessage([{}], fx.clock.now() - 2 * 60 * 60_000);
    const result = await fx.service.recoverPending(fx.clock.now());
    expect(result).toEqual({ requeued: 1, expired: 1 });
    expect(fx.mediaRows(old)[0]).toMatchObject({ status: 'expired', downloadUrl: null });
    await fx.service.waitForMessages([young], 60_000);
    expect(fx.mediaRows(young)[0]).toMatchObject({ status: 'ok' });
    expect(fx.requests.map((r) => r.url)).toEqual(['https://cdn.example/1/0']);
  });

  it('resolves waitForMessages at the timeout while a download hangs', async () => {
    fx.respond.next = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    const id = fx.addMessage([{}]);
    fx.service.enqueueMessage(id);
    let resolved = false;
    const waiting = fx.service.waitForMessages([id], 5000).then(() => {
      resolved = true;
    });
    await fx.clock.advanceBy(4999);
    expect(resolved).toBe(false);
    await fx.clock.advanceBy(1);
    await waiting;
    expect(resolved).toBe(true);
    expect(fx.mediaRows(id)[0]).toMatchObject({ status: 'pending' });

    // Stopping leaves the row pending for the next start.
    await fx.service.stop();
    expect(fx.mediaRows(id)[0]).toMatchObject({ status: 'pending' });
  });

  it('resolves waitForMessages at once for messages with nothing pending', async () => {
    await expect(fx.service.waitForMessages(['msg_unknown'], 5000)).resolves.toBeUndefined();
  });
});
