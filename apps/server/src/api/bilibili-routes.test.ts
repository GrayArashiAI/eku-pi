import type { BilibiliStatusDto } from '@eku-pi/shared';
import { describe, expect, it, vi } from 'vitest';
import { serve } from '../test-harness/process-api-fixture.js';
import { TEST_YTDLP_VERSION } from '../test-harness/server-harness.js';

/** A made-up value in the cookie's format. */
const SESS_VALUE = 'f4k3s3ss%2C1767225600%2Cab*cd';
/** What the runner puts before a request's own arguments. */
const PREFIX = [
  '--ignore-config',
  '--no-cache-dir',
  '--no-progress',
  '--encoding',
  'utf-8',
  '--sleep-requests',
  '0.5',
];

describe('/api/bilibili', () => {
  it('reports yt-dlp, ffmpeg and the login without the stored value', async () => {
    const h = await serve();
    const empty = await h.json<BilibiliStatusDto>('/api/bilibili/status');
    expect(empty).toEqual({
      status: 200,
      body: {
        ytDlp: {
          available: true,
          version: TEST_YTDLP_VERSION,
          error: null,
          checkedAt: h.clock.now(),
          lastSpawnError: null,
        },
        ffmpeg: { available: true },
        sessdata: { configured: false, mask: null, updatedAt: null, expiredAt: null },
        blockedUntil: null,
        searchBlockedUntil: null,
      },
    });

    const put = await h.request('/api/bilibili/sessdata', 'PUT', { value: SESS_VALUE });
    expect(put.status).toBe(200);
    const putText = await put.text();
    expect(putText).not.toContain(SESS_VALUE);
    const saved = (JSON.parse(putText) as BilibiliStatusDto).sessdata;
    expect(saved).toEqual({
      configured: true,
      mask: expect.any(String),
      updatedAt: h.clock.now(),
      expiredAt: null,
    });
    expect(saved.mask).not.toBe(SESS_VALUE);

    const got = await h.request('/api/bilibili/status');
    expect(await got.text()).not.toContain(SESS_VALUE);
    expect(h.services.sessdata.current()).toEqual({
      state: 'valid',
      value: SESS_VALUE,
      updatedAt: h.clock.now(),
    });

    const deleted = await h.json<BilibiliStatusDto>('/api/bilibili/sessdata', 'DELETE');
    expect(deleted.body.sessdata).toEqual({
      configured: false,
      mask: null,
      updatedAt: null,
      expiredAt: null,
    });
    expect(h.services.sessdata.current()).toEqual({ state: 'missing' });
  });

  it('refuses a value that could break the cookie line, and never echoes it', async () => {
    const h = await serve();
    for (const value of ['abc\tdef', 'abc\ndef', 'abc def', 'abc;def', '', 'a'.repeat(513)]) {
      const res = await h.request('/api/bilibili/sessdata', 'PUT', { value });
      expect(res.status, JSON.stringify(value)).toBe(400);
      const text = await res.text();
      if (value.length > 1) expect(text).not.toContain(value);
    }
    expect(
      (await h.request('/api/bilibili/sessdata', 'PUT', { value: 'abc', extra: 1 })).status,
    ).toBe(400);
    expect(h.services.sessdata.current()).toEqual({ state: 'missing' });
  });

  it('clears the expired mark when a new value is set', async () => {
    const h = await serve();
    await h.request('/api/bilibili/sessdata', 'PUT', { value: SESS_VALUE });
    h.services.sessdata.markExpired(h.clock.now());
    const expired = await h.json<BilibiliStatusDto>('/api/bilibili/status');
    expect(expired.body.sessdata.expiredAt).toBe(h.clock.now());

    const renewed = await h.json<BilibiliStatusDto>('/api/bilibili/sessdata', 'PUT', {
      value: `${SESS_VALUE}x`,
    });
    expect(renewed.body.sessdata.expiredAt).toBeNull();
    expect(h.services.sessdata.current()).toEqual({
      state: 'valid',
      value: `${SESS_VALUE}x`,
      updatedAt: h.clock.now(),
    });
  });

  it('rebuilds runtimes when a login appears or goes, and not when it is replaced', async () => {
    const h = await serve();
    const invalidate = vi.spyOn(h.services.sessionManager, 'invalidate');
    await h.request('/api/bilibili/sessdata', 'DELETE');
    expect(invalidate).not.toHaveBeenCalled();
    await h.request('/api/bilibili/sessdata', 'PUT', { value: SESS_VALUE });
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenLastCalledWith({ kind: 'all' });
    await h.request('/api/bilibili/sessdata', 'PUT', { value: SESS_VALUE });
    expect(invalidate).toHaveBeenCalledTimes(1);
    await h.request('/api/bilibili/sessdata', 'DELETE');
    expect(invalidate).toHaveBeenCalledTimes(2);
  });

  it('probes again, clears the last spawn error, and rebuilds runtimes only when availability changes', async () => {
    const enoent = Object.assign(new Error('spawn yt-dlp ENOENT'), { code: 'ENOENT' });
    const h = await serve([
      { args: ['--version'], stdout: `${TEST_YTDLP_VERSION}\n` },
      { args: PREFIX, spawnError: enoent },
      { args: ['--version'], stdout: `${TEST_YTDLP_VERSION}\n` },
      { args: ['--version'], spawnError: enoent },
      { args: ['--version'], spawnError: enoent },
      { args: ['--version'], stdout: '2027.01.01\n' },
    ]);
    const invalidate = vi.spyOn(h.services.sessionManager, 'invalidate');

    // A run that fails to start after the good probe.
    const run = await h.services.ytDlp.run(
      { args: [], mode: 'video', useLogin: false, timeoutMs: 60_000 },
      async () => null,
    );
    expect(run).toMatchObject({ ok: false, failure: 'unavailable' });
    const before = await h.json<BilibiliStatusDto>('/api/bilibili/status');
    expect(before.body.ytDlp).toMatchObject({
      available: true,
      lastSpawnError: 'spawn yt-dlp ENOENT',
    });

    const same = await h.json<BilibiliStatusDto>('/api/bilibili/probe', 'POST');
    expect(same.body.ytDlp).toMatchObject({ available: true, lastSpawnError: null });
    expect(invalidate).not.toHaveBeenCalled();

    const lost = await h.json<BilibiliStatusDto>('/api/bilibili/probe', 'POST');
    expect(lost.body.ytDlp).toMatchObject({
      available: false,
      version: null,
      error: 'spawn yt-dlp ENOENT',
    });
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenLastCalledWith({ kind: 'all' });

    await h.json('/api/bilibili/probe', 'POST');
    expect(invalidate).toHaveBeenCalledTimes(1);

    const back = await h.json<BilibiliStatusDto>('/api/bilibili/probe', 'POST');
    expect(back.body.ytDlp).toMatchObject({ available: true, version: '2027.01.01' });
    expect(invalidate).toHaveBeenCalledTimes(2);
  });
});
