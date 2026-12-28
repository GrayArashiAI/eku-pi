import { formatSkillsForPrompt, type Skill } from '@earendil-works/pi-coding-agent';

/**
 * Replaces pi's "You are powered by the model …" line for a persona that hides it. It never
 * changes, so a fallback to another model leaves the prompt byte-identical. pi puts its own line
 * in place of an empty section, hence a placeholder rather than an empty string.
 */
export const MODEL_SECTION_TEXT = '未提供';

/**
 * The system prompt sections whose text a runtime decides, as pi records them: every section but
 * the preamble is wrapped in a tag named after it, and the skills section is absent when no skill
 * is listed. pi reads skill files with the read tool, which is there whenever one is listed.
 */
export function runtimePromptSections(input: {
  systemPromptText: string;
  skills: Skill[];
  cwd: string;
  hideModelName: boolean;
}): Record<string, string | undefined> {
  const wrap = (name: string, text: string) => `<${name}>\n${text}\n</${name}>`;
  const skills = formatSkillsForPrompt(input.skills, 'read').trim();
  return {
    preamble: input.systemPromptText,
    skills: skills ? wrap('skills', skills) : undefined,
    // pi's own line follows the model by itself, so it does not count as a changed prompt.
    ...(input.hideModelName ? { model: wrap('model', MODEL_SECTION_TEXT) } : {}),
    cwd: wrap('cwd', input.cwd),
  };
}

/**
 * Whether the prompt stored in a session differs from the one a new runtime would send. pi would
 * append the changed sections as a later system message and keep the stored ones in front, so
 * the model would read both versions.
 */
export function storedPromptDiffers(
  stored: Readonly<Record<string, string | null>>,
  current: Readonly<Record<string, string | undefined>>,
): boolean {
  // A null patch value removes a section, the same as a missing key.
  return Object.entries(current).some(([name, text]) => (stored[name] ?? undefined) !== text);
}
