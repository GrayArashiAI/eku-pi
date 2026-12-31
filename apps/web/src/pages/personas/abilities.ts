import type { SandboxHealthStatus } from '@eku-pi/shared';
import type { Capabilities } from './persona-draft.js';

/** What the plain switches of the 能力 tab are called. */
export const ABILITY_LABELS = {
  splitMessages: '自动分段发送',
  allowReplyQuote: '引用消息',
  allowMention: '@ 群友',
  allowLinkCard: '图文卡片',
  allowUnsend: '撤回消息',
  mediaInspectEnabled: '重看附件',
  groupInfoEnabled: '群资料',
  joinNotices: '进群通知',
  leaveNotices: '退群通知',
  webSearchEnabled: '联网搜索',
  fetchUrlEnabled: '打开网页',
  bilibiliEnabled: 'B 站视频',
  xPostEnabled: 'X 推文',
  douyinEnabled: '抖音',
  wakeupEnabled: '定时唤醒',
} as const satisfies Partial<Record<keyof Capabilities, string>>;

export type AbilityKey = keyof typeof ABILITY_LABELS;

/** What has to be on before the switch does anything, or null when nothing is missing. */
export function abilityBlock(key: AbilityKey, capabilities: Capabilities): string | null {
  if (key === 'allowLinkCard' && !capabilities.bilibiliEnabled && !capabilities.fetchUrlEnabled) {
    return `要先打开「${ABILITY_LABELS.bilibiliEnabled}」或「${ABILITY_LABELS.fetchUrlEnabled}」`;
  }
  return null;
}

/** The tools a character's card names when they are off. */
const CARD_TOOLS = [
  'webSearchEnabled',
  'fetchUrlEnabled',
  'bilibiliEnabled',
  'xPostEnabled',
  'douyinEnabled',
  'groupInfoEnabled',
  'wakeupEnabled',
  'memoryEnabled',
] as const;

export function toolsOff(capabilities: Capabilities): string[] {
  return CARD_TOOLS.filter((key) => !capabilities[key]).map((key) =>
    key === 'memoryEnabled' ? '记忆' : ABILITY_LABELS[key],
  );
}

/**
 * Why the workspace does not work as the character is set, or null when nothing is known to be
 * wrong. Files need the sandbox to answer, commands also its isolation.
 */
export function workspaceProblem(
  workspace: Capabilities['workspace'],
  status: SandboxHealthStatus | undefined,
): string | null {
  if (workspace === 'off' || !status) return null;
  if (!status.reachable) return `无法连接沙盒（${status.error}），文件和命令都用不了`;
  if (workspace === 'commands' && !status.isolation.available) {
    return `沙盒隔离不可用（${status.isolation.reason ?? '原因未知'}），暂时不能运行命令`;
  }
  return null;
}
