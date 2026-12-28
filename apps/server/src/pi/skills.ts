import fs from 'node:fs';
import path from 'node:path';
import {
  createSyntheticSourceInfo,
  type ReadOperations,
  type Skill,
} from '@earendil-works/pi-coding-agent';
import { detectMimeFromMagic, readFileHead, SNIFF_BYTES } from '../media/store.js';
import type { PersonaSkill } from '../skills/library.js';

/** Where the model sees the skills; the read tool resolves it the same way on every host. */
const SKILLS_VIRTUAL_ROOT = '/skills';

/**
 * The persona's skills as pi lists them. Their paths are `/skills/<name>`, so neither the prompt
 * nor the read tool ever sees a host path.
 */
export function listedSkills(skills: readonly PersonaSkill[]): Skill[] {
  return skills.map(({ name, description }) => {
    const baseDir = `${SKILLS_VIRTUAL_ROOT}/${name}`;
    const filePath = `${baseDir}/SKILL.md`;
    return {
      name,
      description,
      baseDir,
      filePath,
      sourceInfo: createSyntheticSourceInfo(filePath, { source: 'path', baseDir }),
      // Adding the skill to the persona is what allows it, whatever its front matter says.
      disableModelInvocation: false,
    };
  });
}

function accessDenied(target: string): Error {
  return Object.assign(new Error(`EACCES: permission denied, open '${target}'`), {
    code: 'EACCES',
  });
}

/**
 * `read` operations that serve `/skills/**` read-only from the host and send every other path to
 * the sandbox. `skills` is asked on every read, since an update moves a skill's files while the
 * session goes on. The read tool hands over absolute paths that are already normalized on the host
 * (`..` collapsed, `~` expanded to the host home), so the routing compares resolved paths and
 * never falls through to the host filesystem. There is deliberately no createReadStream: the read
 * tool would use it in place of readFile and bypass this routing.
 */
export function createCompositeReadOperations(
  skills: () => readonly PersonaSkill[],
  sandboxRead: ReadOperations | null,
): ReadOperations {
  const virtualRoot = path.resolve(SKILLS_VIRTUAL_ROOT);

  /** The host path for a `/skills` path, `null` for any other path. */
  const resolveSkillPath = async (absolutePath: string): Promise<string | null> => {
    const rel = path.relative(virtualRoot, path.resolve(absolutePath));
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
    const [name, ...inside] = rel.split(path.sep);
    const skill = skills().find((s) => s.name === name);
    if (!skill) throw accessDenied(absolutePath);
    let root: string;
    let real: string;
    try {
      root = await fs.promises.realpath(skill.dir);
      real = await fs.promises.realpath(path.join(root, ...inside));
    } catch {
      throw accessDenied(absolutePath);
    }
    if (real !== root && !real.startsWith(root + path.sep)) throw accessDenied(absolutePath);
    return real;
  };

  return {
    async readFile(absolutePath) {
      const hostPath = await resolveSkillPath(absolutePath);
      if (hostPath !== null) return fs.promises.readFile(hostPath);
      if (!sandboxRead) throw accessDenied(absolutePath);
      return sandboxRead.readFile(absolutePath);
    },
    async access(absolutePath) {
      const hostPath = await resolveSkillPath(absolutePath);
      if (hostPath !== null) return fs.promises.access(hostPath, fs.constants.R_OK);
      if (!sandboxRead) throw accessDenied(absolutePath);
      return sandboxRead.access(absolutePath);
    },
    async detectImageMimeType(absolutePath) {
      const hostPath = await resolveSkillPath(absolutePath);
      if (hostPath !== null) {
        const mime = detectMimeFromMagic(await readFileHead(hostPath, SNIFF_BYTES));
        return mime?.startsWith('image/') ? mime : null;
      }
      if (!sandboxRead) throw accessDenied(absolutePath);
      return sandboxRead.detectImageMimeType ? sandboxRead.detectImageMimeType(absolutePath) : null;
    },
  };
}
