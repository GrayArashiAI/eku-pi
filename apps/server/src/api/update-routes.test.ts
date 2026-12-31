import { REPOSITORY, type UpdateStatusDto } from '@eku-pi/shared';
import { expect, it } from 'vitest';
import { loggedIn } from '../test-harness/api-fixture.js';
import { FakeGithub } from '../test-harness/fake-github.js';
import { FakeUpdater } from '../test-harness/fake-updater.js';
import { VERSION } from '../version.js';

const NOTHING_YET: UpdateStatusDto = {
  current: VERSION,
  available: null,
  checkedAt: null,
  canInstall: false,
  sandboxOutdated: false,
  canUpdateSandbox: false,
  installing: false,
  installError: null,
};
const [major, minor, patch] = VERSION.split('.').map(Number);
const NEXT_PATCH = `${major}.${minor}.${Number(patch) + 1}`;
const NEXT_MINOR = `${major}.${Number(minor) + 1}.0`;

it('checks for a new version when asked, and says why it cannot', async () => {
  const github = new FakeGithub();
  const h = await loggedIn({ githubFetch: github.fetch });
  expect(await h.json('/api/update')).toEqual({ status: 200, body: NOTHING_YET });
  expect(github.calls).toEqual([]);

  github.answer = () => Promise.reject(new TypeError('fetch failed'));
  expect(await h.json('/api/update/check', 'POST')).toEqual({
    status: 400,
    body: { error: '连不上 GitHub，请稍后再试' },
  });

  github.answer = null;
  github.releases.set(REPOSITORY, `v${NEXT_PATCH}`);
  const checked = await h.json<UpdateStatusDto>('/api/update/check', 'POST');
  expect(checked.body).toEqual({
    ...NOTHING_YET,
    available: NEXT_PATCH,
    checkedAt: h.clock.now(),
  });
  expect((await h.json('/api/update')).body).toEqual(checked.body);
  const { unread } = (await h.json<{ unread: { code: string }[] }>('/api/alerts')).body;
  expect(unread.map((a) => a.code)).toEqual(['UPDATE_AVAILABLE']);

  // Without an updater container nothing can be installed from the page.
  expect((await h.json('/api/update/install', 'POST')).status).toBe(409);
});

it('installs a patch release through the updater container', async () => {
  const github = new FakeGithub();
  const updater = new FakeUpdater('updater-token');
  const h = await loggedIn({
    githubFetch: github.fetch,
    updaterFetch: updater.fetch,
    configEnv: { UPDATER_TOKEN: 'updater-token' },
  });
  expect((await h.json('/api/update')).body).toEqual(NOTHING_YET);
  expect((await h.json('/api/update/install', 'POST')).status).toBe(409);

  github.releases.set(REPOSITORY, `v${NEXT_MINOR}`);
  const byHand = await h.json<UpdateStatusDto>('/api/update/check', 'POST');
  expect(byHand.body).toMatchObject({ available: NEXT_MINOR, canInstall: false });
  expect((await h.json('/api/update/install', 'POST')).status).toBe(409);
  expect(updater.calls).toEqual([]);

  github.releases.set(REPOSITORY, `v${NEXT_PATCH}`);
  const found = await h.json<UpdateStatusDto>('/api/update/check', 'POST');
  expect(found.body).toMatchObject({ available: NEXT_PATCH, canInstall: true, installing: false });

  const started = await h.json<UpdateStatusDto>('/api/update/install', 'POST');
  expect(started.body).toMatchObject({ installing: true, installError: null });
  expect((await h.json('/api/update')).body).toMatchObject({ installing: true });

  updater.finish(h.clock.now(), { skipped: 2 });
  expect((await h.json<UpdateStatusDto>('/api/update')).body).toMatchObject({
    canInstall: true,
    installing: false,
    installError: expect.stringContaining('新版本下载失败'),
  });
});

it('updates a sandbox that an update of the server left behind', async () => {
  const updater = new FakeUpdater('updater-token');
  let version: string | null = null;
  const h = await loggedIn({
    updaterFetch: updater.fetch,
    sandboxVersion: () => version,
    configEnv: { UPDATER_TOKEN: 'updater-token' },
  });
  const left = { canInstall: false, sandboxOutdated: true, canUpdateSandbox: true };
  expect((await h.json('/api/update')).body).toMatchObject(left);

  const started = await h.json<UpdateStatusDto>('/api/update/install', 'POST');
  expect(started.body).toMatchObject({ installing: true, sandboxOutdated: false });

  version = VERSION;
  await h.clock.advanceBy(30_000);
  updater.finish(h.clock.now(), { updated: 1 });
  expect((await h.json('/api/update')).body).toEqual(NOTHING_YET);
  expect((await h.json('/api/update/install', 'POST')).status).toBe(409);
});

it('says that the sandbox has another version without an updater container', async () => {
  const h = await loggedIn({ sandboxVersion: () => '0.0.1' });
  expect((await h.json('/api/update')).body).toEqual({ ...NOTHING_YET, sandboxOutdated: true });
  expect((await h.json('/api/update/install', 'POST')).status).toBe(409);
});
