import type { TranscriptConversation } from '@eku-pi/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Paperclip } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type { AccountRow, EntityRow } from '../../api/responses.js';
import { ChatPeopleContext, chatAvatar } from '../../components/Avatar.js';
import { Button } from '../../components/ui/button.js';
import { SearchInput } from '../../components/ui/input.js';
import { EmptyState, InlineBanner, SkeletonRows, StatusDot } from '../../components/ui/status.js';
import { useFileDrop } from '../../components/use-file-drop.js';
import { useSearchText } from '../../components/use-search-text.js';
import { Composer } from './Composer.js';
import { type Conversation, ConversationList } from './ConversationList.js';
import { attachFiles } from './draft.js';
import { useLive } from './live.js';
import { SearchResults } from './MessageSearch.js';
import { WorkspaceContext } from './OwnerText.js';
import { Transcript, useTranscript } from './Transcript.js';

function listed(
  conversations: readonly TranscriptConversation[],
  entities: readonly EntityRow[],
  accounts: readonly AccountRow[],
): Conversation[] {
  return conversations
    .flatMap((c) => {
      const entity = entities.find((e) => e.id === c.entityId);
      if (!entity) return [];
      const account = accounts.find((a) => a.id === entity.accountId);
      return {
        ...c,
        name: entity.targetLabel,
        avatar: chatAvatar(entity),
        groupId: entity.groupId,
        personaId: entity.personaId,
        account,
        botName: account?.name ?? '机器人',
        isDm: entity.chatType === 'dm',
        enabled: entity.enabled,
      };
    })
    .sort((a, b) => (b.lastTurnAt ?? 0) - (a.lastTurnAt ?? 0));
}

