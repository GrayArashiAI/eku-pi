import fs from 'node:fs';
import path from 'node:path';
import { stripFrontmatter } from '@earendil-works/pi-coding-agent';
import type {
  FoundSkillDto,
  SkillContentDto,
  SkillDto,
  SkillPreviewDto,
  SkillsResponse,
  SkillUpdateDto,
} from '@eku-pi/shared';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { DatabaseHandle } from '../db/database.js';
import { newId } from '../db/ids.js';
import { personaSkills, personas, skills } from '../db/schema.js';
import { GithubClient, type GithubFile } from '../net/github.js';
import type { Clock } from '../util/clock.js';
import type { FetchLike } from '../util/fetch.js';
import { HttpError } from '../util/http-error.js';
import { mapConcurrent } from '../util/map-concurrent.js';
import {
  folderProblem,
  readSkillText,
  SKILL_FILE,
  type SkillFolder,
  skillFoldersOf,
} from './skill-files.js';
import { parseSkillLink, type SkillLink } from './skill-link.js';

const DOWNLOADS_AT_ONCE = 6;
/** Showing what a link leads to downloads every SKILL.md in it. */
const MAX_SKILLS_PER_LINK = 100;
/** How many parts of a link are tried as a branch name with slashes. */
const MAX_REF_PARTS = 5;

type SkillRow = typeof skills.$inferSelect;

const filesSchema = z.array(z.object({ path: z.string(), sha: z.string(), size: z.number() }));

/** A skill as the runtime uses it. */
export interface PersonaSkill {
  name: string;
  description: string;
  /** The host directory with its files. */
  dir: string;
}

export interface SkillLibraryOptions {
  handle: DatabaseHandle;
  /** Where the files of the skills are kept. */
  dir: string;
  fetch: FetchLike;
  clock: Clock;
  logger: Logger;
}

/** A downloaded skill that no row names yet. */
interface Download {
  name: string;
  description: string;
  files: GithubFile[];
  dir: string;
}

/** The skills the owner added from GitHub. */
export class SkillLibrary {
  private readonly github: GithubClient;

  constructor(private readonly opts: SkillLibraryOptions) {
    this.github = new GithubClient(opts);
  }

  /** Removes directories a stopped download or update left behind. Runs before any other call. */
  removeStrays(): void {
    const { dir, handle, logger } = this.opts;
    if (!fs.existsSync(dir)) return;
    const used = new Set(
      handle.db
        .select({ dir: skills.dir })
        .from(skills)
        .all()
        .map((r) => r.dir),
    );
    for (const name of fs.readdirSync(dir)) {
      if (used.has(name) || !name.startsWith('skl_')) continue;
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      logger.info({ dir: name }, 'Removed the files of an unfinished skill download');
    }
  }

  list(): SkillsResponse {
    const { db } = this.opts.handle;
    const links = db.select().from(personaSkills).all();
    return {
      skills: db
        .select()
        .from(skills)
        .orderBy(asc(skills.name))
        .all()
        .map((row) =>
          toDto(
            row,
            links.filter((l) => l.skillId === row.id).map((l) => l.personaId),
          ),
        ),
    };
  }

  /** What the skill's files say. */
  async content(id: string): Promise<SkillContentDto> {
    const row = this.requireRow(id);
    let text: string;
    try {
      text = await fs.promises.readFile(path.join(this.dirOf(row), SKILL_FILE), 'utf8');
    } catch {
      throw new HttpError(500, '这个 Skill 的文件不见了，更新一次可以重新下载');
    }
    const files = filesOf(row).map(({ path: file, size }) => ({ path: file, size }));
    return { body: stripFrontmatter(text), files };
  }

