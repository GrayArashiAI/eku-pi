import type { FoundSkillDto, SkillDto, SkillPreviewDto } from '@eku-pi/shared';
import { useMutation } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type { PersonaRow } from '../../api/responses.js';
import { DetailFrame } from '../../components/DetailPane.js';
import { useUnsavedChanges } from '../../components/detail-sheet.js';
import { Button } from '../../components/ui/button.js';
import { Field, Input } from '../../components/ui/input.js';
import { Frame } from '../../components/ui/page.js';
import { InlineBanner, StatusDot } from '../../components/ui/status.js';
import { Checkbox } from '../../components/ui/toggle.js';
import { switched } from '../switched.js';
import { SCRIPTS_HINT, SkillText } from './SkillDetail.js';
import { hasScripts, initialChoice, shortCommit } from './skill-view.js';

/** One skill of the link: whether to add it, and its text to read first. */
function FoundSkill({
  skill,
  chosen,
  startsOpen,
  onChoose,
}: {
  skill: FoundSkillDto;
  chosen: boolean;
  startsOpen: boolean;
  onChoose: (on: boolean) => void;
}) {
  const [open, setOpen] = useState(startsOpen);
  return (
    <li className="px-3 py-2.5 space-y-1.5">
      <div className="flex items-start justify-between gap-3">
        <Checkbox
          label={skill.name}
          checked={chosen}
          disabled={skill.problem !== null}
          onChange={onChoose}
        />
        {skill.body !== '' && (
          <button
            type="button"
            aria-expanded={open}
            aria-label={`「${skill.name}」的正文`}
            onClick={() => setOpen(!open)}
            className="shrink-0 inline-flex items-center gap-1 text-[13px] leading-5 text-[var(--color-graphite)] hover:text-[var(--color-ink)] cursor-pointer"
          >
            正文
            <ChevronRight
              className={`w-3.5 h-3.5 transition-transform duration-150 ${open ? 'rotate-90' : ''}`}
              strokeWidth={1.75}
              aria-hidden="true"
            />
          </button>
        )}
      </div>
      {skill.description !== '' && (
        <p
          className={`text-[12px] leading-[18px] text-[var(--color-graphite)] [overflow-wrap:anywhere] ${open ? '' : 'line-clamp-3'}`}
        >
          {skill.description}
        </p>
      )}
      {skill.problem !== null ? (
        <div className="text-[12px]">
          <StatusDot tone="warning" label={`不能添加：${skill.problem}`} />
        </div>
      ) : (
        hasScripts(skill.files) && (
          <p className="text-[12px] leading-[18px] text-[var(--color-graphite)]">{SCRIPTS_HINT}</p>
        )
      )}
      {open && <SkillText text={skill.body} />}
    </li>
  );
}

/** Looks up a GitHub link and adds the chosen ones of its skills. */
export function AddSkillsForm({
  personas,
  onClose,
  onDone,
}: {
  personas: readonly PersonaRow[];
  onClose: () => void;
  onDone: (added: SkillDto[]) => void;
}) {
  const [url, setUrl] = useState('');
  const [paths, setPaths] = useState<string[]>([]);
  const [personaIds, setPersonaIds] = useState(
    personas.length === 1 ? personas.map((p) => p.id) : [],
  );
  const previewMut = useMutation({
    mutationFn: () =>
      apiFetch<SkillPreviewDto>('/api/skills/preview', {
        method: 'POST',
        body: JSON.stringify({ url }),
      }),
    onMutate: () => addMut.reset(),
    onSuccess: (preview) => setPaths(initialChoice(preview.skills)),
  });
  const preview = previewMut.data;
  const addMut = useMutation({
    mutationFn: ({ repo, ref, commit }: SkillPreviewDto) =>
      apiFetch<{ added: SkillDto[] }>('/api/skills', {
        method: 'POST',
        body: JSON.stringify({ repo, ref, commit, paths, personaIds }),
      }),
    onSuccess: ({ added }) => onDone(added),
  });
  useUnsavedChanges(url !== '');

  const usable = preview?.skills.filter((s) => s.problem === null) ?? [];
  const allChosen = paths.length === usable.length;
  const busy = previewMut.isPending || addMut.isPending;

  return (
    <>
      <DetailFrame title="添加 Skill">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            previewMut.mutate();
          }}
        >
          <Field label="GitHub 链接" hint="公开仓库、其中的文件夹或 SKILL.md 的链接">
            <div className="flex gap-2">
              <Input
                aria-label="GitHub 链接"
                value={url}
                placeholder="https://github.com/…"
                spellCheck={false}
                autoComplete="off"
                required
                disabled={busy}
                onChange={(e) => {
                  setUrl(e.target.value);
                  previewMut.reset();
                }}
              />
              <Button type="submit" disabled={busy || url.trim() === ''}>
                {previewMut.isPending ? '查找中…' : '查找'}
              </Button>
            </div>
          </Field>
          {previewMut.isError && (
            <InlineBanner tone="destructive" title={previewMut.error.message} />
          )}
        </form>
      </DetailFrame>
      {preview && (
        <>
          <Frame
            title="找到的 Skill"
            count={preview.skills.length}
            description={`${preview.repo} · ${shortCommit(preview.commit)}。角色会把正文当作指令照做，添加前请先看一遍。`}
            action={
              usable.length > 1 && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setPaths(allChosen ? [] : usable.map((s) => s.path))}
                >
                  {allChosen ? '全不选' : '全选'}
                </Button>
              )
            }
            body="list"
          >
            <ul className="divide-y divide-[var(--color-divider)]">
              {preview.skills.map((skill) => (
                <FoundSkill
                  key={`${preview.commit}/${skill.path}`}
                  skill={skill}
                  chosen={paths.includes(skill.path)}
                  startsOpen={preview.skills.length === 1}
                  onChoose={(on) => setPaths(switched(paths, skill.path, on))}
                />
              ))}
            </ul>
          </Frame>
          <Frame title="给哪些角色用" body="plain">
            {personas.length === 0 ? (
              <p className="text-[13px] text-[var(--color-graphite)]">
                还没有角色，添加后可以再启用
              </p>
            ) : (
              <div className="flex flex-wrap gap-x-5 gap-y-2.5">
                {personas.map((p) => (
                  <Checkbox
                    key={p.id}
                    label={p.name}
                    checked={personaIds.includes(p.id)}
                    onChange={(on) => setPersonaIds(switched(personaIds, p.id, on))}
                  />
                ))}
              </div>
            )}
          </Frame>
          {/* A link can have many skills, so the buttons stay in view while the list scrolls. */}
          <div className="sticky -bottom-8 -mx-4 sm:-mx-5 -mb-8 px-4 sm:px-5 py-3 space-y-3 border-t border-[var(--color-hairline)] bg-[var(--color-layer)]">
            {addMut.isError && <InlineBanner tone="destructive" title={addMut.error.message} />}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={onClose}>
                取消
              </Button>
              <Button
                variant="primary"
                disabled={paths.length === 0 || busy}
                onClick={() => addMut.mutate(preview, { onSuccess: onClose })}
              >
                {addMut.isPending
                  ? '添加中…'
                  : paths.length > 1
                    ? `添加 ${paths.length} 个`
                    : '添加'}
              </Button>
            </div>
          </div>
        </>
      )}
    </>
  );
}
