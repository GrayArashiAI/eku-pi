import type { MemoryBookDto, MemoryEntryDetailDto, MemoryEntryDto } from '@eku-pi/shared';
import { useQuery } from '@tanstack/react-query';
import { Fragment, type ReactNode } from 'react';
import { apiFetch } from '../../api/client.js';
import { Avatar, ChatPeopleContext, userAvatar } from '../../components/Avatar.js';
import { Num, SkeletonRows, Tag } from '../../components/ui/status.js';
import { formatShortDateTime } from '../format.js';
import { MessageList } from '../turns/ChatMessages.js';
import { parseResult } from '../turns/chat-batch.js';
import { LogsList, useMemoryLogs } from './LogsSection.js';
import {
  CATEGORY_TEXT,
  END_REASON_TEXT,
  formatDate,
  formatDateTime,
  formatHalfLife,
  STATUS_TEXT,
} from './memory-view.js';
import { Block, Dotted, peopleOf, Stat } from './parts.js';

const ENTRY_LOG_PAGE = 20;

export function EntryMeta({ entry, groupLabel }: { entry: MemoryEntryDto; groupLabel: string }) {
  const about = entry.about.group
    ? groupLabel
    : entry.about.users.map((u, i) => (
        <Fragment key={u.userId}>
          {i > 0 && '、'}
          <span className="mr-1 inline-flex align-[-3px]">
            <Avatar src={userAvatar(u.userId)} name={u.name} size={16} />
          </span>
          {u.name}
          <span className="text-[12px]">({u.uid})</span>
          {u.nameAtWrite !== null && `（写入时叫「${u.nameAtWrite}」）`}
        </Fragment>
      ));
  const items: ReactNode[] = [
    CATEGORY_TEXT[entry.category],
    <span>关于 {about}</span>,
    <span className="tabular-nums">{formatDate(entry.createdAt)}</span>,
  ];
  if (entry.updatedAt !== entry.createdAt) {
    items.push(<span className="tabular-nums">更新于 {formatShortDateTime(entry.updatedAt)}</span>);
  }
  if (entry.status !== 'active') {
    const reason = entry.endReason === null ? undefined : END_REASON_TEXT[entry.endReason];
    items.push(
      <span>
        {STATUS_TEXT[entry.status]}
        {entry.endedAt !== null && (
          <span className="tabular-nums"> {formatDate(entry.endedAt)}</span>
        )}
        {reason !== undefined && `（${reason}）`}
      </span>,
    );
  } else if (entry.clarity === null || entry.forgetAt === null) {
    items.push('不会遗忘');
  } else {
    items.push(
      <span>
        清晰度 <Num>{entry.clarity.toFixed(2)}</Num>
      </span>,
      <span className="tabular-nums">约 {formatDate(entry.forgetAt)} 遗忘</span>,
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[13px] text-[var(--color-graphite)]">
      <Dotted items={items} />
    </div>
  );
}

export function EntryBadges({ entry }: { entry: MemoryEntryDto }) {
  const badges: string[] = [];
  if (entry.origin === 'owner') badges.push('手动');
  if (entry.origin === 'remember_tool') badges.push('主动记录');
  if (entry.isKept) badges.push('置顶');
  return (
    <>
      {badges.map((b) => (
        <span key={b} className="mr-1.5 align-[1px]">
          <Tag>{b}</Tag>
        </span>
      ))}
    </>
  );
}

export function EntryDetail({
  entry,
  book,
  groupLabel,
}: {
  entry: MemoryEntryDto;
  book: MemoryBookDto;
  groupLabel: string;
}) {
  const detailQ = useQuery({
    queryKey: ['memory-entry', entry.id],
    queryFn: () =>
      apiFetch<MemoryEntryDetailDto>(`/api/memory/entries/${encodeURIComponent(entry.id)}`),
  });
  const logsQ = useMemoryLogs(book, { action: null, memoryId: entry.id, limit: ENTRY_LOG_PAGE });
  const detail = detailQ.data;

  return (
    <div className="mt-3 rounded-[var(--radius-panel)] border border-[var(--color-hairline)] bg-[var(--color-canvas)] p-4 space-y-4">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        <Stat label="半衰期">
          <Num>{formatHalfLife(entry.halfLifeDays)}</Num> 天
        </Stat>
        <Stat label="复习">
          <Num>{entry.reviewCount}</Num> 次
        </Stat>
        <Stat label="来源时间">
          <span className="tabular-nums">{formatDateTime(entry.sourceLastMsgAt)}</span>
        </Stat>
        <Stat label="上次复习">
          <span className="tabular-nums">{formatDateTime(entry.lastReviewedAt)}</span>
        </Stat>
      </div>

      <Block title="来源消息" count={entry.sourceCount}>
        {detailQ.isError ? (
          <p className="text-[13px] text-[var(--color-destructive-fg)]">{detailQ.error.message}</p>
        ) : !detail ? (
          <SkeletonRows rows={2} />
        ) : detail.sources.length === 0 ? (
          <p className="text-[13px] text-[var(--color-graphite)]">
            {entry.origin === 'owner' ? '手动添加的条目没有来源消息' : '没有来源消息'}
          </p>
        ) : (
          <div className="space-y-1.5">
            {detail.sources.map((s) =>
              s.xml === null ? (
                <p key={s.messageId} className="text-[13px] text-[var(--color-graphite)]">
                  <Num>m{s.seq}</Num> 所在的账号已删除，看不到这条消息
                </p>
              ) : (
                <ChatPeopleContext key={s.messageId} value={peopleOf(book)}>
                  <MessageList messages={parseResult(s.xml).messages} />
                </ChatPeopleContext>
              ),
            )}
          </div>
        )}
      </Block>

      {detail && detail.mergedFrom.length > 0 && (
        <Block title="合并自" count={detail.mergedFrom.length}>
          <ul className="divide-y divide-[var(--color-divider)]">
            {detail.mergedFrom.map((m) => (
              <li key={m.id} className="py-1.5 space-y-0.5">
                <p className="text-[13px] break-words">{m.content}</p>
                <EntryMeta entry={m} groupLabel={groupLabel} />
              </li>
            ))}
          </ul>
        </Block>
      )}

      <Block title="记录">
        <LogsList query={logsQ} emptyText="还没有记录" nested shownEntryId={entry.id} />
      </Block>
    </div>
  );
}