/** Every chat on the left; on the right its sessions, in the order the model went through them. */
export function TurnsPage({
  target,
  onOpen,
}: {
  /** The id of an entity or of a turn, with a message of the turn as in `trn_1/m58`. */
  target: string | undefined;
  onOpen: (target?: string) => void;
}) {
  const qc = useQueryClient();
  const conversationsQ = useQuery({
    queryKey: ['transcript-conversations'],
    queryFn: () =>
      apiFetch<{ conversations: TranscriptConversation[] }>('/api/transcript/conversations'),
    refetchInterval: (q) =>
      q.state.data?.conversations.some((c) => c.running || c.waiting) ? 2000 : 5000,
  });
  const entitiesQ = useQuery({
    queryKey: ['entities'],
    queryFn: () => apiFetch<{ entities: EntityRow[] }>('/api/entities'),
  });
  const accountsQ = useQuery({
    queryKey: ['accounts'],
    queryFn: () => apiFetch<{ accounts: AccountRow[] }>('/api/accounts'),
  });
  const conversations = listed(
    conversationsQ.data?.conversations ?? [],
    entitiesQ.data?.entities ?? [],
    accountsQ.data?.accounts ?? [],
  );

  // Without a target the newest chat opens, and stays when another one becomes the newest.
  const [first, setFirst] = useState<string>();
  if (first === undefined && conversations[0]) setFirst(conversations[0].entityId);

  const [place, messageId] = target?.split('/') ?? [];
  const turnId = place?.startsWith('trn_') ? place : undefined;
  const entityId = turnId === undefined ? (place ?? first) : undefined;
  const transcriptQ = useTranscript(
    turnId !== undefined ? { turnId } : entityId !== undefined ? { entityId } : undefined,
  );
  const shownId = entityId ?? transcriptQ.data?.pages[0]?.entityId;
  const shown = conversations.find((c) => c.entityId === shownId);
  const live = useLive(shownId);
  const running = (live ?? shown)?.running ?? false;
  const approving = live ? live.approval !== null : (shown?.approving ?? false);

  // Without the live connection the list tells when there is something new.
  const revision = live ? undefined : shown?.revision;
  const seen = useRef<{ id: string | undefined; revision: string | undefined }>(undefined);
  useEffect(() => {
    const before = seen.current;
    seen.current = { id: shownId, revision };
    if (
      before?.id === shownId &&
      before?.revision !== undefined &&
      revision !== undefined &&
      before.revision !== revision
    ) {
      void qc.invalidateQueries({ queryKey: ['transcript'] });
    }
  }, [qc, shownId, revision]);

  const drop = useFileDrop(shown?.enabled ? (files) => attachFiles(shown.entityId, files) : null);
  const [sent, setSent] = useState(0);
  const search = useSearchText();
  /** Counts how often what is open was opened anew, which goes to its message again. */
  const [reopened, setReopened] = useState(0);

  const failed = conversationsQ.error ?? entitiesQ.error ?? accountsQ.error;
  const loaded = conversationsQ.data && entitiesQ.data && accountsQ.data;

  return (
    <div className="relative h-full flex">
      <div
        className={`relative w-full md:w-[260px] shrink-0 flex-col md:border-r border-[var(--color-hairline)] ${
          target === undefined ? 'flex' : 'hidden md:flex'
        }`}
      >
        {failed && (
          <div className="shrink-0 p-3">
            <InlineBanner tone="destructive" title="对话加载失败" detail={failed.message} />
          </div>
        )}
        {!loaded ? (
          !failed && (
            <div className="p-3">
              <SkeletonRows rows={5} />
            </div>
          )
        ) : conversations.length === 0 ? (
          <EmptyState title="还没有对话" description="在「对话接入」里添加聊天后会显示在这里。" />
        ) : (
          <>
            <div className="shrink-0 px-3 pt-3 pb-1">
              <SearchInput
                aria-label="搜索消息"
                placeholder="搜索消息"
                maxLength={100}
                {...search.inputProps}
              />
            </div>
            {search.text === '' ? (
              <ConversationList conversations={conversations} selected={shownId} onOpen={onOpen} />
            ) : (
              <SearchResults
                text={search.text}
                conversations={conversations}
                opened={target}
                onOpen={(to) => (to === target ? setReopened((n) => n + 1) : onOpen(to))}
              />
            )}
          </>
        )}
      </div>

      {/* On a phone it keeps its size behind the list, so that nothing moves when it shows. */}
      <div
        {...drop.dropProps}
        className={`flex flex-1 min-w-0 flex-col ${
          target === undefined ? 'max-md:invisible max-md:absolute max-md:inset-0' : ''
        } md:relative`}
      >
        {drop.over && (
          <div className="absolute inset-0 z-20 grid place-items-center pointer-events-none bg-white/75">
            <p className="flex items-center gap-2 h-10 px-4 rounded-full bg-[var(--color-paper)] text-[14px] font-medium shadow-floating animate-popover-enter">
              <Paperclip className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
              松开后添加到后台消息
            </p>
          </div>
        )}
        <div className="md:hidden shrink-0 flex items-center gap-1.5 h-11 px-3 border-b border-[var(--color-hairline)]">
          <Button variant="ghost" size="icon" aria-label="返回对话列表" onClick={() => onOpen()}>
            <ArrowLeft className="w-4 h-4" strokeWidth={1.5} />
          </Button>
          <h2 className="min-w-0 truncate font-medium">{shown?.name ?? '对话记录'}</h2>
          {running && (
            <span className="ml-auto pr-2">
              {approving ? (
                <StatusDot tone="warning" label="等你同意" />
              ) : (
                <StatusDot tone="info" label="正在回复" />
              )}
            </span>
          )}
        </div>
        {(entityId !== undefined || turnId !== undefined) && (
          <WorkspaceContext value={shownId ?? null}>
            <ChatPeopleContext value={shown ?? null}>
              <Transcript
                key={`${target ?? entityId} ${reopened}`}
                query={transcriptQ}
                live={live}
                running={running}
                personaId={shown?.personaId ?? null}
                markedTurn={turnId}
                markedMessage={messageId}
                sent={sent}
                onLatest={() => onOpen(turnId === undefined ? undefined : shownId)}
                onOpenMessage={(turn, message) => onOpen(`${turn}/${message}`)}
              />
            </ChatPeopleContext>
          </WorkspaceContext>
        )}
        {shown && (
          <Composer
            key={`composer-${shown.entityId}`}
            entityId={shown.entityId}
            botName={shown.botName}
            isDm={shown.isDm}
            enabled={shown.enabled}
            live={live !== null}
            onSent={() => {
              setSent(sent + 1);
              if (turnId !== undefined) onOpen(shown.entityId);
            }}
          />
        )}
      </div>
    </div>
  );
}
