import { type ModelRole, thinkingLevelSchema } from '@eku-pi/shared';
import { ROLE_LABELS } from './model-group-view.js';

export interface RoleMeta {
  key: ModelRole;
  label: string;
  help: string;
  showThinking?: boolean;
  showVision?: boolean;
  /** 主对话 does it while the role has no steps, if its model fits the role. */
  inheritsMain?: boolean;
  /** What else to do when no service has a model for the role. */
  noModelHint?: string;
  secondary?: boolean;
}

export const ROLES: RoleMeta[] = [
  {
    key: 'main',
    label: ROLE_LABELS.main,
    help: '对话回复的主力模型，可单独设置思考深度和看图方式。',
    showThinking: true,
    showVision: true,
  },
  {
    key: 'decision',
    label: ROLE_LABELS.decision,
    help: '判断是否需要回应或插话的轻量模型。建议用付费服务：免费服务的数据会被 Google 拿去使用。留空时群里只回应 @、回复和以名字开头的消息，私聊不受影响。',
  },
  {
    key: 'media_describe',
    label: ROLE_LABELS.media_describe,
    help: '把图片、动图和视频转成文字描述。Google 的模型可以直接看动图和视频，也听得到声音；其他服务的模型看的是从里面取出来的画面，听不到声音。按顺序回退，超时不会换下一个。留空则用主对话模型，它也要能看图。',
    noModelHint:
      '模型能看图时，在「服务与密钥」里把它的「默认看图方式」改成「按需看原图」，就可以在这里选。',
    showThinking: true,
    inheritsMain: true,
  },
  {
    key: 'web_search',
    label: ROLE_LABELS.web_search,
    help: '按顺序尝试搜索服务，前一项失败或限流时自动换下一项。留空则用主对话模型自带的搜索，只有 Gemini 3 以上的模型和 DeepSeek 官方服务有；都没有就不能搜索。',
  },
  {
    key: 'memory_extract',
    label: ROLE_LABELS.memory_extract,
    help: '从聊天里整理记忆。要选能稳定按格式逐行回答的模型，思考深度用 medium 或 high。留空则不整理记忆。',
    showThinking: true,
    secondary: true,
  },
  {
    key: 'memory_recall',
    label: ROLE_LABELS.memory_recall,
    help: '角色用回忆工具时从记忆本里挑出相关的条目。选响应快的模型，整次回忆最多等 30 秒。留空则不提供回忆工具。',
    showThinking: true,
    secondary: true,
  },
  {
    key: 'transcribe',
    label: ROLE_LABELS.transcribe,
    help: '没有字幕的 B 站视频用它转成文字，可选。',
    secondary: true,
  },
  {
    key: 'compaction_summary',
    label: ROLE_LABELS.compaction_summary,
    help: '上下文过长时生成压缩摘要；留空则沿用主对话模型。',
    showThinking: true,
    inheritsMain: true,
    secondary: true,
  },
];

export const CORE_ROLES = ROLES.filter((r) => !r.secondary);
export const SECONDARY_ROLES = ROLES.filter((r) => r.secondary);

export const THINKING_LEVELS = thinkingLevelSchema.options;
