import { HttpError } from '../util/http-error.js';

const REPO = /^[\w-]{1,64}\/(?!\.{1,2}$)[\w.-]{1,100}$/;

/** What a github.com link names. */
export interface SkillLink {
  repo: string;
  /**
   * What follows `/tree/`: the branch, tag or commit, then the folder. The link does not tell
   * where one ends, since a branch name can have slashes. Empty for the repository itself.
   */
  refAndFolder: string[];
}

/** A link to a repository, to a folder in it, or to a SKILL.md, which stands for its folder. */
export function parseSkillLink(text: string): SkillLink {
  const typed = text.trim();
  let url: URL;
  let parts: string[];
  try {
    url = new URL(/^[a-z]+:\/\//i.test(typed) ? typed : `https://${typed}`);
    parts = url.pathname
      .split('/')
      .filter((part) => part !== '')
      .map(decodeURIComponent);
  } catch {
    throw new HttpError(400, '这不是一个链接');
  }
  if (!['github.com', 'www.github.com'].includes(url.hostname)) {
    throw new HttpError(400, '只能用 github.com 的链接');
  }
  const [owner = '', name = '', kind, ...rest] = parts;
  const repo = `${owner}/${name.replace(/\.git$/, '')}`;
  if (REPO.test(repo)) {
    if (kind === undefined) return { repo, refAndFolder: [] };
    if (kind === 'tree' && rest.length > 0) return { repo, refAndFolder: rest };
    if (kind === 'blob' && rest.length > 1 && rest.at(-1) === 'SKILL.md') {
      return { repo, refAndFolder: rest.slice(0, -1) };
    }
  }
  throw new HttpError(400, '链接要指向仓库、仓库里的文件夹或 SKILL.md');
}
