import {
  Activity,
  Bell,
  Bot,
  Layers,
  type LucideIcon,
  MessageSquare,
  Settings2,
  Sparkles,
} from 'lucide-react';

export type NavKey =
  | 'overview'
  | 'alerts'
  | 'turns'
  | 'media'
  | 'wakeups'
  | 'files'
  | 'personas'
  | 'memories'
  | 'skills'
  | 'stickers'
  | 'providers'
  | 'model-groups'
  | 'accounts'
  | 'entities'
  | 'users-groups'
  | 'settings';

export interface NavPage {
  key: NavKey;
  label: string;
}

/** A page of its own in the rail. */
export interface NavTop extends NavPage {
  icon: LucideIcon;
}

/** Pages under a heading that opens and closes. */
export interface NavSection {
  id: string;
  label: string;
  icon: LucideIcon;
  pages: NavPage[];
}

export const NAV: Array<NavTop | NavSection> = [
  { key: 'overview', label: '运行总览', icon: Activity },
  { key: 'alerts', label: '通知', icon: Bell },
  {
    id: 'chat',
    label: '聊天',
    icon: MessageSquare,
    pages: [
      { key: 'turns', label: '对话记录' },
      { key: 'wakeups', label: '定时唤醒' },
      { key: 'files', label: '文件管理' },
      { key: 'media', label: '媒体库' },
      { key: 'stickers', label: '表情包' },
    ],
  },
  {
    id: 'character',
    label: '角色',
    icon: Sparkles,
    pages: [
      { key: 'personas', label: '角色设定' },
      { key: 'memories', label: '记忆' },
      { key: 'skills', label: 'Skill' },
    ],
  },
  {
    id: 'models',
    label: '模型',
    icon: Layers,
    pages: [
      { key: 'providers', label: '服务与密钥' },
      { key: 'model-groups', label: '模型组合' },
    ],
  },
  {
    id: 'qq',
    label: 'QQ',
    icon: Bot,
    pages: [
      { key: 'accounts', label: '机器人账号' },
      { key: 'entities', label: '对话接入' },
      { key: 'users-groups', label: '用户与群组' },
    ],
  },
  { key: 'settings', label: '系统设置', icon: Settings2 },
];

export function isSection(entry: NavTop | NavSection): entry is NavSection {
  return 'pages' in entry;
}

interface Place {
  page: NavPage;
  /** The section that holds the page; a page of its own has none. */
  section?: NavSection;
}

const PLACES = new Map(
  NAV.flatMap(
    (entry): Array<[string, Place]> =>
      isSection(entry)
        ? entry.pages.map((page) => [page.key, { page, section: entry }])
        : [[entry.key, { page: entry }]],
  ),
);

/** Where a page sits in the rail; an unknown key is the overview. */
export function findPage(key: string): Place {
  return PLACES.get(key) ?? { page: { key: 'overview', label: '运行总览' } };
}

export interface Route {
  page: NavKey;
  /**
   * What the page opens with: 对话记录 takes the id of a chat or of a turn, with a message of it as
   * in `trn_1/m58`, 文件管理 a place and the names of the folders on the way, each encoded, as in
   * `shared/notes/2026`, 媒体库 one item's, and 角色设定 a character's or `new`, with a tab of it, one
   * of its settings and a message that shows it, as in `per_1/judgment/chimeThreshold/msg_1`.
   */
  target?: string;
}

/** Reads an address such as `#/turns` or `#/turns/trn_1`. */
export function routeFromHash(hash: string): Route {
  const [key = '', ...rest] = hash.replace(/^#\/?/, '').split('/');
  const target = rest.join('/');
  const page = findPage(key).page.key;
  return target ? { page, target } : { page };
}

/** The address of a route; the overview has none. */
export function hashOf({ page, target }: Route): string {
  if (page === 'overview') return '';
  return target ? `#/${page}/${target}` : `#/${page}`;
}