  /** The skills a GitHub link leads to, each with the text the model would read. */
  async preview(url: string): Promise<SkillPreviewDto> {
    const link = parseSkillLink(url);
    const { ref, commit, folder } = await this.locate(link);
    const found = skillFoldersOf(await this.github.listFiles(link.repo, commit, folder));
    if (found.length === 0) {
      throw new HttpError(400, `这个链接里没有 Skill（没有找到 ${SKILL_FILE}）`);
    }
    if (found.length > MAX_SKILLS_PER_LINK) {
      throw new HttpError(
        400,
        `这个链接里有 ${found.length} 个 Skill，请用指向其中某个文件夹的链接`,
      );
    }
    const taken = this.takenNames();
    const previews = await mapConcurrent(
      found.map((f) => ({ ...f, path: joinPath(folder, f.path) })),
      DOWNLOADS_AT_ONCE,
      async (skill): Promise<FoundSkillDto> => {
        const files = skill.files.map(({ path: file, size }) => ({ path: file, size }));
        const folderName = folderNameOf(link.repo, skill.path);
        const refused = folderProblem(skill.files);
        if (refused !== null) {
          return {
            path: skill.path,
            name: folderName,
            description: '',
            body: '',
            files,
            problem: refused,
          };
        }
        const { problem, ...text } = await this.readText(link.repo, commit, skill);
        return { path: skill.path, ...text, files, problem: problem ?? taken(text.name) };
      },
    );
    return { repo: link.repo, ref, commit, skills: previews };
  }

  /** Downloads the chosen skills as the preview showed them: all of them, or none. */
  async add(input: {
    repo: string;
    ref: string | null;
    commit: string;
    paths: readonly string[];
    personaIds: readonly string[];
  }): Promise<SkillDto[]> {
    const { repo, commit } = input;
    const paths = [...new Set(input.paths)];
    const personaIds = this.requirePersonas(input.personaIds);
    const folder = commonFolder(paths);
    const found = new Map(
      skillFoldersOf(await this.github.listFiles(repo, commit, folder)).map((f) => [
        joinPath(folder, f.path),
        f,
      ]),
    );
    const downloads: Array<Download & { id: string; path: string }> = [];
    try {
      for (const skillPath of paths) {
        const skill = found.get(skillPath);
        if (!skill) throw new HttpError(400, `仓库里没有 ${skillPath || repo} 这个 Skill`);
        const id = newId('skl');
        const download = await this.download(id, repo, commit, { ...skill, path: skillPath });
        downloads.push({ ...download, id, path: skillPath });
      }
      const now = this.opts.clock.now();
      return this.opts.handle.db.transaction((tx) => {
        const taken = this.takenNames();
        const names = new Set<string>();
        return downloads.map((d) => {
          const problem = names.has(d.name) ? '选中的 Skill 里有重名的' : taken(d.name);
          if (problem !== null) throw new HttpError(409, `「${d.name}」没有添加：${problem}`);
          names.add(d.name);
          const row: SkillRow = {
            id: d.id,
            name: d.name,
            description: d.description,
            repo,
            path: d.path,
            ref: input.ref,
            commitSha: commit,
            filesJson: JSON.stringify(d.files),
            dir: d.dir,
            createdAt: now,
            updatedAt: now,
          };
          tx.insert(skills).values(row).run();
          for (const personaId of personaIds) {
            tx.insert(personaSkills).values({ personaId, skillId: d.id }).run();
          }
          return toDto(row, personaIds);
        });
      });
    } catch (err) {
      await Promise.all(downloads.map((d) => this.removeDir(d.dir)));
      throw err;
    }
  }

  /** Sets which personas use the skill; returns the ones this changed. */
  setPersonas(id: string, wanted: readonly string[]): string[] {
    const { db } = this.opts.handle;
    this.requireRow(id);
    const personaIds = this.requirePersonas(wanted);
    return db.transaction((tx) => {
      const current = this.personasOf(id);
      const added = personaIds.filter((p) => !current.includes(p));
      const removed = current.filter((p) => !personaIds.includes(p));
      for (const personaId of added) {
        tx.insert(personaSkills).values({ personaId, skillId: id }).run();
      }
      if (removed.length > 0) {
        tx.delete(personaSkills)
          .where(and(eq(personaSkills.skillId, id), inArray(personaSkills.personaId, removed)))
          .run();
      }
      return [...added, ...removed];
    });
  }

