import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  SkillContentDto,
  SkillDto,
  SkillPreviewDto,
  SkillsResponse,
  SkillUpdateDto,
} from '@eku-pi/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { personaSkills, skills } from '../db/schema.js';
import { FakeGithub, skillText } from '../test-harness/fake-github.js';
import { strayFetch } from '../test-harness/fake-net.js';
import { createServerHarness, type ServerHarness } from '../test-harness/server-harness.js';

const REPO = 'someone/skills';

let tmpDir: string;
let github: FakeGithub;
let h: ServerHarness;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-skills-api-'));
  github = new FakeGithub();
  h = await createServerHarness({
    dataDir: tmpDir,
    sandboxFetch: strayFetch,
    githubFetch: github.fetch,
  });
  await h.login();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await h.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const contentOf = (skill: SkillDto | undefined) =>
  h.json<SkillContentDto>(`/api/skills/${skill?.id}/content`);

const addedDir = () => path.join(tmpDir, 'skills');
const storedDirs = () => (fs.existsSync(addedDir()) ? fs.readdirSync(addedDir()) : []);

async function createPersona(name: string): Promise<string> {
  const { body } = await h.json<{ id: string }>('/api/personas', 'POST', {
    name,
    systemPrompt: '你是测试角色',
  });
  return body.id;
}

async function list(): Promise<SkillDto[]> {
  return (await h.json<SkillsResponse>('/api/skills')).body.skills;
}

async function add(paths: string[], personaIds: string[] = [], commit?: string) {
  const { body } = await h.json<{ added: SkillDto[]; error?: string }>('/api/skills', 'POST', {
    repo: REPO,
    ref: 'main',
    commit: commit ?? (await latest()),
    paths,
    personaIds,
  });
  return body;
}

const latest = async () =>
  (await github.fetch(`https://api.github.com/repos/${REPO}/commits/HEAD`)).text();

function pushTwo(pdfBody = '# 第一版') {
  return github.push(REPO, {
    'README.md': '说明',
    'skills/pdf/SKILL.md': skillText('pdf', '处理 PDF 文件', pdfBody),
    'skills/pdf/scripts/fill.py': 'print(1)',
    'skills/web/SKILL.md': skillText('web-design', '做网页'),
  });
}

describe('GET /api/skills', () => {
  it('is empty until one is added', async () => {
    expect(await list()).toEqual([]);
    expect((await h.json('/api/skills/skl_none/content')).status).toBe(404);
  });

  it('needs a login', async () => {
    expect((await h.app.request('/api/skills')).status).toBe(401);
  });
});

describe('POST /api/skills/preview', () => {
  it('shows every skill a repository has, with its text and files', async () => {
    const commit = pushTwo();
    const { status, body } = await h.json<SkillPreviewDto>('/api/skills/preview', 'POST', {
      url: `https://github.com/${REPO}`,
    });
    expect(status).toBe(200);
    expect(body).toEqual({
      repo: REPO,
      ref: null,
      commit,
      skills: [
        {
          path: 'skills/pdf',
          name: 'pdf',
          description: '处理 PDF 文件',
          body: '# 第一版',
          files: [
            { path: 'SKILL.md', size: expect.any(Number) },
            { path: 'scripts/fill.py', size: 8 },
          ],
          problem: null,
        },
        expect.objectContaining({ path: 'skills/web', name: 'web-design' }),
      ],
    });
    expect(storedDirs()).toEqual([]);
  });

  it('follows a branch with slashes to a single folder', async () => {
    github.push(REPO, { 'a/b/SKILL.md': skillText('b', '说明') }, ['HEAD', 'feature/new']);
    const { body } = await h.json<SkillPreviewDto>('/api/skills/preview', 'POST', {
      url: `https://github.com/${REPO}/tree/feature/new/a/b`,
    });
    expect(body.ref).toBe('feature/new');
    expect(body.skills.map((s) => s.path)).toEqual(['a/b']);
  });

  it('says why a skill cannot be added', async () => {
    pushTwo();
    await add(['skills/pdf']);
    github.push(REPO, {
      'skills/pdf/SKILL.md': skillText('pdf', '处理 PDF 文件'),
      'y/SKILL.md': '# 没有说明',
      'z/SKILL.md': skillText('z', '说明'),
      'z/a\\b': '',
    });
    const { body } = await h.json<SkillPreviewDto>('/api/skills/preview', 'POST', {
      url: `https://github.com/${REPO}`,
    });
    expect(body.skills.map((s) => [s.name, s.problem])).toEqual([
      ['pdf', '已经有同名的 Skill'],
      ['y', '没有写说明'],
      ['z', '有不能用的文件名：a\\b'],
    ]);
  });

  it('refuses links without a skill, unknown refs and other sites', async () => {
    github.push(REPO, { 'README.md': '' });
    const preview = (url: string) =>
      h.json<{ error: string }>('/api/skills/preview', 'POST', { url });
    const empty = await preview(`https://github.com/${REPO}`);
    expect(empty.status).toBe(400);
    expect(empty.body.error).toContain('没有 Skill');
    expect((await preview(`https://github.com/${REPO}/tree/nope`)).body.error).toContain(
      '「nope」',
    );
    expect((await preview('https://example.com/a/b')).body.error).toContain('github.com');
  });
});

