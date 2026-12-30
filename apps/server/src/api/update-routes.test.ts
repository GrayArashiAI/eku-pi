import { REPOSITORY, type UpdateStatusDto } from '@eku-pi/shared';
import { expect, it } from 'vitest';
import { loggedIn } from '../test-harness/api-fixture.js';
import { FakeGithub } from '../test-harness/fake-github.js';
import { VERSION } from '../version.js';

it('checks for a new version when asked, and says why it cannot', async () => {
  const github = new FakeGithub();
  const h = await loggedIn({ githubFetch: github.fetch });
  const before = { current: VERSION, available: null, checkedAt: null };
  expect(await h.json('/api/update')).toEqual({ status: 200, body: before });
  expect(github.calls).toEqual([]);

  github.answer = () => Promise.reject(new TypeError('fetch failed'));
  expect(await h.json('/api/update/check', 'POST')).toEqual({
    status: 400,
    body: { error: '连不上 GitHub，请稍后再试' },
  });

  github.answer = null;
  github.releases.set(REPOSITORY, 'v999.0.0');
  const checked = await h.json<UpdateStatusDto>('/api/update/check', 'POST');
  expect(checked.body).toEqual({
    current: VERSION,
    available: '999.0.0',
    checkedAt: h.clock.now(),
  });
  expect((await h.json('/api/update')).body).toEqual(checked.body);
  const { unread } = (await h.json<{ unread: { code: string }[] }>('/api/alerts')).body;
  expect(unread.map((a) => a.code)).toEqual(['UPDATE_AVAILABLE']);
});
