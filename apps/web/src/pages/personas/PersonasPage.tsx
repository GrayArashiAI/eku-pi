import type { SandboxHealthStatus } from '@eku-pi/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Upload } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { apiFetch, downloadFile } from '../../api/client.js';
import type { EntityRow, PersonaRow, PersonasResponse } from '../../api/responses.js';
import { Avatar, accountAvatar } from '../../components/Avatar.js';
import { RowMenu } from '../../components/RowMenu.js';
import { Button } from '../../components/ui/button.js';
import { ConfirmDialog } from '../../components/ui/dialog.js';
import { Frame, PageHeader } from '../../components/ui/page.js';
import { EmptyState, InlineBanner, SkeletonRows, StatusDot } from '../../components/ui/status.js';
import { toolsOff, workspaceProblem } from './abilities.js';
import { PersonaEditor } from './PersonaEditor.js';
import {
  type Capabilities,
  draftOf,
  keepDraft,
  NEW_PERSONA,
  personaPatch,
  pruneDrafts,
} from './persona-draft.js';
import { chatsText, parseTarget, promptExcerpt, soleAccount, targetOf } from './persona-view.js';

/** The characters, or the one the address names. */
export function PersonasPage({
  target,
  onOpen,
}: {
  /** The id of the character to edit, `new` for one that is not created yet, and its tab. */
  target?: string;
  onOpen: (target?: string, options?: { replace: boolean }) => void;
}) {
  const qc = useQueryClient();
  const importRef = useRef<HTMLInputElement>(null);
  const [deleteTarget, setDeleteTarget] = useState<PersonaRow | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { id: openId, tab, goal } = parseTarget(target);
  const lastOpen = useRef<string>(undefined);
  /** The list is right behind the editor in the browser's history. */
  const isListBehind = useRef(false);

  const personasQ = useQuery({
    queryKey: ['personas'],
    queryFn: () => apiFetch<PersonasResponse>('/api/personas'),
  });
  const entitiesQ = useQuery({
    queryKey: ['entities'],
    queryFn: () => apiFetch<{ entities: EntityRow[] }>('/api/entities'),
  });
  const chatsOf = (personaId: string) =>
    entitiesQ.data?.entities.filter((e) => e.personaId === personaId);
  const avatarOf = (personaId: string) => {
    const accountId = soleAccount(chatsOf(personaId) ?? []);
    return accountId && accountAvatar(accountId);
  };

  const open = (id: string) => {
    setFeedback(null);
    setError(null);
    isListBehind.current = true;
    onOpen(id);
  };
  const toList = () => {
    if (isListBehind.current) window.history.back();
    else onOpen(undefined, { replace: true });
  };

  const deleteMut = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/personas/${id}`, { method: 'DELETE' }),
    onSuccess: (_d, deletedId) => {
      keepDraft(deletedId, null);
      setError(null);
      setFeedback('角色已删除');
      if (openId === deletedId) {
        // Its card is gone, so the focus goes to 新建角色.
        lastOpen.current = NEW_PERSONA;
        toList();
      }
      void qc.invalidateQueries({ queryKey: ['personas'] });
    },
    onError: (e) => {
      setFeedback(null);
      setError(e.message);
    },
    onSettled: () => setDeleteTarget(null),
  });

  const exportMut = useMutation({
    mutationFn: (p: PersonaRow) => downloadFile(`/api/personas/${p.id}/export`, 'persona.json'),
    onSuccess: () => setError(null),
    onError: (e) => {
      setFeedback(null);
      setError(e.message);
    },
  });

  const importMut = useMutation({
    mutationFn: (file: File) =>
      apiFetch<{
        id: string;
        workspace: Capabilities['workspace'];
        preSendInjectionCheck: boolean;
      }>('/api/personas/import', { method: 'POST', body: file }),
    onSuccess: ({ workspace, preSendInjectionCheck }) => {
      setError(null);
      setFeedback(
        [
          '角色已导入。',
          workspace === 'commands'
            ? '这份文件允许角色运行命令，不需要的话在「能力」页的「工作区」里改。'
            : '',
          preSendInjectionCheck
            ? ''
            : '这份文件关闭了发出前安全检查，需要的话在「发言判断」页重新打开。',
          '表情包和 Skill 不随角色导入，需要的话分别在角色的「能力」和「Skill」页里选。',
        ].join(''),
      );
      void qc.invalidateQueries({ queryKey: ['personas'] });
    },
    onError: (e) => {
      setFeedback(null);
      setError(e.message);
    },
  });

  const data = personasQ.data;
  const personas = data?.personas ?? [];
  const editing = personas.find((p) => p.id === openId);

  useEffect(() => {
    if (data) pruneDrafts(data.personas.map((p) => p.id));
  }, [data]);

  // Back in the list, the focus returns to what opened the editor.
  useEffect(() => {
    if (openId === undefined) {
      isListBehind.current = false;
      if (lastOpen.current !== undefined) {
        document
          .querySelector<HTMLElement>(`[data-persona="${CSS.escape(lastOpen.current)}"]`)
          ?.focus();
      }
    }
    lastOpen.current = openId;
  }, [openId]);

  const exportItem = (p: PersonaRow) => ({
    label: '导出',
    disabled: exportMut.isPending,
    onSelect: () => exportMut.mutate(p),
  });
  const deleteItem = (p: PersonaRow) => ({ label: '删除…', onSelect: () => setDeleteTarget(p) });

  const newButton = (
    <Button variant="primary" data-persona={NEW_PERSONA} onClick={() => open(NEW_PERSONA)}>
      <Plus className="w-3.5 h-3.5" strokeWidth={1.75} aria-hidden="true" />
      {draftOf(NEW_PERSONA) ? '继续新建' : '新建角色'}
    </Button>
  );

  const banners = (
    <>
      {error && <InlineBanner tone="destructive" title={error} />}
      {feedback && <InlineBanner tone="success" title={feedback} />}
    </>
  );

  const deleteDialog = (
    <ConfirmDialog
      open={deleteTarget !== null}
      title={`删除角色「${deleteTarget?.name ?? ''}」？`}
      description="还有对话在用，或者还有记忆时不能删除。删除后无法恢复，需要的话先导出一份。"
      confirmLabel="删除角色"
      busy={deleteMut.isPending}
      onClose={() => setDeleteTarget(null)}
      onConfirm={() => {
        if (deleteTarget) deleteMut.mutate(deleteTarget.id);
      }}
    />
  );

  if (data && openId !== undefined && (openId === NEW_PERSONA || editing)) {
    return (
      <>
        <PersonaEditor
          key={openId}
          persona={editing ?? null}
          data={data}
          isStale={personasQ.isError}
          // While the chats are unknown, one of them may use it.
          isUsed={editing !== undefined && chatsOf(openId)?.length !== 0}
          avatar={avatarOf(openId)}
          onReload={() => void personasQ.refetch()}
          notice={banners}
          tab={tab}
          goal={goal}
          onTab={(next) => onOpen(targetOf(openId, next), { replace: true })}
          menu={
            editing && (
              <RowMenu
                label={`「${editing.name}」`}
                items={[exportItem(editing), deleteItem(editing)]}
              />
            )
          }
          onBack={toList}
          onCreated={(id) => {
            setFeedback('角色已创建');
            onOpen(targetOf(id, tab), { replace: true });
          }}
        />
        {deleteDialog}
      </>
    );
  }

  return (
    <div className="page-stack">
      <PageHeader
        title="角色设定"
        count={data && personas.length}
        description="配置角色的性格、能力、发言判断和记忆，不同对话可绑定不同角色。"
        actions={
          <>
            <input
              ref={importRef}
              type="file"
              accept=".json,application/json"
              aria-label="角色文件"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) importMut.mutate(file);
              }}
            />
            <Button
              title="导入从这里导出的角色文件"
              disabled={importMut.isPending}
              onClick={() => importRef.current?.click()}
            >
              <Upload className="w-3.5 h-3.5" strokeWidth={1.75} aria-hidden="true" />
              {importMut.isPending ? '导入中…' : '导入'}
            </Button>
            {personas.length > 0 && newButton}
          </>
        }
      />

      {banners}
      {personasQ.isSuccess && openId !== undefined && (
        <InlineBanner tone="warning" title="没有找到这个角色，可能已经删除了" />
      )}

      {personasQ.isLoading ? (
        <SkeletonRows rows={3} />
      ) : personasQ.isError ? (
        <InlineBanner
          tone="destructive"
          title="角色加载失败"
          detail={personasQ.error.message}
          action={
            <Button size="sm" onClick={() => void personasQ.refetch()}>
              重试
            </Button>
          }
        />
      ) : personas.length === 0 ? (
        <Frame>
          <EmptyState
            title="还没有角色"
            description="创建角色后可在「对话接入」中绑定"
            action={newButton}
          />
        </Frame>
      ) : (
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,300px),1fr))] gap-4">
          {personas.map((p) => (
            <PersonaCard
              key={p.id}
              persona={p}
              chats={chatsOf(p.id)}
              chatsFailed={entitiesQ.isError}
              avatar={avatarOf(p.id)}
              onOpen={() => open(p.id)}
              menu={<RowMenu label={`「${p.name}」`} items={[exportItem(p), deleteItem(p)]} />}
            />
          ))}
        </ul>
      )}

      {deleteDialog}
    </div>
  );
}

/** One character: who it is, where it chats, and what of it is unlike a new one. */
function PersonaCard({
  persona: p,
  chats,
  chatsFailed,
  avatar,
  onOpen,
  menu,
}: {
  persona: PersonaRow;
  /** Undefined until they are loaded. */
  chats: readonly EntityRow[] | undefined;
  chatsFailed: boolean;
  avatar: string | null;
  onOpen: () => void;
  menu: ReactNode;
}) {
  const sandboxQ = useQuery({
    queryKey: ['sandbox-status'],
    queryFn: () => apiFetch<SandboxHealthStatus>('/api/sandbox/status'),
  });
  const draft = draftOf(p.id);
  const off = toolsOff(p.capabilities);
  const notes = [
    draft && Object.keys(personaPatch(p, draft)).length > 0 && '有未保存的改动',
    off.length > 0 && `关闭了${off.join('、')}`,
  ].filter((text) => typeof text === 'string');
  const chatsLine = chats ? chatsText(chats) : chatsFailed ? '对话加载失败' : undefined;
  return (
    <li className="relative flex flex-col gap-3 p-4 rounded-[var(--radius-panel)] bg-[var(--color-paper)] shadow-raised transition-colors hover:bg-[var(--color-layer)] has-[[data-persona]:focus-visible]:outline-2 has-[[data-persona]:focus-visible]:outline-offset-2 has-[[data-persona]:focus-visible]:outline-[var(--color-ring)]">
      <div className="flex items-center gap-2.5">
        <Avatar src={avatar} name={p.name} size={32} />
        <div className="min-w-0 flex-1">
          <button
            type="button"
            data-persona={p.id}
            onClick={onOpen}
            // Its area is the whole card, which shows the focus too.
            className="block max-w-full truncate text-left text-[13px] leading-5 font-medium outline-none cursor-pointer after:absolute after:inset-0 after:content-['']"
          >
            {p.name}
          </button>
          {p.aliases.length > 0 && (
            <p className="truncate text-[12px] leading-4 text-[var(--color-graphite)]">
              {p.aliases.join('、')}
            </p>
          )}
        </div>
        <div className="relative z-10 -mr-1">{menu}</div>
      </div>
      <p className="line-clamp-3 text-[13px] leading-5 text-[var(--color-graphite)] [overflow-wrap:anywhere]">
        {promptExcerpt(p.systemPrompt) || '未填写角色提示词'}
      </p>
      <div className="mt-auto pt-3 border-t border-[var(--color-hairline)] text-[12px] leading-[18px] text-[var(--color-graphite)]">
        <p className="truncate min-h-[18px]" title={chatsLine}>
          {chatsLine}
        </p>
        {notes.length > 0 && <p>{notes.join(' · ')}</p>}
        {workspaceProblem(p.capabilities.workspace, sandboxQ.data) !== null && (
          <StatusDot
            tone="warning"
            label={sandboxQ.data?.reachable ? '命令不可用' : '工作区不可用'}
          />
        )}
      </div>
    </li>
  );
}
