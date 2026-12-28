import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSandboxApp, createUnavailableRunner } from '@eku-pi/sandbox';
import { afterEach, beforeEach } from 'vitest';
import { VirtualClock } from '../util/virtual-clock.js';
import { FakeProcessRunner, type FakeProcessScript } from './fake-process.js';
import { createServerHarness, type ServerHarness, TEST_SANDBOX_TOKEN } from './server-harness.js';

let tmpDir: string;
const harnesses: ServerHarness[] = [];

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-external-api-'));
});

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

export async function serve(scripts?: FakeProcessScript[]): Promise<ServerHarness> {
  const workspacesRoot = path.join(tmpDir, 'workspaces');
  fs.mkdirSync(workspacesRoot, { recursive: true });
  const sandbox = createSandboxApp({
    workspacesRoot,
    authToken: TEST_SANDBOX_TOKEN,
    runner: createUnavailableRunner('no isolation in tests'),
    maxReadBytes: 1_000_000,
  });
  const clock = new VirtualClock(undefined, { autoAdvanceSleep: true });
  const h = await createServerHarness({
    dataDir: tmpDir,
    sandboxFetch: async (url, init) => sandbox.request(url, init),
    clock,
    ...(scripts ? { processRunner: new FakeProcessRunner(clock, scripts).run } : {}),
  });
  harnesses.push(h);
  await h.login();
  return h;
}