  /** Downloads the skill again when its files changed in the repository. */
  async update(id: string): Promise<SkillUpdateDto> {
    const row = this.requireRow(id);
    const commit = await this.github.resolveCommit(row.repo, row.ref ?? 'HEAD');
    if (commit === null) {
      throw new HttpError(400, `仓库 ${row.repo} 里已经没有「${row.ref}」这个分支或标签`);
    }
    const skill = skillFoldersOf(await this.github.listFiles(row.repo, commit, row.path)).find(
      (f) => f.path === '',
    );
    if (!skill) throw new HttpError(400, `仓库 ${row.repo} 里已经没有这个 Skill`);
    const intact = fs.existsSync(path.join(this.dirOf(row), SKILL_FILE));
    if (intact && JSON.stringify(skill.files) === row.filesJson) {
      return { updated: false, skill: toDto(row, this.personasOf(id)) };
    }
    const download = await this.download(id, row.repo, commit, { ...skill, path: row.path });
    let replaced: string;
    try {
      replaced = this.opts.handle.db.transaction((tx) => {
        // Read again: another update or a deletion may have finished during the download.
        const before = this.requireRow(id);
        const problem = this.takenNames(id)(download.name);
        if (problem !== null) {
          throw new HttpError(409, `新版本改名为「${download.name}」，没有更新：${problem}`);
        }
        tx.update(skills)
          .set({
            name: download.name,
            description: download.description,
            commitSha: commit,
            filesJson: JSON.stringify(download.files),
            dir: download.dir,
            updatedAt: this.opts.clock.now(),
          })
          .where(eq(skills.id, id))
          .run();
        return before.dir;
      });
    } catch (err) {
      await this.removeDir(download.dir);
      throw err;
    }
    await this.removeDir(replaced);
    return { updated: true, skill: toDto(this.requireRow(id), this.personasOf(id)) };
  }

  /** Deletes the skill with its files; returns the personas that used it. */
  async remove(id: string): Promise<string[]> {
    const row = this.requireRow(id);
    const personaIds = this.personasOf(id);
    this.opts.handle.db.delete(skills).where(eq(skills.id, id)).run();
    await this.removeDir(row.dir);
    return personaIds;
  }

  /** The skills a persona uses. */
  enabledFor(personaId: string): PersonaSkill[] {
    return this.opts.handle.db
      .select({ name: skills.name, description: skills.description, dir: skills.dir })
      .from(personaSkills)
      .innerJoin(skills, eq(skills.id, personaSkills.skillId))
      .where(eq(personaSkills.personaId, personaId))
      .orderBy(asc(skills.name))
      .all()
      .map((s) => ({ ...s, dir: this.dirOf(s) }));
  }

  personasOf(id: string): string[] {
    return this.opts.handle.db
      .select({ personaId: personaSkills.personaId })
      .from(personaSkills)
      .where(eq(personaSkills.skillId, id))
      .all()
      .map((r) => r.personaId);
  }

  /** Where the link's branch name ends, found by asking for the shortest one that exists. */
  private async locate(
    link: SkillLink,
  ): Promise<{ ref: string | null; commit: string; folder: string }> {
    const { repo, refAndFolder } = link;
    if (refAndFolder.length === 0) {
      const commit = await this.github.resolveCommit(repo, 'HEAD');
      if (commit === null) throw new HttpError(400, `仓库 ${repo} 是空的`);
      return { ref: null, commit, folder: '' };
    }
    for (let n = 1; n <= Math.min(refAndFolder.length, MAX_REF_PARTS); n++) {
      const ref = refAndFolder.slice(0, n).join('/');
      const commit = await this.github.resolveCommit(repo, ref);
      if (commit !== null) return { ref, commit, folder: refAndFolder.slice(n).join('/') };
    }
    throw new HttpError(400, `仓库 ${repo} 里没有「${refAndFolder[0]}」这个分支或标签`);
  }

