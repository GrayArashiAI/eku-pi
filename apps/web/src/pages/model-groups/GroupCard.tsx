import { Pencil } from 'lucide-react';
import type { ModelGroupRow, ProviderRow } from '../../api/responses.js';
import { RowMenu } from '../../components/RowMenu.js';
import { Button } from '../../components/ui/button.js';
import { Frame } from '../../components/ui/page.js';
import { CodeValue, StatusDot, Tag } from '../../components/ui/status.js';
import { visionLabel } from '../../components/vision-modes.js';
import { mainStandsIn, optionNotes, stepProblem, takesThinkingLevel } from './model-group-view.js';
import { ROLES } from './roles.js';

/** A saved group: the models of every role that has some. */
export function GroupCard({
  group,
  providers,
  onEdit,
  onCopy,
  onDelete,
}: {
  group: ModelGroupRow;
  /** undefined until they are loaded. */
  providers: readonly ProviderRow[] | undefined;
  onEdit: () => void;
  onCopy: () => void;
  onDelete: () => void;
}) {
  const configuredRoles = ROLES.filter((r) => (group.roles[r.key]?.length ?? 0) > 0);
  const inheritedLabels = ROLES.filter(
    (r) => r.inheritsMain && mainStandsIn(r.key, group, providers ?? []),
  ).map((r) => r.label);

  return (
    <Frame
      title={group.name}
      description={group.description || undefined}
      action={
        <>
          <Button size="sm" onClick={onEdit}>
            <Pencil className="w-3.5 h-3.5" strokeWidth={1.75} />
            编辑
          </Button>
          <RowMenu
            label={`「${group.name}」`}
            items={[
              { label: '复制', onSelect: onCopy },
              { label: '删除…', onSelect: onDelete },
            ]}
          />
        </>
      }
      body={configuredRoles.length > 0 ? 'list' : 'card'}
    >
      {configuredRoles.length === 0 ? (
        <p className="text-[13px] text-[var(--color-graphite)]">
          尚未配置模型，点击右上角「编辑」添加
        </p>
      ) : (
        <div className="divide-y divide-[var(--color-divider)]">
          {configuredRoles.map((role) => {
            const steps = group.roles[role.key] ?? [];
            const rotates = steps.length > 1 && group.roleModes[role.key] === 'rotate';
            return (
              <div
                key={role.key}
                className="px-4 py-3 grid grid-cols-1 md:grid-cols-[132px_1fr] gap-2.5 md:gap-5 items-start"
              >
                <div className="pt-0.5">
                  <div className="text-[13px] font-medium text-[var(--color-ink)]">
                    {role.label}
                  </div>
                  {steps.length > 1 && (
                    <div className="text-[12px] text-[var(--color-graphite)] tabular-nums mt-0.5">
                      {rotates ? '轮换' : '依次回退'}
                    </div>
                  )}
                </div>

                <ol className="space-y-1.5 min-w-0">
                  {steps.map((step, sIdx) => {
                    const prov = providers?.find((p) => p.id === step.providerId);
                    const problem = providers ? stepProblem(role.key, step, prov) : null;
                    return (
                      <li
                        key={`${group.id}-${role.key}-${sIdx}`}
                        className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-[13px] min-w-0"
                      >
                        {steps.length > 1 && (
                          <span className="text-[12px] text-[var(--color-graphite)] tabular-nums w-4 shrink-0">
                            {sIdx + 1}.
                          </span>
                        )}
                        <CodeValue className="text-[13px] font-medium break-all">
                          {step.modelId}
                        </CodeValue>
                        <span className="text-[13px] text-[var(--color-graphite)]">
                          · {prov?.name ?? '未知服务'}
                        </span>
                        {role.showThinking &&
                          step.thinkingLevel &&
                          takesThinkingLevel(step, prov) && <Tag>思考 {step.thinkingLevel}</Tag>}
                        {role.showVision && step.visionMode && (
                          <Tag>{visionLabel(step.visionMode)}</Tag>
                        )}
                        {role.showTemperature && step.temperature !== undefined && (
                          <Tag>temperature {step.temperature}</Tag>
                        )}
                        {rotates && !problem && sIdx === group.currentSteps[role.key] && (
                          <StatusDot tone="success" label="正在使用" />
                        )}
                        {problem && <StatusDot tone={problem.tone} label={problem.text} />}
                      </li>
                    );
                  })}
                  {optionNotes(role.key, group).map((note) => (
                    <li key={note} className="text-[12px] text-[var(--color-graphite)]">
                      {note}
                    </li>
                  ))}
                </ol>
              </div>
            );
          })}

          {inheritedLabels.length > 0 && (
            <div className="px-4 py-2.5 text-[12px] text-[var(--color-graphite)]">
              {inheritedLabels.join('、')} 沿用主对话模型
            </div>
          )}
        </div>
      )}
    </Frame>
  );
}
