import { createSandboxApp, createUnavailableRunner, type PageBrowser } from '@eku-pi/sandbox';
import type { SandboxHealthStatus } from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import { BrowserError, SandboxBrowser } from './browser.js';

const TOKEN = 'test-sandbox-secret';
const REQ = { url: 'https://a.example/', timeoutMs: 1000 };

/** The client in front of the sandbox's own routes. */
function setup(browser: PageBrowser, health?: SandboxHealthStatus) {
  const app = createSandboxApp({
    workspacesRoot: '/unused',
    authToken: TOKEN,
    runner: createUnavailableRunner('none'),
    maxReadBytes: 1,
    browser,
  });
  return new SandboxBrowser({
    baseUrl: 'http://sandbox.test',
    authToken: TOKEN,
    health: {
      get: async () => health ?? { reachable: false, error: 'not asked', checkedAt: 0 },
    },
    fetchImpl: async (url, init) => app.request(url, init),
  });
}

describe('SandboxBrowser', () => {
  const signal = new AbortController().signal;

  it('returns what the browser of the sandbox gives', async () => {
    const browser = setup({
      page: async ({ url }) => ({ finalUrl: url, html: '<p>好</p>', truncated: false }),
      reply: async ({ path, query }) => ({ body: `${path} ${query.id}` }),
    });
    expect(await browser.page({ ...REQ, maxBytes: 10 }, signal)).toEqual({
      finalUrl: REQ.url,
      html: '<p>好</p>',
      truncated: false,
    });
    expect(await browser.reply({ ...REQ, path: '/a', query: { id: '7' } }, signal)).toEqual({
      body: '/a 7',
    });
  });

  it('fails with a BrowserError that says why, and an abort with its own reason', async () => {
    const failing = setup({
      page: () => Promise.reject(new Error('boom')),
      reply: () => new Promise(() => {}),
    });
    const page = failing.page({ ...REQ, maxBytes: 10 }, signal);
    await expect(page).rejects.toThrow(new BrowserError('boom'));

    const caller = new AbortController();
    const down = new SandboxBrowser({
      baseUrl: 'http://sandbox.test',
      authToken: TOKEN,
      health: { get: async () => ({ reachable: false, error: '', checkedAt: 0 }) },
      fetchImpl: () => Promise.reject(new TypeError('fetch failed')),
    });
    const refused = down.page({ ...REQ, maxBytes: 10 }, caller.signal);
    await expect(refused).rejects.toThrow(new BrowserError('fetch failed'));
    caller.abort(new Error('halted'));
    const halted = down.page({ ...REQ, maxBytes: 10 }, caller.signal);
    await expect(halted).rejects.toThrow('halted');
  });

  it('is there when the sandbox answers and says so', async () => {
    const unused = { page: () => Promise.reject(), reply: () => Promise.reject() };
    const up = {
      reachable: true as const,
      isolation: {
        available: true,
        reason: null,
        landlockAbi: 6,
        tcpPorts: true,
        signalScope: true,
      },
      version: null,
      commandBrowser: false,
      memoryLimitBytes: null,
      checkedAt: 0,
    };
    expect(await setup(unused).available()).toBe(false);
    expect(await setup(unused, { ...up, browser: false }).available()).toBe(false);
    expect(await setup(unused, { ...up, browser: true }).available()).toBe(true);
  });
});