  private async readText(repo: string, commit: string, skill: SkillFolder) {
    const file = skill.files.find((f) => f.path === SKILL_FILE);
    if (!file) throw new Error(`The skill folder ${skill.path} has no ${SKILL_FILE}`);
    const bytes = await this.github.download(
      repo,
      commit,
      joinPath(skill.path, SKILL_FILE),
      file.sha,
    );
    return readSkillText(bytes.toString('utf8'), folderNameOf(repo, skill.path));
  }

  /** Downloads a skill into a new directory; `skill.path` is its folder in the repository. */
  private async download(
    id: string,
    repo: string,
    commit: string,
    skill: SkillFolder,
  ): Promise<Download> {
    const label = folderNameOf(repo, skill.path);
    const refuse = (problem: string | null) => {
      if (problem !== null) throw new HttpError(400, `「${label}」不能用：${problem}`);
    };
    refuse(folderProblem(skill.files));
    const { problem, name, description } = await this.readText(repo, commit, skill);
    refuse(problem);

    const dir = newId(id);
    const root = path.join(this.opts.dir, dir);
    try {
      await mapConcurrent(skill.files, DOWNLOADS_AT_ONCE, async (file) => {
        const bytes = await this.github.download(
          repo,
          commit,
          joinPath(skill.path, file.path),
          file.sha,
        );
        const target = path.join(root, ...file.path.split('/'));
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await fs.promises.writeFile(target, bytes);
      });
    } catch (err) {
      await this.removeDir(dir);
      throw err;
    }
    return { name, description, files: skill.files, dir };
  }

  /** Why a name cannot be used, for any name but the skill's own. */
  private takenNames(ownId?: string): (name: string) => string | null {
    const taken = new Set(
      this.opts.handle.db
        .select({ id: skills.id, name: skills.name })
        .from(skills)
        .all()
        .filter((r) => r.id !== ownId)
        .map((r) => r.name),
    );
    return (name) => (taken.has(name) ? '已经有同名的 Skill' : null);
  }

  private requireRow(id: string): SkillRow {
    const row = this.opts.handle.db.select().from(skills).where(eq(skills.id, id)).get();
    if (!row) throw new HttpError(404, '没有这个 Skill');
    return row;
  }

  private requirePersonas(ids: readonly string[]): string[] {
    const wanted = [...new Set(ids)];
    const known = this.opts.handle.db
      .select({ id: personas.id })
      .from(personas)
      .where(inArray(personas.id, wanted))
      .all();
    if (known.length !== wanted.length) throw new HttpError(400, '有角色不存在');
    return wanted;
  }

  private dirOf(row: Pick<SkillRow, 'dir'>): string {
    return path.join(this.opts.dir, row.dir);
  }

  /** No row names the directory any more, so a failure only leaves files behind. */
  private async removeDir(dir: string): Promise<void> {
    try {
      await fs.promises.rm(path.join(this.opts.dir, dir), { recursive: true, force: true });
    } catch (err) {
      this.opts.logger.warn({ err, dir }, 'Failed to remove the files of a skill');
    }
  }
}

function filesOf(row: SkillRow): GithubFile[] {
  return filesSchema.parse(JSON.parse(row.filesJson));
}

function toDto(row: SkillRow, personaIds: string[]): SkillDto {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    repo: row.repo,
    path: row.path,
    ref: row.ref,
    commit: row.commitSha,
    personaIds,
    updatedAt: row.updatedAt,
  };
}

function joinPath(folder: string, rest: string): string {
  return [folder, rest].filter((part) => part !== '').join('/');
}

/** The folder's own name; a skill that is a whole repository is named after it. */
function folderNameOf(repo: string, skillPath: string): string {
  return path.posix.basename(skillPath === '' ? repo : skillPath);
}

/** The deepest folder that holds all of them. */
function commonFolder(paths: readonly string[]): string {
  const [first = '', ...others] = paths;
  let common = first.split('/');
  for (const other of others) {
    const parts = other.split('/');
    const differs = common.findIndex((part, i) => part !== parts[i]);
    if (differs !== -1) common = common.slice(0, differs);
  }
  return common.join('/');
}
