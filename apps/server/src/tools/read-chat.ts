import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { SELF_UID, serializeChatMessages } from '@eku-pi/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { Type } from 'typebox';
import type { DatabaseHandle } from '../db/database.js';
import { type EntityViewKey, MessageRepository, type MessageRow } from '../db/messages.js';
import { groupMemberProfiles, userMappings, users } from '../db/schema.js';
import type { VisualMatchConfig } from '../media/visual-match.js';
import {
  formatUserShortId,
  MessageViewBuilder,
  memberDisplayName,
  parseUserShortId,
} from '../messages/message-view.js';
import type { Clock } from '../util/clock.js';

export const READ_CHAT_TOOL = 'read_chat';

const DEFAULT_LIMIT = 25;

const readChatSchema = Type.Object({
  query: Type.Optional(Type.String({ description: '关键词。' })),
  user_name: Type.Optional(Type.String({ description: '只看这位成员的消息，填名字或称呼。' })),
  uid: Type.Optional(
    Type.String({
      pattern: '^u(0|[1-9][0-9]*)$',
      description: `只看这位成员的消息，例如 u3；${SELF_UID} 是你自己。`,
    }),
  ),
  before: Type.Optional(
    Type.String({
      pattern: '^m[1-9][0-9]*$',
      description: '只看这条消息之前的，填它的 id，例如 m120。',
    }),
  ),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 40, description: '最多返回几条。' })),
});

class UserLookupError extends Error {}

