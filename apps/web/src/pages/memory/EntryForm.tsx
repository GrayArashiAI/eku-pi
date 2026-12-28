import {
  MEMORY_ENTRY_MAX_CHARS,
  type MemoryCategory,
  type MemoryEntryDto,
  type MemoryPersonDto,
} from '@eku-pi/shared';
import { useState } from 'react';
import { Avatar, userAvatar } from '../../components/Avatar.js';
import { Button } from '../../components/ui/button.js';
import { Field, SearchInput, Textarea } from '../../components/ui/input.js';
import { Select, type SelectOption } from '../../components/ui/select.js';
import { InlineBanner } from '../../components/ui/status.js';
import { Checkbox, Switch } from '../../components/ui/toggle.js';
import {
  CATEGORY_ORDER,
  CATEGORY_TEXT,
  contentDraftError,
  draftProblem,
  type EntryDraft,
  personLabel,
} from './memory-view.js';

const CATEGORY_OPTIONS: SelectOption[] = CATEGORY_ORDER.map((c) => ({
  value: c,
  label: CATEGORY_TEXT[c],
}));

/** People shown as checkboxes before the list needs a filter box. */
const PEOPLE_WITHOUT_FILTER = 12;

export function EntryForm({
  initial,
  people,
  groupLabel,
  submitLabel,
  pending,
  error,
  isChanged,
  onSubmit,
  onCancel,
}: {
  initial: EntryDraft;
  /** Members to pick from, including anyone the entry already names. */
  people: MemoryPersonDto[];
  groupLabel: string;
  submitLabel: string;
  pending: boolean;
  error: string | null;
  isChanged: (draft: EntryDraft) => boolean;
  onSubmit: (draft: EntryDraft) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [peopleFilter, setPeopleFilter] = useState('');
  const contentError =
    draft.content === '' ? null : contentDraftError(draft.content, MEMORY_ENTRY_MAX_CHARS);
  const problem = draftProblem(draft, MEMORY_ENTRY_MAX_CHARS, groupLabel);
  const visible =
    peopleFilter === ''
      ? people
      : people.filter((p) => p.name.includes(peopleFilter) || p.uid.includes(peopleFilter));
  // In the order they were picked, so a pick the filter now hides is still named.
  const picked = draft.userIds.flatMap((id) => people.filter((p) => p.userId === id));
  const toggleUser = (userId: string, checked: boolean) =>
    setDraft((d) => ({
      ...d,
      userIds: checked ? [...d.userIds, userId] : d.userIds.filter((id) => id !== userId),
    }));

  return (
    <div className="space-y-4 rounded-[var(--radius-panel)] border border-[var(--color-hairline)] bg-[var(--color-canvas)] p-4">
      <Field label="内容" help="写成一行，角色会在回忆时原样读到。">
        <Textarea
          rows={2}
          value={draft.content}
          placeholder="如：小明下个月要考研，别在群里催他打游戏"
          aria-invalid={contentError !== null}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.preventDefault();
          }}
          onChange={(e) => {
            const content = e.target.value;
            setDraft((d) => ({ ...d, content }));
          }}
        />
        <div className="flex items-center justify-between gap-3 text-[12px]">
          <span className="text-[var(--color-destructive-fg)]">{contentError}</span>
          <span className="text-[var(--color-graphite)] tabular-nums">
            {draft.content.length} / {MEMORY_ENTRY_MAX_CHARS}
          </span>
        </div>
      </Field>

      <div className="grid grid-cols-1 sm:grid-cols-[180px_minmax(0,1fr)] gap-4">
        <Field label="分类">
          <Select
            ariaLabel="分类"
            value={draft.category}
            options={CATEGORY_OPTIONS}
            onChange={(v) => setDraft((d) => ({ ...d, category: v as MemoryCategory }))}
          />
        </Field>
        <Field label="关于">
          <div className="space-y-2.5 pt-1">
            <Switch
              checked={draft.aboutGroup}
              onChange={(aboutGroup) => setDraft((d) => ({ ...d, aboutGroup }))}
              label={groupLabel}
            />
            {!draft.aboutGroup &&
              (people.length === 0 ? (
                <p className="text-[13px] text-[var(--color-graphite)]">这个聊天还没有群友资料</p>
              ) : (
                <div className="space-y-2">
                  {people.length > PEOPLE_WITHOUT_FILTER && (
                    <SearchInput
                      className="max-w-xs"
                      aria-label="筛选群友"
                      placeholder="按名字或 uid 筛选"
                      value={peopleFilter}
                      onChange={(e) => setPeopleFilter(e.target.value)}
                    />
                  )}
                  <div className="max-h-44 overflow-y-auto flex flex-wrap gap-x-5 gap-y-2 py-0.5">
                    {visible.map((p) => (
                      <Checkbox
                        key={p.userId}
                        avatar={<Avatar src={userAvatar(p.userId)} name={p.name} size={16} />}
                        label={personLabel(p)}
                        checked={draft.userIds.includes(p.userId)}
                        onChange={(checked) => toggleUser(p.userId, checked)}
                      />
                    ))}
                    {visible.length === 0 && (
                      <span className="text-[13px] text-[var(--color-graphite)]">
                        没有匹配的群友
                      </span>
                    )}
                  </div>
                  <p className="text-[12px] text-[var(--color-graphite)] tabular-nums break-words">
                    已选 {draft.userIds.length} 人
                    {picked.length > 0 && `：${picked.map(personLabel).join('、')}`}
                  </p>
                </div>
              ))}
          </div>
        </Field>
      </div>

      {error !== null && <InlineBanner tone="destructive" title={error} />}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {problem !== null && draft.content !== '' && contentError === null && (
          <span className="mr-auto text-[12px] text-[var(--color-graphite)]">{problem}</span>
        )}
        <Button size="sm" variant="ghost" onClick={onCancel}>
          取消
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={problem !== null || pending || !isChanged(draft)}
          onClick={() => onSubmit(draft)}
        >
          {pending ? '保存中…' : submitLabel}
        </Button>
      </div>
    </div>
  );
}

/** The group's members plus anyone an entry names who is no longer in the list. */
export function withNamed(
  people: MemoryPersonDto[],
  entry: MemoryEntryDto | null,
): MemoryPersonDto[] {
  if (!entry) return people;
  const known = new Set(people.map((p) => p.userId));
  const extra = entry.about.users
    .filter((u) => !known.has(u.userId))
    .map((u) => ({ userId: u.userId, uid: u.uid, name: u.name }));
  return [...people, ...extra];
}
