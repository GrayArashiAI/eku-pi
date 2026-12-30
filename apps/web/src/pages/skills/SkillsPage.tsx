import type { SkillDto, SkillsResponse, SkillUpdateDto } from '@eku-pi/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type { PersonaRow, PersonasResponse } from '../../api/responses.js';
import { DetailPane, useDetailPager, useDetailPane } from '../../components/DetailPane.js';
import { GithubLink } from '../../components/GithubLink.js';
import { RowMenu } from '../../components/RowMenu.js';
import { Button } from '../../components/ui/button.js';
import { ConfirmDialog } from '../../components/ui/dialog.js';
import { Frame, PageHeader } from '../../components/ui/page.js';
import { EmptyState, InlineBanner, SkeletonRows } from '../../components/ui/status.js';
import { Switch } from '../../components/ui/toggle.js';
import { switched } from '../switched.js';
import { AddSkillsForm } from './AddSkillsForm.js';
import { SkillDetail } from './SkillDetail.js';
import { compareUrl, shortCommit, skillUrl } from './skill-view.js';

/** The name, which opens the skill, over what it is for. */
function NameCell({
  skill,
  onOpen,
  children,
}: {
  skill: SkillDto;
  onOpen: () => void;
  /** What the other columns say, where there is no room for them. */
  children: ReactNode;
}) {
  return (
    <>
      <button
        type="button"
        data-detail-item={skill.id}
        onClick={onOpen}
        className="font-medium text-left cursor-pointer hover:underline [overflow-wrap:anywhere]"
      >
        {skill.name}
      </button>
      <p className="pt-0.5 text-[12px] leading-[18px] text-[var(--color-graphite)] line-clamp-2 text-pretty [overflow-wrap:anywhere]">
        {skill.description}
      </p>
      <div className="md:hidden pt-1 text-[12px] leading-[18px]">{children}</div>
    </>
  );
}

