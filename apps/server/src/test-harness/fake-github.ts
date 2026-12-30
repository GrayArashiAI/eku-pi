import crypto from 'node:crypto';
import type { FetchLike } from '../util/fetch.js';

type Files = Readonly<Record<string, string | Buffer>>;

interface TreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
  size?: number;
}

function blobSha(bytes: Buffer): string {
  return crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

/** The parts of GitHub the server uses: refs, lists of files, the files, and the latest release. */
export class FakeGithub {
  /** Every URL asked for, in order. */
  readonly calls: string[] = [];
  /** Repositories whose whole list GitHub cuts. */
  readonly truncated = new Set<string>();
  /** Answers every request instead, when set. */
  answer: (() => Response | Promise<Response>) | null = null;
  /** Entries a list has besides the files, such as links. */
  readonly extraEntries: TreeEntry[] = [];
  /** What a download returns in place of the file. */
  readonly corrupted = new Map<string, string>();
  /** The tag of a repository's latest release. */
  readonly releases = new Map<string, string>();
  private readonly commits = new Map<string, Map<string, Buffer>>();
  private readonly refs = new Map<string, string>();
  private count = 0;

  /** Commits files as the new content of the repository and moves the refs there. */
  push(repo: string, files: Files, refs: readonly string[] = ['HEAD', 'main']): string {
    this.count += 1;
    const commit = this.count.toString(16).padStart(40, '0');
    this.commits.set(
      `${repo}@${commit}`,
      new Map(Object.entries(files).map(([path, data]) => [path, Buffer.from(data)])),
    );
    for (const ref of [...refs, commit]) this.refs.set(`${repo}@${ref}`, commit);
    return commit;
  }

  readonly fetch: FetchLike = async (input) => {
    this.calls.push(input);
    if (this.answer) return this.answer();
    const url = new URL(input);
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (url.hostname === 'raw.githubusercontent.com') {
      const [owner, name, commit, ...file] = parts;
      const path = file.join('/');
      const bytes = this.commits.get(`${owner}/${name}@${commit}`)?.get(path);
      if (!bytes) return new Response('404: Not Found', { status: 404 });
      return new Response(new Uint8Array(Buffer.from(this.corrupted.get(path) ?? bytes)));
    }
    const [, owner, name, kind, ...rest] = parts;
    const repo = `${owner}/${name}`;
    if (kind === 'releases') {
      const tag = this.releases.get(repo);
      if (tag === undefined) return Response.json({ message: 'Not Found' }, { status: 404 });
      return Response.json({ tag_name: tag });
    }
    if (![...this.refs.keys()].some((key) => key.startsWith(`${repo}@`))) {
      return Response.json({ message: 'Not Found' }, { status: 404 });
    }
    if (kind === 'commits') {
      const commit = this.refs.get(`${repo}@${rest[0]}`);
      if (commit) return new Response(commit);
      return Response.json({ message: `No commit found for SHA: ${rest[0]}` }, { status: 422 });
    }
    return this.tree(repo, rest[1] ?? '', url.searchParams.has('recursive'));
  };

  /** A tree is named by its commit; one below the top by `{commit}:{folder}`, `|` between names. */
  private tree(repo: string, sha: string, recursive: boolean): Response {
    const [commit = '', below = ''] = sha.split(':');
    const folder = below.replaceAll('|', '/');
    const files = this.commits.get(`${repo}@${commit}`);
    if (!files) return Response.json({ message: 'Not Found' }, { status: 404 });
    if (recursive && folder === '' && this.truncated.has(repo)) {
      return Response.json({ truncated: true, tree: [] });
    }
    const prefix = folder === '' ? '' : `${folder}/`;
    const entries = new Map<string, TreeEntry>();
    for (const [path, bytes] of files) {
      if (!path.startsWith(prefix)) continue;
      const inside = path.slice(prefix.length);
      const [top = '', ...deeper] = inside.split('/');
      if (!recursive && deeper.length > 0) {
        const child = `${commit}:${`${prefix}${top}`.replaceAll('/', '|')}`;
        entries.set(top, { path: top, mode: '040000', type: 'tree', sha: child });
        continue;
      }
      entries.set(inside, {
        path: inside,
        mode: '100644',
        type: 'blob',
        sha: blobSha(bytes),
        size: bytes.length,
      });
    }
    return Response.json({
      truncated: false,
      tree: [...entries.values(), ...(recursive ? this.extraEntries : [])],
    });
  }
}

/** A SKILL.md with the two required fields. */
export function skillText(name: string, description: string, body = `# ${name}`): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
}
