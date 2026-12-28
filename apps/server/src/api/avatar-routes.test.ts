import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSandboxApp, createUnavailableRunner } from '@eku-pi/sandbox';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { IdentityRepository } from '../db/identity.js';
import { accounts, userMappings } from '../db/schema.js';
import { FakeHopClient, FakeResolver } from '../test-harness/fake-net.js';
import { JudgmentFixture } from '../test-harness/judgment-fixture.js';
import { solidPng } from '../test-harness/media-fixtures.js';
import {
  createServerHarness,
  type ServerHarness,
  TEST_SANDBOX_TOKEN,
} from '../test-harness/server-harness.js';
import { VirtualClock } from '../util/virtual-clock.js';

const HOST = 'thirdqq.qlogo.cn';
const NOW = Date.parse('2026-12-25T00:00:00Z');

let tmpDir: string;
let h: ServerHarness;
let hop: FakeHopClient;
let fx: JudgmentFixture;

const avatarUrl = (openid: string) => `https://${HOST}/qqapp/1020/${openid}/100`;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-avatar-api-'));
  const workspacesRoot = path.join(tmpDir, 'workspaces');
  fs.mkdirSync(workspacesRoot);
  const sandbox = createSandboxApp({
    workspacesRoot,
    authToken: TEST_SANDBOX_TOKEN,
    runner: createUnavailableRunner('no isolation in tests'),
    maxReadBytes: 1_000_000,
  });
  const picture = {
    status: 200,
    headers: { 'content-type': 'image/jpeg' },
    body: await solidPng(8, 8, [1, 2, 3]),
  };
  hop = new FakeHopClient({
    [avatarUrl('OPENID_NEW')]: picture,
    [avatarUrl('OPENID_BOT')]: picture,
    [avatarUrl('OPENID_GONE')]: { status: 404 },
    [avatarUrl('OPENID_TEXT')]: { ...picture, body: 'no picture' },
  });
  fx = JudgmentFixture.create({ now: NOW });
  h = await createServerHarness({
    dataDir: tmpDir,
    sandboxFetch: async (url, init) => sandbox.request(url, init),
    handle: fx.handle,
    clock: new VirtualClock(NOW, { autoAdvanceSleep: true }),
    hostResolver: new FakeResolver({ [HOST]: ['93.184.216.34'] }),
    hopClient: hop,
  });
  await h.login();
});

afterEach(async () => {
  await h.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function addAccount(): Promise<string> {
  const res = await h.request('/api/accounts', 'POST', {
    name: '小机器人',
    appId: '1020',
    appSecret: 'secret',
  });
  expect(res.status).toBe(201);
  const { accounts: rows } = (await (await h.request('/api/accounts')).json()) as {
    accounts: Array<{ id: string; appId: string | null }>;
  };
  return rows.find((a) => a.appId === '1020')?.id as string;
}

it('serves the picture of a user under the id seen last, by user id and by short id', async () => {
  const accountId = await addAccount();
  const userId = fx.member({ nickname: '阿澄' });
  const identities = new IdentityRepository(fx.handle);
  // Only known on an account without avatars so far.
  expect((await h.request(`/api/users/${userId}/avatar`)).status).toBe(404);

  fx.handle.db
    .update(userMappings)
    .set({ unionOpenid: 'UNION' })
    .where(eq(userMappings.userId, userId))
    .run();
  const see = (platformUserId: string, now: number) =>
    identities.resolveOrCreateUser({ accountId, platformUserId, unionOpenid: 'UNION', now });
  see('OPENID_OLD', NOW + 1);
  see('OPENID_NEW', NOW + 2);

  for (const url of [
    `/api/users/${userId}/avatar`,
    `/api/groups/${fx.view.groupId}/members/u1/avatar`,
  ]) {
    const res = await h.request(url);
    expect(res.status).toBe(200);
    // What the bytes are counts, whatever the server called them.
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('cache-control')).toBe('private, max-age=86400');
  }
  // Both addresses mean one picture, fetched once a day.
  expect(hop.urls.length).toBe(1);
  await h.clock.sleep(86_400_000);
  expect((await h.request(`/api/users/${userId}/avatar`)).status).toBe(200);
  expect(hop.urls.length).toBe(2);
  for (const uid of ['u9', 'self', '1']) {
    const res = await h.request(`/api/groups/${fx.view.groupId}/members/${uid}/avatar`);
    expect(res.status).toBe(404);
  }
  expect((await h.request('/api/users/nobody/avatar')).status).toBe(404);

  see('OPENID_GONE', NOW + 3);
  expect((await h.request(`/api/users/${userId}/avatar`)).status).toBe(502);
  expect((await h.request(`/api/users/${userId}/avatar`)).status).toBe(502);
  // A failure is not kept.
  expect(hop.urls.length).toBe(4);
  see('OPENID_TEXT', NOW + 4);
  expect((await h.request(`/api/users/${userId}/avatar`)).status).toBe(502);
});

it('serves the picture of a bot once it knows its own id', async () => {
  const accountId = await addAccount();
  const url = `/api/accounts/${accountId}/avatar`;
  expect((await h.request(url)).status).toBe(404);
  const set = (values: Partial<typeof accounts.$inferInsert>) =>
    fx.handle.db.update(accounts).set(values).where(eq(accounts.id, accountId)).run();
  set({ selfMentionIdsJson: '["OPENID_BOT"]' });
  expect((await h.request(url)).status).toBe(200);
  set({ credentialsEnc: 'broken' });
  expect((await h.request(url)).status).toBe(404);
});