export function createReadChatTool(deps: {
  handle: DatabaseHandle;
  clock: Clock;
  view: EntityViewKey;
  selfDisplayName: string;
  getTimeZone: () => string;
  /** settings.media.maxOcrChars */
  maxOcrChars: number;
  visualMatch: () => VisualMatchConfig;
  /** The turn's seenToSeq: the model has seen every inbound row of the view up to it. */
  getSeenToSeq: () => number;
  raiseSeenToSeq: (seq: number) => void;
}): ToolDefinition<typeof readChatSchema, { count: number }> {
  const msgRepo = new MessageRepository(deps.handle);
  const viewBuilder = new MessageViewBuilder(deps.handle, { visualMatch: deps.visualMatch });

  const userIdByShortId = (uid: string): string => {
    const shortId = parseUserShortId(uid);
    if (shortId === null) throw new UserLookupError(`uid 必须是 u 加数字，例如 u3`);
    const profile = deps.handle.db
      .select({ userId: groupMemberProfiles.userId })
      .from(groupMemberProfiles)
      .where(
        and(
          eq(groupMemberProfiles.groupId, deps.view.groupId),
          eq(groupMemberProfiles.shortId, shortId),
        ),
      )
      .get();
    if (!profile) throw new UserLookupError(`这个聊天里没有 ${uid}`);
    return profile.userId;
  };

  /** Matches the names the model sees (display name and call_as) among this group's members. */
  const userIdByName = (rawName: string): string => {
    const needle = rawName.trim().toLowerCase();
    if (!needle) throw new UserLookupError('user_name 不能为空');
    const profiles = deps.handle.db
      .select()
      .from(groupMemberProfiles)
      .where(eq(groupMemberProfiles.groupId, deps.view.groupId))
      .all();
    if (profiles.length === 0) throw new UserLookupError(`这个聊天里没有叫「${rawName}」的成员`);
    const ids = profiles.map((p) => p.userId);
    const userRows = deps.handle.db.select().from(users).where(inArray(users.id, ids)).all();
    const mappingRows = deps.handle.db
      .select()
      .from(userMappings)
      .where(inArray(userMappings.userId, ids))
      .all();
    const byUser = new Map(userRows.map((u) => [u.id, u]));

    const candidates = profiles.map((profile) => {
      const user = byUser.get(profile.userId);
      const own = mappingRows.filter((m) => m.userId === profile.userId);
      const displayName = memberDisplayName({
        user,
        profile,
        mappings: own,
        accountId: deps.view.accountId,
      });
      const names = [displayName, user?.salutation ?? '']
        .map((n) => n.trim().toLowerCase())
        .filter((n) => n.length > 0);
      return { profile, displayName, names };
    });

    const exact = candidates.filter((c) => c.names.includes(needle));
    const matches =
      exact.length > 0 ? exact : candidates.filter((c) => c.names.some((n) => n.includes(needle)));
    const [only, ...rest] = matches;
    if (!only) throw new UserLookupError(`这个聊天里没有叫「${rawName}」的成员`);
    if (rest.length > 0) {
      const list = matches
        .map((c) => `${c.displayName}（${formatUserShortId(c.profile.shortId)}）`)
        .join('、');
      throw new UserLookupError(`「${rawName}」对应多位成员：${list}，请改用 uid。`);
    }
    return only.profile.userId;
  };

  /**
   * For an unfiltered read, whose rows follow each other in the view without gaps. seenToSeq
   * moves up only when no inbound row lies between it and the oldest of them, since the model
   * has not seen such a row either.
   */
  const raiseSeen = (rows: readonly MessageRow[]): void => {
    const oldest = rows[0];
    if (!oldest) return;
    const maxInboundSeq = rows.reduce(
      (max, r) => (r.direction === 'in' && r.seq > max ? r.seq : max),
      0,
    );
    const seenToSeq = deps.getSeenToSeq();
    if (maxInboundSeq <= seenToSeq) return;
    const unseenBefore = msgRepo.listInView(deps.view, {
      afterSeq: seenToSeq,
      toSeq: oldest.seq - 1,
      // Only the count of matching rows is needed.
      limit: 0,
      excludeOutbound: true,
    }).omitted;
    if (unseenBefore === 0) deps.raiseSeenToSeq(maxInboundSeq);
  };

  return defineTool({
    name: READ_CHAT_TOOL,
    label: '查看聊天记录',
    description:
      '查看当前聊天的历史消息，上下文里没有的旧消息用它查。可按关键词或成员筛选；关键词命中的消息会带上前后各一条。',
    parameters: readChatSchema,
    async execute(_toolCallId, params) {
      if (params.user_name !== undefined && params.uid !== undefined) {
        return {
          content: [{ type: 'text', text: 'user_name 和 uid 只能填一个。' }],
          details: { count: 0 },
          isError: true,
        };
      }
      const own = params.uid === SELF_UID;
      let userId: string | undefined;
      try {
        if (params.uid !== undefined && !own) userId = userIdByShortId(params.uid);
        else if (params.user_name !== undefined) userId = userIdByName(params.user_name);
      } catch (err) {
        if (!(err instanceof UserLookupError)) throw err;
        return {
          content: [{ type: 'text', text: err.message }],
          details: { count: 0 },
          isError: true,
        };
      }

      const query = params.query?.trim();
      const isFiltered = Boolean(query) || own || userId !== undefined;
      const limit = params.limit ?? DEFAULT_LIMIT;
      const search = { view: deps.view, query, userId, own };
      const rows = msgRepo.searchInView({
        ...search,
        beforeSeq: params.before === undefined ? undefined : Number(params.before.slice(1)),
        limit,
      });
      const oldest = rows[0];
      if (!oldest) {
        const text =
          params.before !== undefined && !isFiltered
            ? '前面没有消息了。'
            : '没有找到符合条件的消息。';
        return { content: [{ type: 'text', text }], details: { count: 0 } };
      }
      // A result below the limit has left nothing out.
      const hasOlder =
        rows.length === limit &&
        msgRepo.searchInView({ ...search, beforeSeq: oldest.seq, limit: 1 }).length > 0;

      const messagesView = viewBuilder.build(
        { view: deps.view, selfDisplayName: deps.selfDisplayName },
        rows,
      );
      const xml = serializeChatMessages(messagesView, {
        timeZone: deps.getTimeZone(),
        maxOcrChars: deps.maxOcrChars,
        rootTag: 'history',
        selfDisplayName: deps.selfDisplayName,
      });

      // A keyword or member filter can leave out messages from others, which stay unseen.
      if (!isFiltered) raiseSeen(rows);

      const text = hasOlder ? `${xml}\n更早的还有，before 填 m${oldest.seq} 继续看。` : xml;
      return { content: [{ type: 'text', text }], details: { count: rows.length } };
    },
  });
}
