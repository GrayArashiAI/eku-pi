/** A file of a skill, by its path inside the skill's folder. */
export interface SkillFileDto {
  path: string;
  size: number;
}

/** A skill that was added from a public GitHub repository, for the personas that use it. */
export interface SkillDto {
  id: string;
  name: string;
  description: string;
  /** `owner/name`. */
  repo: string;
  /** The skill's folder in the repository; empty for the repository itself. */
  path: string;
  /** The branch, tag or commit an update follows; null for the default branch. */
  ref: string | null;
  commit: string;
  personaIds: string[];
  updatedAt: number;
}

export interface SkillsResponse {
  skills: SkillDto[];
}

/** What a skill's files say, for reading it in the page. */
export interface SkillContentDto {
  /** SKILL.md without its front matter. */
  body: string;
  files: SkillFileDto[];
}

/** A skill a GitHub link leads to. */
export interface FoundSkillDto extends SkillContentDto {
  path: string;
  name: string;
  description: string;
  /** Why it cannot be added; null when it can. */
  problem: string | null;
}

export interface SkillPreviewDto {
  repo: string;
  ref: string | null;
  /** What was read, and what adding these skills downloads. */
  commit: string;
  skills: FoundSkillDto[];
}

export interface SkillUpdateDto {
  updated: boolean;
  skill: SkillDto;
}
