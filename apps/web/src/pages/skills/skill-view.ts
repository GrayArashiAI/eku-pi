import type { FoundSkillDto, SkillFileDto } from '@eku-pi/shared';

interface SkillPlace {
  repo: string;
  path: string;
  commit: string;
}

/** The skill's folder on GitHub, as it was at the commit that was downloaded. */
export function skillUrl({ repo, path, commit }: SkillPlace): string {
  return githubUrl(repo, 'tree', commit, path);
}

export function skillFileUrl({ repo, path, commit }: SkillPlace, file: string): string {
  return githubUrl(repo, 'blob', commit, path === '' ? file : `${path}/${file}`);
}

/** What changed in the repository between two downloads of a skill. */
export function compareUrl(repo: string, from: string, to: string): string {
  return `https://github.com/${repo}/compare/${from}...${to}`;
}

function githubUrl(repo: string, kind: 'tree' | 'blob', ref: string, path: string): string {
  const parts = path === '' ? [] : path.split('/').map(encodeURIComponent);
  return ['https://github.com', repo, kind, ref, ...parts].join('/');
}

/** Like git shows it. */
export function shortCommit(commit: string): string {
  return commit.slice(0, 7);
}

const SCRIPT = /\.(?:py|sh|bash|js|mjs|cjs|ts|rb|pl|ps1|bat)$/i;

/** Whether some of its files are meant to be run, which the sandbox cannot do with them. */
export function hasScripts(files: readonly SkillFileDto[]): boolean {
  return files.some((f) => SCRIPT.test(f.path));
}

/** What a link's skills start with: the only one that can be added is already chosen. */
export function initialChoice(found: readonly FoundSkillDto[]): string[] {
  const usable = found.filter((s) => s.problem === null);
  return usable.length === 1 ? usable.map((s) => s.path) : [];
}