describe('adding a skill', () => {
  it('stores the files of the previewed commit and enables them for the chosen personas', async () => {
    const persona = await createPersona('甲');
    const commit = pushTwo();
    pushTwo('# 第二版');
    const invalidate = vi.spyOn(h.services.sessionManager, 'invalidate');
    const { added } = await add(['skills/pdf', 'skills/web'], [persona], commit);
    expect(added.map((s) => s.name)).toEqual(['pdf', 'web-design']);
    expect(invalidate.mock.calls).toEqual([[{ kind: 'persona', personaId: persona }]]);

    const stored = await list();
    expect(stored[0]).toMatchObject({
      name: 'pdf',
      repo: REPO,
      path: 'skills/pdf',
      ref: 'main',
      commit,
      personaIds: [persona],
    });
    const enabled = h.services.skills.enabledFor(persona);
    expect(enabled.map((s) => s.name)).toEqual(['pdf', 'web-design']);
    const dir = enabled[0]?.dir ?? '';
    expect(fs.readFileSync(path.join(dir, 'scripts', 'fill.py'), 'utf8')).toBe('print(1)');
    const { body } = await contentOf(stored[0]);
    expect(body.body).toBe('# 第一版');
    expect(body.files.map((f) => f.path)).toEqual(['SKILL.md', 'scripts/fill.py']);
  });

  it('adds nothing when one of them fails', async () => {
    pushTwo();
    github.corrupted.set('skills/web/SKILL.md', '改过的');
    expect((await add(['skills/pdf', 'skills/web'])).error).toContain('不完整');
    expect((await add(['skills/pdf', 'skills/none'])).error).toContain('skills/none');
    expect(await list()).toEqual([]);
    expect(storedDirs()).toEqual([]);
  });

  it('refuses a name that is taken and a persona that does not exist', async () => {
    pushTwo();
    await add(['skills/pdf']);
    expect((await add(['skills/pdf'])).error).toContain('已经有同名的 Skill');
    expect((await add(['skills/web'], ['per_none'])).error).toContain('角色不存在');
    expect((await list()).map((s) => s.name)).toEqual(['pdf']);
    expect(storedDirs()).toHaveLength(1);

    github.push(REPO, {
      'a/SKILL.md': skillText('same', '一'),
      'b/SKILL.md': skillText('same', '二'),
    });
    expect((await add(['a', 'b'])).error).toContain('重名');
    expect(storedDirs()).toHaveLength(1);
  });

  it('takes a repository that is itself a skill', async () => {
    github.push('someone/my-skill', { 'SKILL.md': '---\ndescription: 说明\n---\n正文' });
    const { body } = await h.json<SkillPreviewDto>('/api/skills/preview', 'POST', {
      url: 'https://github.com/someone/my-skill',
    });
    expect(body.skills).toMatchObject([{ path: '', name: 'my-skill', problem: null }]);
    const { status } = await h.json('/api/skills', 'POST', {
      repo: body.repo,
      ref: body.ref,
      commit: body.commit,
      paths: [''],
      personaIds: [],
    });
    expect(status).toBe(201);
    expect(await list()).toMatchObject([{ name: 'my-skill', path: '', ref: null }]);
  });
});

