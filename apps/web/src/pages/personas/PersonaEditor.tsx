import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type { PersonaRow, PersonasResponse } from '../../api/responses.js';
import { Avatar } from '../../components/Avatar.js';
import { Button } from '../../components/ui/button.js';
import { ConfirmDialog } from '../../components/ui/dialog.js';
import { InlineBanner } from '../../components/ui/status.js';
import { SegmentedToggle } from '../../components/ui/toggle.js';
import { useStickerPacks } from '../stickers/use-sticker-packs.js';
import { AbilitiesTab } from './AbilitiesTab.js';
import { JudgmentTab } from './JudgmentTab.js';
import { JUDGMENT_FIELDS, type JudgmentKey, judgmentProblem } from './judgment-fields.js';
import { MemoryTab } from './MemoryTab.js';
import { ProfileTab } from './ProfileTab.js';
import type { ParamSource } from './params.js';
import {
  type Capabilities,
  draftOf,
  keepDraft,
  NEW_PERSONA,
  newPersona,
  type PersonaEdits,
  type PersonaPatch,
  packIdsAfter,
  personaPatch,
  restartsChats,
} from './persona-draft.js';
import { MEMORY_FIELDS, type MemoryFieldKey, memoryValue } from './persona-memory.js';
import { PERSONA_TABS, type PersonaTab, type SettingTarget } from './persona-view.js';

const CREATE_KEY = ['create-persona'];

