import type { AccountRow, EntityRow, GroupRow } from '../../api/responses.js';
import type { SelectOption } from '../../components/ui/select.js';

export interface AccountMove {
  /** The new account already shares the chat's record, so there is nothing to pick or merge. */
  isShared: boolean;
  /** Otherwise the chats the account knows and has not connected yet, any of which may be it. */
  candidates: GroupRow[];
  /** The one candidate with the chat's name. */
  suggestedId: string | null;
}

type Connected = readonly Pick<EntityRow, 'accountId' | 'groupId'>[];

/** The groups the account has seen and not connected yet. */
export function openGroups(
  accountId: string,
  groups: readonly GroupRow[],
  entities: Connected,
): GroupRow[] {
  const connected = new Set(
    entities.filter((e) => e.accountId === accountId).map((e) => e.groupId),
  );
  return groups.filter(
    (g) => g.mappings.some((m) => m.accountId === accountId) && !connected.has(g.id),
  );
}

/**
 * Where a group chat goes on another account. Each bot sees its own id for one QQ group, so the
 * account may have recorded the chat as a separate group.
 */
export function accountMove(
  entity: Pick<EntityRow, 'groupId' | 'targetLabel'>,
  accountId: string,
  groups: readonly GroupRow[],
  entities: Connected,
): AccountMove {
  const own = groups.find((g) => g.id === entity.groupId);
  if (own?.mappings.some((m) => m.accountId === accountId)) {
    return { isShared: true, candidates: [], suggestedId: null };
  }
  const candidates = openGroups(accountId, groups, entities);
  const named = candidates.filter((g) => g.resolvedName === entity.targetLabel);
  return {
    isShared: false,
    candidates,
    suggestedId: named.length === 1 ? (named[0]?.id ?? null) : null,
  };
}

export const RESET_CONFIRM_TEXT =
  '当前上下文会清空，之前的消息不再带给角色，之后从新消息重新开始。原始聊天记录不会删除。';

/** What kind of chat it is, as the line under its name. */
export function chatKind(entity: Pick<EntityRow, 'chatType' | 'isAtOnlyGroup'>): string {
  if (entity.chatType === 'dm') return '私聊';
  return entity.isAtOnlyGroup ? '群聊 · 仅收 @ 消息' : '群聊';
}

/** The chats as choices, group chats first: that is where most happens. */
export function entityOptions(entities: readonly EntityRow[]): SelectOption[] {
  return [...entities]
    .sort((a, b) => (a.chatType === b.chatType ? 0 : a.chatType === 'group' ? -1 : 1))
    .map((e) => ({
      value: e.id,
      label: e.targetLabel,
      hint: `${e.chatType === 'dm' ? '私聊' : '群聊'}${e.enabled ? '' : '·已停用'}`,
    }));
}

/** The width of a control in the rows of a chat's form. */
export const CONTROL_WIDTH = 'w-full sm:w-64';

/** The bot accounts as choices, with a hint at the ones that are offline. */
export function accountOptions(accounts: readonly AccountRow[]): SelectOption[] {
  return accounts.map((a) => ({
    value: a.id,
    label: a.name,
    ...(a.status === 'connected' ? {} : { hint: '未连接' }),
  }));
}