function SkillTable({
  skills,
  personas,
  switching,
  updatingId,
  onOpen,
  onSwitch,
  onUpdate,
  onDelete,
}: {
  skills: readonly SkillDto[];
  personas: readonly PersonaRow[];
  switching: boolean;
  updatingId: string | null;
  onOpen: (id: string) => void;
  onSwitch: (skill: SkillDto, personaIds: string[]) => void;
  onUpdate: (skill: SkillDto) => void;
  onDelete: (skill: SkillDto) => void;
}) {
  const source = (skill: SkillDto) => (
    <>
      <GithubLink href={skillUrl(skill)}>{skill.repo}</GithubLink>
      <span className="text-[var(--color-graphite)]">
        {' '}
        · {updatingId === skill.id ? '更新中…' : shortCommit(skill.commit)}
      </span>
    </>
  );
  return (
    <table className="data-table table-fixed">
      <thead>
        <tr>
          <th>名称</th>
          <th className="hidden md:table-cell w-56">GitHub</th>
          <th className="w-28 md:w-44">启用</th>
          <th className="w-[52px] pointer-coarse:w-[60px]">
            <span className="sr-only">操作</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {skills.map((skill) => (
          <tr key={skill.id}>
            <td>
              <NameCell skill={skill} onOpen={() => onOpen(skill.id)}>
                {source(skill)}
              </NameCell>
            </td>
            <td className="hidden md:table-cell">{source(skill)}</td>
            <td>
              <div className="flex flex-wrap gap-x-4 gap-y-2">
                {personas.map((p) => (
                  <Switch
                    key={p.id}
                    label={p.name}
                    checked={skill.personaIds.includes(p.id)}
                    disabled={switching}
                    onChange={(on) => onSwitch(skill, switched(skill.personaIds, p.id, on))}
                  />
                ))}
                {personas.length === 0 && (
                  <span className="text-[var(--color-graphite)]">还没有角色</span>
                )}
              </div>
            </td>
            <td className="text-right">
              <RowMenu
                label={`「${skill.name}」`}
                items={[
                  { label: '查看', onSelect: () => onOpen(skill.id) },
                  {
                    label: '更新',
                    disabled: updatingId !== null,
                    onSelect: () => onUpdate(skill),
                  },
                  { label: '删除…', onSelect: () => onDelete(skill) },
                ]}
              />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function SkillsPage() {
  const qc = useQueryClient();
  const [side, setSide] = useState<{ kind: 'add' } | { kind: 'skill'; id: string } | null>(null);
  const [deleting, setDeleting] = useState<SkillDto | null>(null);
  const [notice, setNotice] = useState<{
    tone: 'success' | 'destructive';
    title: string;
    action?: ReactNode;
  } | null>(null);
  const skillsQ = useQuery({
    queryKey: ['skills'],
    queryFn: () => apiFetch<SkillsResponse>('/api/skills'),
  });
  const personasQ = useQuery({
    queryKey: ['personas'],
    queryFn: () => apiFetch<PersonasResponse>('/api/personas'),
  });
  const skills = skillsQ.data?.skills ?? [];
  const personas = personasQ.data?.personas ?? [];
  const loadError = skillsQ.error ?? personasQ.error;

  const pane = useDetailPane({ beside: false, onClose: () => setSide(null) });
  const openSkill = (id: string) => {
    setSide({ kind: 'skill', id });
    pane.show();
  };
  const pager = useDetailPager({
    pane,
    items: skills,
    itemId: side?.kind === 'skill' ? side.id : null,
    idOf: (s) => s.id,
    open: (s) => openSkill(s.id),
  });
  const shown = side?.kind === 'skill' ? skills.find((s) => s.id === side.id) : undefined;

  const reload = () => qc.invalidateQueries({ queryKey: ['skills'] });
  const failed = (err: Error) => setNotice({ tone: 'destructive', title: err.message });
  const switchMut = useMutation({
    mutationFn: ({ skill, personaIds }: { skill: SkillDto; personaIds: string[] }) =>
      apiFetch(`/api/skills/${skill.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ personaIds }),
      }),
    onMutate: () => setNotice(null),
    onError: failed,
    onSettled: reload,
  });
  const updateMut = useMutation({
    mutationFn: (skill: SkillDto) =>
      apiFetch<SkillUpdateDto>(`/api/skills/${skill.id}/update`, { method: 'POST' }),
    onMutate: () => setNotice(null),
    onSuccess: ({ updated, skill }, before) =>
      setNotice({
        tone: 'success',
        title: updated
          ? `「${skill.name}」已更新到 ${shortCommit(skill.commit)}`
          : `「${skill.name}」已经是最新的`,
        action: skill.commit !== before.commit && (
          <span className="text-[13px]">
            <GithubLink href={compareUrl(skill.repo, before.commit, skill.commit)}>
              查看改动
            </GithubLink>
          </span>
        ),
      }),
    onError: failed,
    onSettled: reload,
  });
  const deleteMut = useMutation({
    mutationFn: (skill: SkillDto) => apiFetch(`/api/skills/${skill.id}`, { method: 'DELETE' }),
    onMutate: () => setNotice(null),
    onSuccess: (_, skill) => setNotice({ tone: 'success', title: `已删除「${skill.name}」` }),
    onError: failed,
    onSettled: () => {
      setDeleting(null);
      return reload();
    },
  });
  const usedBy = personas.filter((p) => deleting?.personaIds.includes(p.id)).map((p) => p.name);

  const addButton = (
    <Button
      variant="primary"
      onClick={() => {
        setNotice(null);
        setSide({ kind: 'add' });
        pane.show();
      }}
    >
      <Plus className="w-3.5 h-3.5" strokeWidth={1.75} />
      添加 Skill
    </Button>
  );

  return (
    <div className="page-stack">
      <PageHeader
        title="Skill"
        description="教角色做某类事的说明。角色平时只看到名称和简介，用得上时再打开正文。"
        actions={personasQ.data && skills.length > 0 && addButton}
      />

      {loadError && (
        <InlineBanner tone="destructive" title="Skill 加载失败" detail={loadError.message} />
      )}
      {notice && <InlineBanner {...notice} />}

      {!skillsQ.data || !personasQ.data ? (
        !loadError && <SkeletonRows rows={3} />
      ) : skills.length === 0 ? (
        <Frame>
          <EmptyState
            title="还没有 Skill"
            description="可以从 GitHub 的公开仓库添加。"
            action={addButton}
          />
        </Frame>
      ) : (
        <Frame body="table">
          <SkillTable
            skills={skills}
            personas={personas}
            switching={switchMut.isPending}
            updatingId={updateMut.isPending ? updateMut.variables.id : null}
            onOpen={openSkill}
            onSwitch={(skill, personaIds) => switchMut.mutate({ skill, personaIds })}
            onUpdate={(skill) => updateMut.mutate(skill)}
            onDelete={setDeleting}
          />
        </Frame>
      )}

      {side?.kind === 'add' && (
        <DetailPane pane={pane}>
          <AddSkillsForm
            personas={personas}
            onClose={pane.close}
            onDone={(done) => {
              setNotice({
                tone: 'success',
                title: `已添加${done.map((s) => `「${s.name}」`).join('')}`,
              });
              void reload();
              pane.close();
            }}
          />
        </DetailPane>
      )}
      {shown && (
        <DetailPane pane={pane} pager={pager}>
          <SkillDetail key={shown.id} skill={shown} />
        </DetailPane>
      )}

      <ConfirmDialog
        open={deleting !== null}
        title={`删除「${deleting?.name ?? ''}」？`}
        description={
          usedBy.length > 0
            ? `${usedBy.join('、')}正在用它，删除后就看不到了。`
            : '没有角色在用它。'
        }
        confirmLabel="删除"
        busy={deleteMut.isPending}
        onConfirm={() => deleting && deleteMut.mutate(deleting)}
        onClose={() => setDeleting(null)}
      />
    </div>
  );
}