describe('changing a skill', () => {
  it('switches it per persona and starts new sessions only for those that changed', async () => {
    const [one, two] = [await createPersona('甲'), await createPersona('乙')];
    pushTwo();
    const [skill] = (await add(['skills/pdf'], [one])).added;
    const invalidate = vi.spyOn(h.services.sessionManager, 'invalidate');
    await h.json(`/api/skills/${skill?.id}`, 'PATCH', { personaIds: [one, two] });
    expect(invalidate.mock.calls).toEqual([[{ kind: 'persona', personaId: two }]]);
    await h.json(`/api/skills/${skill?.id}`, 'PATCH', { personaIds: [two] });
    expect(h.services.skills.enabledFor(one)).toEqual([]);
    expect(h.services.skills.enabledFor(two).map((s) => s.name)).toEqual(['pdf']);
    expect((await h.json('/api/skills/skl_none', 'PATCH', { personaIds: [] })).status).toBe(404);
  });

  it('downloads again only when the files of the skill changed', async () => {
    const persona = await createPersona('甲');
    const commit = pushTwo();
    const [skill] = (await add(['skills/pdf'], [persona])).added;
    const update = () =>
      h.json<SkillUpdateDto & { error?: string }>(`/api/skills/${skill?.id}/update`, 'POST');
    const invalidate = vi.spyOn(h.services.sessionManager, 'invalidate');
    const [before] = storedDirs();

    github.push(REPO, {
      'README.md': '只改了说明',
      'skills/pdf/SKILL.md': skillText('pdf', '处理 PDF 文件', '# 第一版'),
      'skills/pdf/scripts/fill.py': 'print(1)',
    });
    expect((await update()).body).toMatchObject({ updated: false, skill: { commit } });
    expect(storedDirs()).toEqual([before]);
    expect(invalidate).not.toHaveBeenCalled();

    const next = pushTwo('# 第二版');
    expect((await update()).body).toMatchObject({ updated: true, skill: { commit: next } });
    expect(storedDirs()).toHaveLength(1);
    expect(storedDirs()).not.toEqual([before]);
    expect(invalidate).toHaveBeenCalledTimes(1);
    const { body } = await contentOf(skill);
    expect(body.body).toBe('# 第二版');

    github.push(REPO, { 'README.md': '' });
    expect((await update()).body.error).toContain('已经没有这个 Skill');
    expect(await list()).toHaveLength(1);
  });

  it('downloads files that are gone from the disk', async () => {
    pushTwo();
    const [skill] = (await add(['skills/pdf'])).added;
    fs.rmSync(addedDir(), { recursive: true });
    expect((await contentOf(skill)).status).toBe(500);
    const { body } = await h.json<SkillUpdateDto>(`/api/skills/${skill?.id}/update`, 'POST');
    expect(body.updated).toBe(true);
    expect((await contentOf(skill)).status).toBe(200);
  });

  it('keeps the old version when the new one took a name in use', async () => {
    pushTwo();
    const [skill] = (await add(['skills/pdf', 'skills/web'])).added;
    github.push(REPO, { 'skills/pdf/SKILL.md': skillText('web-design', '改名') });
    const { status, body } = await h.json<{ error: string }>(
      `/api/skills/${skill?.id}/update`,
      'POST',
    );
    expect(status).toBe(409);
    expect(body.error).toContain('web-design');
    expect((await list()).map((s) => s.name)).toEqual(['pdf', 'web-design']);
    expect(storedDirs()).toHaveLength(2);
  });

  it('deletes the skill with its files and links', async () => {
    const persona = await createPersona('甲');
    pushTwo();
    const [skill] = (await add(['skills/pdf'], [persona])).added;
    const invalidate = vi.spyOn(h.services.sessionManager, 'invalidate');
    expect((await h.json(`/api/skills/${skill?.id}`, 'DELETE')).status).toBe(200);
    expect(invalidate.mock.calls).toEqual([[{ kind: 'persona', personaId: persona }]]);
    expect(storedDirs()).toEqual([]);
    expect(h.handle.db.select().from(skills).all()).toEqual([]);
    expect(h.handle.db.select().from(personaSkills).all()).toEqual([]);
  });
});

describe('removeStrays', () => {
  it('removes the directories no skill uses and nothing else', async () => {
    pushTwo();
    await add(['skills/pdf']);
    const [used] = storedDirs();
    fs.mkdirSync(path.join(addedDir(), 'skl_left_over'));
    fs.mkdirSync(path.join(addedDir(), 'other'));
    h.services.skills.removeStrays();
    expect(storedDirs().sort()).toEqual(['other', used].sort());
  });
});