/** One character, or a new one: four tabs over one set of edits, saved together. */
export function PersonaEditor({
  persona,
  data,
  isStale,
  isUsed,
  avatar,
  onReload,
  notice,
  menu,
  tab,
  goal,
  onTab,
  onBack,
  onCreated,
}: {
  /** null: a new one. */
  persona: PersonaRow | null;
  data: PersonasResponse;
  /** The last load failed, so `persona` may be older than what is stored. */
  isStale: boolean;
  /** A chat uses the character. */
  isUsed: boolean;
  /** The picture of the character; null shows the first letter of the name. */
  avatar: string | null;
  onReload: () => void;
  /** What the page has to say, above the name. */
  notice?: ReactNode;
  menu?: ReactNode;
  tab: PersonaTab;
  /** The setting on the tab to go to. */
  goal: SettingTarget | null;
  onTab: (tab: PersonaTab) => void;
  onBack: () => void;
  onCreated: (id: string) => void;
}) {
  const qc = useQueryClient();
  const draftKey = persona?.id ?? NEW_PERSONA;
  const base = useMemo(() => persona ?? newPersona(data), [persona, data]);
  const [edits, setEdits] = useState<PersonaEdits>(() => draftOf(draftKey) ?? {});
  const [isDiscarding, setIsDiscarding] = useState(false);
  /** How often saving was tried without a name. */
  const [nameAsked, setNameAsked] = useState(0);
  const headRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  const packs = useStickerPacks().data?.stickerPacks;
  const patch = personaPatch(
    base,
    edits,
    packs?.map((pack) => pack.id),
  );
  const isDirty = Object.keys(patch).length > 0;
  const problem = judgmentProblem(
    edits.judgment ?? {},
    base.judgmentConfig,
    data.defaultJudgmentConfig,
  );
  const name = edits.name ?? base.name;
  const isNameMissing = name.trim() === '';
  const capabilities: Capabilities = { ...base.capabilities, ...edits.capabilities };

  const edit = (change: PersonaEdits) => setEdits((prev) => ({ ...prev, ...change }));
  const judgment: ParamSource<JudgmentKey> = {
    specs: JUDGMENT_FIELDS,
    currentOf: (key) => base.judgmentConfig[key],
    defaultOf: (key) => data.defaultJudgmentConfig[key],
    edits: edits.judgment ?? {},
    onEdit: (next) => edit({ judgment: next }),
  };
  const memory: ParamSource<MemoryFieldKey> = {
    specs: MEMORY_FIELDS,
    currentOf: (key) => memoryValue(base.memoryConfig, key),
    defaultOf: (key) => memoryValue(data.defaultMemoryConfig, key),
    edits: edits.memory ?? {},
    onEdit: (next) => edit({ memory: next }),
  };

  const editCapabilities = (change: Partial<Capabilities>) =>
    setEdits((prev) => ({ ...prev, capabilities: { ...prev.capabilities, ...change } }));

  const [opensAtTop] = useState(goal === null);
  useEffect(() => {
    if (!opensAtTop) return;
    headRef.current?.scrollIntoView({ block: 'nearest' });
    titleRef.current?.focus({ preventScroll: true });
  }, [opensAtTop]);

  useEffect(() => {
    keepDraft(draftKey, isDirty ? edits : null);
  }, [draftKey, edits, isDirty]);

  useEffect(() => {
    if (nameAsked > 0) nameRef.current?.focus();
  }, [nameAsked]);

  const saveMut = useMutation({
    mutationKey: persona ? undefined : CREATE_KEY,
    mutationFn: ({ body }: { body: PersonaPatch; edits: PersonaEdits }) =>
      persona
        ? apiFetch<{ id?: string }>(`/api/personas/${persona.id}`, {
            method: 'PATCH',
            body: JSON.stringify(body),
          })
        : apiFetch<{ id?: string }>('/api/personas', {
            method: 'POST',
            body: JSON.stringify(body),
          }),
    onSuccess: async ({ id }, saved) => {
      // Before the edits go, so the fields never show the old values in between.
      await qc.invalidateQueries({ queryKey: ['personas'] });
      // Without the new values to show, the edits stay in their place.
      if (persona && qc.getQueryState(['personas'])?.status === 'error') return;
      // What was typed while it saved is still to be saved, by now under the id of a new persona.
      const rest = draftOf(draftKey);
      const isDone = rest === undefined || rest === saved.edits;
      if (persona) {
        if (isDone) keepDraft(draftKey, null);
      } else {
        keepDraft(draftKey, null);
        if (!isDone && id !== undefined) keepDraft(id, rest);
      }
      setEdits((current) => (current === saved.edits ? {} : current));
    },
  });

  // One that another visit to this form started counts too; its draft is gone once it is done.
  const isCreating = useIsMutating({ mutationKey: CREATE_KEY }) > 0 && !persona;
  const wasCreating = useRef(isCreating);
  useEffect(() => {
    if (wasCreating.current && !isCreating) setEdits(draftOf(NEW_PERSONA) ?? {});
    wasCreating.current = isCreating;
  }, [isCreating]);
  const isBusy = saveMut.isPending || isCreating;

  const save = () => {
    if (isBusy || problem !== null) return;
    if (isNameMissing) {
      onTab('profile');
      setNameAsked((n) => n + 1);
    } else if (isDirty) {
      saveMut.mutate(
        { body: patch, edits },
        {
          // Not called once the owner has left the editor.
          onSuccess: ({ id }) => {
            if (!persona && id !== undefined) onCreated(id);
          },
        },
      );
    }
  };

  const isSaved = saveMut.isSuccess && !isDirty;
  const isReloadMissing = saveMut.isSuccess && isStale && isDirty;

  return (
    <form
      // Its bar stands at the bottom of the window however short a tab is.
      className="max-w-[960px] mx-auto -mb-20 min-h-[calc(100dvh-80px)] md:min-h-[calc(100dvh-120px)] flex flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <div ref={headRef} className="scroll-mt-16 space-y-5">
        {notice}
        <div className="flex items-center gap-2.5">
          <Button
            variant="ghost"
            size="icon"
            aria-label="返回角色列表"
            title="返回角色列表"
            className="-ml-1.5"
            onClick={onBack}
          >
            <ArrowLeft className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
          </Button>
          {persona && <Avatar src={avatar} name={persona.name} size={28} />}
          <h1
            ref={titleRef}
            tabIndex={-1}
            className="outline-none min-w-0 flex-1 truncate text-[15px] leading-5 font-medium"
          >
            {persona?.name ?? '新建角色'}
          </h1>
          {menu}
        </div>
      </div>

      <div className="pt-5 pb-6">
        <SegmentedToggle
          ariaLabel="角色设定的部分"
          value={tab}
          options={PERSONA_TABS}
          onChange={onTab}
        />
      </div>

      <div className="pb-8">
        {tab === 'profile' && (
          <ProfileTab
            profile={{
              name,
              aliases: edits.aliases ?? base.aliases.join(', '),
              systemPrompt: edits.systemPrompt ?? base.systemPrompt,
              background: edits.background ?? base.background,
            }}
            onChange={edit}
            capabilities={capabilities}
            onCapabilities={editCapabilities}
            nameRef={nameRef}
            isNameMissing={nameAsked > 0 && isNameMissing}
          />
        )}
        {tab === 'abilities' && (
          <AbilitiesTab
            capabilities={capabilities}
            onCapabilities={editCapabilities}
            packIds={packIdsAfter(base.stickerPackIds, edits.stickerPacks)}
            onPack={(id, on) =>
              setEdits((prev) => ({ ...prev, stickerPacks: { ...prev.stickerPacks, [id]: on } }))
            }
          />
        )}
        {tab === 'judgment' && (
          <JudgmentTab
            source={judgment}
            persona={persona}
            goal={goal}
            capabilities={capabilities}
            onCapabilities={editCapabilities}
            rules={edits.judgmentRules ?? base.judgmentRules}
            onRules={(judgmentRules) => edit({ judgmentRules })}
          />
        )}
        {tab === 'memory' && (
          <MemoryTab
            enabled={capabilities.memoryEnabled}
            onEnabled={(memoryEnabled) => editCapabilities({ memoryEnabled })}
            source={memory}
            judgment={judgment}
            persona={persona}
          />
        )}
      </div>

      <div className="sticky bottom-0 z-10 mt-auto -mx-5 px-5 md:mx-0 md:px-0 py-3 space-y-3 bg-[var(--color-paper)] border-t border-[var(--color-hairline)]">
        {saveMut.isError && isDirty && (
          <InlineBanner
            tone="destructive"
            title={persona ? '没有保存成功' : '没有创建成功'}
            detail={saveMut.error.message}
          />
        )}
        {isReloadMissing && (
          <InlineBanner
            tone="warning"
            title="已保存，但没能重新加载角色"
            action={
              <Button size="sm" onClick={onReload}>
                重试
              </Button>
            }
          />
        )}
        <div className="flex items-center justify-end gap-2">
          <p
            role="status"
            className={`min-w-0 flex-1 text-[13px] leading-5 ${
              problem !== null
                ? 'text-[var(--color-destructive-fg)]'
                : 'text-[var(--color-graphite)]'
            }`}
          >
            {problem ??
              (isReloadMissing
                ? ''
                : isDirty
                  ? isUsed && restartsChats(base, patch)
                    ? '保存后各对话会重新开始，只带最近的消息'
                    : '有未保存的改动'
                  : isSaved && <span className="sr-only">已保存</span>)}
          </p>
          {isDirty && (
            <Button variant="ghost" disabled={isBusy} onClick={() => setIsDiscarding(true)}>
              放弃改动
            </Button>
          )}
          <Button
            type="submit"
            variant="primary"
            disabled={isBusy || problem !== null || (persona !== null && !isDirty)}
          >
            {isBusy
              ? persona
                ? '保存中…'
                : '创建中…'
              : persona
                ? isSaved
                  ? '已保存'
                  : '保存'
                : '创建'}
          </Button>
        </div>
      </div>

      <ConfirmDialog
        open={isDiscarding}
        title="放弃未保存的改动？"
        confirmLabel="放弃改动"
        onClose={() => setIsDiscarding(false)}
        onConfirm={() => {
          setIsDiscarding(false);
          setNameAsked(0);
          saveMut.reset();
          setEdits({});
        }}
      />
    </form>
  );
}
