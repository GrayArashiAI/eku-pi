import crypto from 'node:crypto';
import { z } from 'zod';
import type { Clock } from '../util/clock.js';
import type { FetchLike } from '../util/fetch.js';
import { HttpError } from '../util/http-error.js';

const API = 'https://api.github.com';
const RAW = 'https://raw.githubusercontent.com';
const TIMEOUT_MS = 30_000;
const COMMIT = /^[0-9a-f]{40}$/;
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

/** A file, by its path inside the folder that was listed, with its git blob hash. */
export interface GithubFile {
  path: string;
  sha: string;
  size: number;
}

const treeSchema = z.object({
  truncated: z.boolean(),
  tree: z.array(
    z.object({
      path: z.string(),
      mode: z.string(),
      type: z.string(),
      sha: z.string(),
      size: z.number().optional(),
    }),
  ),
});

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

/** Reads public repositories, without a token. */
export class GithubClient {
  constructor(private readonly opts: { fetch: FetchLike; clock: Clock }) {}

  /** The commit a branch, tag or commit stands for; null when the repository has no such ref. */
  async resolveCommit(repo: string, ref: string): Promise<string | null> {
    const res = await this.get(`${API}/repos/${repo}/commits/${encodeURIComponent(ref)}`, {
      accept: 'application/vnd.github.sha',
    });
    if (res.status === 422) return null;
    if (res.status === 404) {
      throw new HttpError(400, `找不到仓库 ${repo}，它可能不存在，或者不是公开的`);
    }
    if (res.status === 409) throw new HttpError(400, `仓库 ${repo} 是空的`);
    await this.requireOk(res);
    const commit = (await res.text()).trim();
    if (!COMMIT.test(commit)) throw new HttpError(400, 'GitHub 返回的内容看不懂');
    return commit;
  }

  /** The regular files below a folder; links and submodules are left out. */
  async listFiles(repo: string, commit: string, folder: string): Promise<GithubFile[]> {
    const whole = await this.tree(repo, commit, true);
    if (!whole.truncated) {
      const prefix = folder === '' ? '' : `${folder}/`;
      return regularFiles(whole.tree)
        .filter((f) => f.path.startsWith(prefix))
        .map((f) => ({ ...f, path: f.path.slice(prefix.length) }));
    }
    // GitHub cuts the list of a very large repository, so the folder is looked up level by level.
    if (folder === '') {
      throw new HttpError(400, '这个仓库太大，请用指向某个文件夹的链接');
    }
    let sha = commit;
    for (const name of folder.split('/')) {
      const level = await this.tree(repo, sha, false);
      const next = level.tree.find((entry) => entry.type === 'tree' && entry.path === name);
      if (!next) return [];
      sha = next.sha;
    }
    const inside = await this.tree(repo, sha, true);
    if (inside.truncated) {
      throw new HttpError(400, '这个文件夹太大，请用指向单个 Skill 的链接');
    }
    return regularFiles(inside.tree);
  }

  /** One file at a commit, checked against its git hash. */
  async download(repo: string, commit: string, path: string, sha: string): Promise<Buffer> {
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    const res = await this.get(`${RAW}/${repo}/${commit}/${encoded}`, {});
    await this.requireOk(res);
    const bytes = await this.body(res);
    const hash = crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes);
    if (hash.digest('hex') !== sha) throw new HttpError(400, `下载的 ${path} 不完整，请再试一次`);
    return bytes;
  }

  private async tree(repo: string, sha: string, recursive: boolean) {
    const res = await this.get(
      `${API}/repos/${repo}/git/trees/${sha}${recursive ? '?recursive=1' : ''}`,
      { accept: 'application/vnd.github+json' },
    );
    if (res.status === 404) throw new HttpError(400, `仓库 ${repo} 里没有这个版本`);
    await this.requireOk(res);
    try {
      return treeSchema.parse(JSON.parse((await this.body(res)).toString('utf8')));
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, 'GitHub 返回的内容看不懂');
    }
  }

  private async get(url: string, headers: Record<string, string>): Promise<Response> {
    try {
      return await this.opts.fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new HttpError(400, '连不上 GitHub，请稍后再试');
    }
  }

  private async body(res: Response): Promise<Buffer> {
    try {
      return Buffer.from(await res.arrayBuffer());
    } catch {
      throw new HttpError(400, '从 GitHub 下载时断开了，请再试一次');
    }
  }

  private async requireOk(res: Response): Promise<void> {
    if (res.ok) return;
    await res.body?.cancel();
    const limited =
      res.status === 429 ||
      (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0');
    if (!limited) throw new HttpError(400, `GitHub 返回了错误（HTTP ${res.status}）`);
    const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
    const minutes = Math.ceil((reset - this.opts.clock.now()) / 60_000);
    throw new HttpError(
      400,
      `GitHub 限制了访问次数，请${minutes > 0 ? `过 ${minutes} 分钟` : '稍后'}再试`,
    );
  }
}

function regularFiles(tree: z.infer<typeof treeSchema>['tree']): GithubFile[] {
  return tree
    .filter((entry) => entry.type === 'blob' && entry.mode.startsWith('100'))
    .map(({ path, sha, size = 0 }) => ({ path, sha, size }));
}
