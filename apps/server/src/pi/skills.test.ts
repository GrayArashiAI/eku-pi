import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createReadToolDefinition,
  formatSkillsForPrompt,
  type ReadOperations,
} from '@earendil-works/pi-coding-agent';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PersonaSkill } from '../skills/library.js';
import { createCompositeReadOperations, listedSkills } from './skills.js';

const PDF_TEXT = '---\nname: pdf\ndescription: 处理 PDF\n---\n\n# 处理 PDF\n';

let root: string;
let pdf: PersonaSkill;
const skills = () => [pdf];

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-skills-'));
  const dir = path.join(root, 'skl_1');
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), PDF_TEXT);
  fs.writeFileSync(path.join(dir, 'docs', 'forms.md'), '填表');
  fs.writeFileSync(path.join(root, 'secret.txt'), '别的文件');
  pdf = { name: 'pdf', description: '处理 PDF', dir };
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** A sandbox stub that records every path it is asked about. */
function recordingSandbox(): { ops: ReadOperations; paths: string[] } {
  const paths: string[] = [];
  return {
    paths,
    ops: {
      async readFile(p) {
        paths.push(p);
        return Buffer.from('from sandbox');
      },
      async access(p) {
        paths.push(p);
      },
    },
  };
}

async function runRead(ops: ReadOperations, filePath: string) {
  const tool = createReadToolDefinition('/workspaces/ent_test', { operations: ops });
  return tool.execute('call_1', { path: filePath }, undefined, undefined, {
    cwd: '/workspaces/ent_test',
  } as Parameters<typeof tool.execute>[4]);
}

function resultText(result: Awaited<ReturnType<typeof runRead>>): string {
  return result.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
}

describe('listedSkills', () => {
  it('names them in the prompt at /skills paths, never at the host path', () => {
    const prompt = formatSkillsForPrompt(listedSkills(skills()), 'read');
    expect(prompt).toContain('<description>处理 PDF</description>');
    expect(prompt).toContain('<location>/skills/pdf/SKILL.md</location>');
    expect(prompt).not.toContain('skl_1');
    expect(formatSkillsForPrompt(listedSkills([]), 'read')).toBe('');
  });
});

describe('createCompositeReadOperations', () => {
  it('serves /skills from the host through the real read tool', async () => {
    const sandbox = recordingSandbox();
    const ops = createCompositeReadOperations(skills, sandbox.ops);
    expect(resultText(await runRead(ops, '/skills/pdf/SKILL.md'))).toContain('# 处理 PDF');
    expect(resultText(await runRead(ops, '/skills/pdf/docs/forms.md'))).toBe('填表');
    expect(sandbox.paths).toEqual([]);

    const direct = await ops.readFile(path.resolve('/skills/pdf/SKILL.md'));
    expect(direct.toString('utf8')).toBe(PDF_TEXT);
  });

  it('takes only a picture of a skill for an image', async () => {
    const { ops, paths } = recordingSandbox();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    fs.writeFileSync(path.join(pdf.dir, 'docs', 'form.png'), png);
    fs.writeFileSync(path.join(pdf.dir, 'docs', 'clip.mp4'), '\0\0\0\x18ftypisom');
    const mimeOf = (name: string) =>
      createCompositeReadOperations(skills, ops).detectImageMimeType?.(
        path.resolve('/skills/pdf/docs', name),
      );
    expect(await mimeOf('form.png')).toBe('image/png');
    expect(await mimeOf('clip.mp4')).toBeNull();
    expect(await mimeOf('forms.md')).toBeNull();
    expect(paths).toEqual([]);
  });

  it('looks the skills up again on every read', async () => {
    let listed = [pdf];
    const ops = createCompositeReadOperations(() => listed, null);
    const target = path.resolve('/skills/pdf/docs/forms.md');
    await ops.access(target);
    listed = [{ ...pdf, dir: path.join(pdf.dir, 'docs') }];
    await expect(ops.access(target)).rejects.toMatchObject({ code: 'EACCES' });
    await ops.access(path.resolve('/skills/pdf/forms.md'));
  });

  it('never reads the host outside /skills', async () => {
    const denied = createCompositeReadOperations(skills, null);
    for (const p of [
      path.resolve('/skills/../etc/passwd'),
      path.join(os.homedir(), 'x'),
      path.resolve('/skills-other/a'),
    ]) {
      await expect(denied.readFile(p)).rejects.toMatchObject({ code: 'EACCES' });
      await expect(denied.access(p)).rejects.toMatchObject({ code: 'EACCES' });
    }

    const sandbox = recordingSandbox();
    const routed = createCompositeReadOperations(skills, sandbox.ops);
    const outside = await runRead(routed, '/skills/../etc/passwd');
    expect(resultText(outside)).toBe('from sandbox');
    const home = await runRead(routed, '~/x');
    expect(resultText(home)).toBe('from sandbox');
    expect(sandbox.paths).toContain(path.resolve('/etc/passwd'));
    expect(sandbox.paths).toContain(path.join(os.homedir(), 'x'));
  });

  it('denies what is in no skill under /skills instead of asking the sandbox', async () => {
    const sandbox = recordingSandbox();
    const ops = createCompositeReadOperations(skills, sandbox.ops);
    fs.symlinkSync(root, path.join(pdf.dir, 'up'), 'junction');
    for (const p of [
      '/skills',
      '/skills/nope/SKILL.md',
      '/skills/skl_1/SKILL.md',
      '/skills/pdf/none.md',
      '/skills/pdf/up/secret.txt',
    ]) {
      await expect(ops.readFile(path.resolve(p)), p).rejects.toMatchObject({ code: 'EACCES' });
    }
    expect(sandbox.paths).toEqual([]);
  });

  it('has no createReadStream', () => {
    const ops = createCompositeReadOperations(skills, recordingSandbox().ops);
    expect('createReadStream' in ops).toBe(false);
  });
});
