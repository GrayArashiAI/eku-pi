import type { TranscriptConversation } from '@eku-pi/shared';
import type { AccountRow } from '../../api/responses.js';
import { Avatar } from '../../components/Avatar.js';
import { StatusDot, Tag } from '../../components/ui/status.js';
import { formatListTime } from '../format.js';

export interface Conversation extends TranscriptConversation {
  name: string;
  avatar: string | null;
  groupId: string;
  personaId: string;
  /** The bot account in the chat; the same group can be in the list once per bot. */
  account: AccountRow | undefined;
  botName: string;
  isDm: boolean;
  enabled: boolean;
}

export function ConversationList({
  conversations,
  selected,
  onOpen,
}: {
  conversations: readonly Conversation[];
  selected: string | undefined;
  onOpen: (entityId: string) => void;
}) {
  const now = Date.now();
  return (
    <ul className="flex-1 min-h-0 overflow-y-auto p-2 space-y-px">
      {conversations.map((c) => (
        <li key={c.entityId}>
          <button
            type="button"
            aria-current={c.entityId === selected ? 'true' : undefined}
            onClick={() => onOpen(c.entityId)}
            className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[var(--radius-control)] text-left transition-colors duration-100 cursor-pointer ${
              c.entityId === selected
                ? // On a phone the list and the chat are never seen together.
                  'md:bg-[var(--color-veil-hover)]'
                : 'hover:bg-[var(--color-veil)]'
            }`}
          >
            <Avatar src={c.avatar} name={c.name} size={32} />
            <span className="flex-1 min-w-0">
              <span className="flex items-center gap-1.5">
                <span className="min-w-0 truncate font-medium">{c.name}</span>
                {c.isDm && <Tag>私聊</Tag>}
                {!c.enabled && <Tag>已停用</Tag>}
                {c.lastTurnAt !== null && (
                  <span className="ml-auto shrink-0 text-[12px] tabular-nums text-[var(--color-faint)]">
                    {formatListTime(c.lastTurnAt, now)}
                  </span>
                )}
              </span>
              {c.approving ? (
                <StatusDot tone="warning" label={`${c.botName}等你同意发送`} />
              ) : c.running ? (
                <StatusDot tone="info" label={`${c.botName}正在回复`} />
              ) : (
                <span className="block truncate text-[12px] leading-5 text-[var(--color-graphite)]">
                  {c.botName}
                  {c.preview === null ? '还没有说过话' : `：${c.preview}`}
                </span>
              )}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
