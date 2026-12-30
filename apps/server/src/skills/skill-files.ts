import path from 'node:path';
import { parseFrontmatter } from '@earendil-works/pi-coding-agent';
import type { GithubFile } from '../net/github.js';

export const SKILL_FILE = 'SKILL.md';
export const MAX_SKILL_FILES = 300;
export const MAX_SKILL_BYTES = 10_000_000;
const MAX_SKILL_FILE_BYTES = 256 * 1024;
/** Each listed skill's description is in every request, so a runaway one is refused. */
const MAX_DESCRIPTION_CHARS = 4000;
/** The Agent Skills rule for names, which are also folder names here. */
const SKILL_NAME = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** A folder with a SKILL.md, and everything below it. */
export interface SkillFolder {
  /** Below the listed folder; empty for that folder itself. */
  path: string;
  files: GithubFile[];
}

/** The skills among the files. One inside another's folder is part of that skill, as in pi. */
export function skillFoldersOf(files: readonly GithubFile[]): SkillFolder[] {
  const holding = files
    .filter((f) => path.posix.basename(f.path) === SKILL_FILE)
    .map((f) => path.posix.dirname(f.path))
    .map((dir) => (dir === '.' ? '' : dir))
    .sort((a, b) => a.length - b.length);
  const roots: string[] = [];
  for (const dir of holding) {
    if (!roots.some((root) => root === '' || dir.startsWith(`${root}/`))) roots.push(dir);
  }
  return roots.sort().map((root) => {
    const prefix = root === '' ? '' : `${root}/`;
    return {
      path: root,
      files: files
        .filter((f) => f.path.startsWith(prefix))
        .map((f) => ({ ...f, path: f.path.slice(prefix.length) }))
        .sort((a, b) => (a.path < b.path ? -1 : 1)),
    };
  });
}

/** Why the folder cannot be downloaded, from its list of files alone; null when it can. */
export function folderProblem(files: readonly GithubFile[]): string | null {
  if (files.length > MAX_SKILL_FILES) {
    return `有 ${files.length} 个文件，超过了 ${MAX_SKILL_FILES} 个`;
  }
  const bytes = files.reduce((sum, f) => sum + f.size, 0);
  if (bytes > MAX_SKILL_BYTES) {
    return `文件一共 ${(bytes / 1_000_000).toFixed(1)} MB，超过了 ${MAX_SKILL_BYTES / 1_000_000} MB`;
  }
  if (files.some((f) => f.path === SKILL_FILE && f.size > MAX_SKILL_FILE_BYTES)) {
    return `${SKILL_FILE} 太大`;
  }
  const unsafe = files.find((f) => !isPlainPath(f.path));
  if (unsafe) return `有不能用的文件名：${unsafe.path}`;
  return null;
}

/** Whether every part is an ordinary name, so the path stays inside the folder it is joined to. */
function isPlainPath(relative: string): boolean {
  return relative.split('/').every(
    (part) =>
      part !== '' &&
      part !== '.' &&
      part !== '..' &&
      // Separators and drive letters of the host, and control characters.
      !/[\\:\p{Cc}]/u.test(part),
  );
}

export interface SkillText {
  name: string;
  description: string;
  body: string;
  problem: string | null;
}

/**
 * What a SKILL.md says about itself. The folder's name stands in for a missing name and for one
 * that breaks the rules.
 */
export function readSkillText(text: string, folderName: string): SkillText {
  let frontmatter: Record<string, unknown>;
  let body: string;
  try {
    const parsed = parseFrontmatter(text);
    // YAML that is a list or a bare word has no fields to read.
    frontmatter = Object(parsed.frontmatter);
    body = parsed.body;
  } catch {
    return {
      name: folderName,
      description: '',
      body: text,
      problem: `${SKILL_FILE} 开头的信息格式不对`,
    };
  }
  const declared = typeof frontmatter.name === 'string' ? frontmatter.name.trim() : '';
  const name = SKILL_NAME.test(declared) ? declared : folderName;
  const description =
    typeof frontmatter.description === 'string' ? frontmatter.description.trim() : '';
  let problem: string | null = null;
  if (!SKILL_NAME.test(name)) problem = '名字只能用小写字母、数字和连字符';
  else if (description === '') problem = '没有写说明';
  else if (description.length > MAX_DESCRIPTION_CHARS) problem = '说明太长';
  return { name, description, body, problem };
}
