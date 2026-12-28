import type { EntityRow } from '../../api/responses.js';

export type PersonaTab = 'profile' | 'abilities' | 'judgment' | 'memory';

export const PERSONA_TABS: ReadonlyArray<{ value: PersonaTab; label: string }> = [
  { value: 'profile', label: '设定' },
  { value: 'abilities', label: '能力' },
  { value: 'judgment', label: '发言判断' },
  { value: 'memory', label: '记忆' },
];

/** A setting that an address leads to, with the message it is about. */
export interface SettingTarget {
  setting: string;
  messageId?: string;
}

/**
 * The character an address names, the tab of it, and a setting on that tab: `per_1` is the first
 * tab, `per_1/judgment/chimeThreshold/msg_1` 插话 with a message.
 */
export function parseTarget(target: string | undefined): {
  id: string | undefined;
  tab: PersonaTab;
  goal: SettingTarget | null;
} {
  const [id, name, setting, messageId] = target?.split('/') ?? [];
  const tab = PERSONA_TABS.find(({ value }) => value === name);
  return {
    id: id || undefined,
    tab: tab?.value ?? 'profile',
    goal: setting ? { setting, ...(messageId && { messageId }) } : null,
  };
}

export function targetOf(id: string, tab: PersonaTab): string {
  return tab === 'profile' ? id : `${id}/${tab}`;
}

/** The start of a prompt as running text: headings, marks and line breaks are left out. */
export function promptExcerpt(prompt: string): string {
  return prompt
    .split('\n')
    .filter((line) => !/^\s*#+\s/.test(line))
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, '').trim())
    .filter(Boolean)
    .join(' ')
    .slice(0, 400);
}

type Chat = Pick<EntityRow, 'accountId' | 'targetLabel'>;

/** The chats that use a character, on one line. */
export function chatsText(chats: readonly Chat[]): string {
  if (chats.length === 0) return '还没有对话在用';
  return `${chats.length} 个对话：${chats.map((c) => c.targetLabel).join('、')}`;
}

/** The bot account a character speaks through, when all its chats share one; its picture is hers. */
export function soleAccount(chats: readonly Chat[]): string | null {
  const ids = new Set(chats.map((c) => c.accountId));
  return ids.size === 1 ? (chats[0]?.accountId ?? null) : null;
}
