import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import {
  cutText,
  formatAbsoluteTimestamp,
  SELF_UID,
  sanitizeDisplayName,
  sanitizeUntrustedText,
} from '@eku-pi/shared';
import { and, desc, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { type TSchema, Type } from 'typebox';
import type {
  GroupAnnouncement,
  GroupAnnouncementsResult,
  GroupInfoResult,
} from '../adapters/platform.js';
import type { DatabaseHandle } from '../db/database.js';
import { AccountRepository } from '../db/entities.js';
import type { EntityViewKey } from '../db/messages.js';
import { groupMemberProfiles, userMappings } from '../db/schema.js';
import type { OpenedMedia } from '../media/opened-media.js';
import { formatUserShortId, parseUserShortId } from '../messages/message-view.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import { beginSpan, TOOL_BUDGET_TEXT, type ToolTime } from '../util/tool-budget.js';
import { mediaFailureText } from './fetch-url.js';

export const GROUP_INFO_TOOL = 'group_info';

/** What a chat's group_info can look up; at least one of them. */
export interface GroupInfoOffer {
  info: boolean;
  announcements: boolean;
  /** An avatar can be opened and described. */
  avatars: boolean;
}

type Topic = 'info' | 'announcements' | 'avatar';

const TOPICS: Record<Topic, string> = {
  info: 'info 是群名、人数和简介',
  announcements: 'announcements 是群公告',
  avatar: 'avatar 是头像，要填 uid',
};

export type GroupInfoDetails =
  { ok: true; what: Topic } | { ok: false; reason: 'arguments' | 'tool_budget' | 'failed' };

function result(text: string, details: GroupInfoDetails) {
  return {
    content: [{ type: 'text' as const, text }],
    details,
    ...(details.ok ? {} : { isError: true }),
  };
}

const failed = (text: string) => result(text, { ok: false, reason: 'failed' });

function schemaFor(topics: readonly Topic[]) {
  const [only] = topics;
  const what: TSchema =
    topics.length === 1 && only
      ? Type.Literal(only, { description: `${TOPICS[only]}。` })
      : Type.Union(
          topics.map((t) => Type.Literal(t)),
          { description: `要看什么：${topics.map((t) => TOPICS[t]).join('；')}。` },
        );
  return Type.Object({
    what,
    ...(topics.includes('avatar')
      ? {
          uid: Type.Optional(
            Type.String({ description: `看谁的头像，例如 u3；${SELF_UID} 是你自己。` }),
          ),
        }
      : {}),
  });
}

function infoText(info: GroupInfoResult): string {
  const lines = [
    ...(info.groupName ? [`群名：${info.groupName}`] : []),
    ...(info.memberNum ? [`成员：${info.memberNum} 人`] : []),
    ...(info.category ? [`分类：${info.category}`] : []),
    ...(info.tags?.length ? [`标签：${info.tags.join('、')}`] : []),
    `简介：${info.description ?? '（没有写）'}`,
  ];
  return sanitizeUntrustedText(lines.join('\n'));
}

function announcementText(
  a: GroupAnnouncement,
  o: { timeZone: string; maxChars: number; withPictureUrls: boolean },
): string {
  const head = [
    a.kind === 'instruction' ? '入群须知' : '公告',
    ...(a.publishedAt === null
      ? []
      : [formatAbsoluteTimestamp(new Date(a.publishedAt), o.timeZone)]),
    ...(a.publisherName === null ? [] : [`${sanitizeDisplayName(a.publisherName)} 发布`]),
    ...(a.pinned ? ['置顶'] : []),
  ].join('，');
  const text = sanitizeUntrustedText(a.text).trim();
  const body = cutText(text, o.maxChars);
  const pictures =
    a.images.length === 0
      ? []
      : o.withPictureUrls
        ? ['图片：', ...a.images.map((url) => `- ${url}`)]
        : [`（带 ${a.images.length} 张图片）`];
  return [`【${head}】`, ...(body === '' ? [] : [body]), ...pictures].join('\n');
}

/**
 * group_info: what the platform says about the group (its profile and announcements) and the
 * avatar of a member or of the bot, which is opened like a picture from the web.
 */
export function createGroupInfoTool(deps: {
  handle: DatabaseHandle;
  /** Undefined answers mean the account's platform has no such request. */
  fetchInfo: () => Promise<GroupInfoResult> | undefined;
  fetchAnnouncements: (limit: number) => Promise<GroupAnnouncementsResult> | undefined;
  /** The avatar of a member whose messages have brought none so far. */
  avatarUrl: (platformUserId: string) => string | undefined;
  opener: Pick<OpenedMedia, 'open'>;
  entityId: string;
  view: EntityViewKey;
  offer: GroupInfoOffer;
  /** fetch_url opens pictures here, so an announcement's are listed with their URLs. */
  opensPictures: boolean;
  settings: AppSettingsService;
  time: ToolTime;
  logger: Logger;
}): ToolDefinition<TSchema, GroupInfoDetails> {
  const accounts = new AccountRepository(deps.handle);
  const topics: Topic[] = [
    ...(deps.offer.info ? (['info'] as const) : []),
    ...(deps.offer.announcements ? (['announcements'] as const) : []),
    ...(deps.offer.avatars ? (['avatar'] as const) : []),
  ];

  async function info() {
    const res = await deps.fetchInfo();
    if (!res?.ok) {
      deps.logger.warn({ entityId: deps.entityId, error: res?.error }, 'Group info failed');
      return failed(res?.denied ? 'QQ 没有给这个权限，看不了群资料。' : '群资料没有取到。');
    }
    return result(infoText(res), { ok: true, what: 'info' });
  }

  async function announcements() {
    const { qq, timeZone } = deps.settings.get();
    const res = await deps.fetchAnnouncements(qq.announcementCount);
    if (!res?.ok) {
      deps.logger.warn({ entityId: deps.entityId, error: res?.error }, 'Announcements failed');
      return failed(res?.denied ? 'QQ 没有给这个权限，看不了群公告。' : '群公告没有取到。');
    }
    if (res.announcements.length === 0) {
      return result('这个群没有公告。', { ok: true, what: 'announcements' });
    }
    const o = {
      timeZone,
      maxChars: qq.announcementMaxChars,
      withPictureUrls: deps.opensPictures,
    };
    const parts = res.announcements.map((a) => announcementText(a, o));
    if (res.hasMore) parts.push('（还有更早的公告没有列出。）');
    return result(parts.join('\n\n'), { ok: true, what: 'announcements' });
  }

  async function avatar(rawUid: string | undefined, signal: AbortSignal | undefined) {
    if (rawUid?.trim() === SELF_UID) {
      // A bot learns its own openid from the first message that @s it.
      const openid = accounts.getSelfMentionIds(deps.view.accountId).at(-1);
      const url = openid && deps.avatarUrl(openid);
      if (!url) return failed('还没有你自己的头像，等有人 @ 你一次才有。');
      return openAvatar('你自己的头像', url, signal);
    }
    const shortId = rawUid === undefined ? null : parseUserShortId(rawUid.trim());
    if (shortId === null) {
      return result('看头像要填 uid，例如 u3。', { ok: false, reason: 'arguments' });
    }
    const uid = formatUserShortId(shortId);
    const member = deps.handle.db
      .select({ openid: userMappings.platformUserId, avatarUrl: userMappings.avatarUrl })
      .from(groupMemberProfiles)
      .leftJoin(
        userMappings,
        and(
          eq(userMappings.userId, groupMemberProfiles.userId),
          eq(userMappings.accountId, deps.view.accountId),
        ),
      )
      .where(
        and(
          eq(groupMemberProfiles.groupId, deps.view.groupId),
          eq(groupMemberProfiles.shortId, shortId),
        ),
      )
      // One union id can link several ids of one account; the one seen last is the one in use.
      .orderBy(desc(userMappings.lastSeenAt))
      .get();
    if (!member) return result(`找不到成员 ${uid}。`, { ok: false, reason: 'arguments' });
    const url = member.avatarUrl ?? (member.openid && deps.avatarUrl(member.openid));
    if (!url) return failed(`还没有 ${uid} 的头像，等 TA 下次发言才有。`);
    return openAvatar(`${uid} 的头像`, url, signal);
  }

  async function openAvatar(name: string, url: string, signal: AbortSignal | undefined) {
    const span = beginSpan(deps.time, signal);
    if (!span) return result(TOOL_BUDGET_TEXT, { ok: false, reason: 'tool_budget' });
    try {
      const opened = await deps.opener.open(url, 'image', deps.entityId, span);
      return opened.ok
        ? result(`${name}：${opened.line}`, { ok: true, what: 'avatar' })
        : failed(`${name}没有打开：${mediaFailureText(opened, 'image')}`);
    } finally {
      span.end();
    }
  }

  const about = [
    ...(deps.offer.info ? ['简介'] : []),
    ...(deps.offer.announcements ? ['公告'] : []),
  ].join('、');
  const looks = [
    ...(about === '' ? [] : [`当前群的${about}`]),
    ...(deps.offer.avatars ? ['成员和你自己的头像'] : []),
  ];
  return defineTool({
    name: GROUP_INFO_TOOL,
    label: '群资料',
    description: `看${looks.join('，或者')}。`,
    parameters: schemaFor(topics) as TSchema,
    async execute(_toolCallId, params, signal) {
      const { what, uid } = params as { what: Topic; uid?: string };
      switch (what) {
        case 'info':
          return info();
        case 'announcements':
          return announcements();
        case 'avatar':
          return avatar(uid, signal);
      }
    },
  });
}
