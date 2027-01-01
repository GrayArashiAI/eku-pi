import type { ModelFallbackMode, ModelFallbackStep } from '@eku-pi/shared';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import type { ProviderRow } from '../../api/responses.js';
import { Button } from '../../components/ui/button.js';
import { Combobox } from '../../components/ui/combobox.js';
import { Input } from '../../components/ui/input.js';
import { Select, type SelectOption } from '../../components/ui/select.js';
import { HelpTip } from '../../components/ui/tip.js';
import { SegmentedToggle } from '../../components/ui/toggle.js';
import { VISION_OPTIONS } from '../../components/vision-modes.js';
import {
  modelAfterProviderChange,
  nextRoleStep,
  parseTemperature,
  roleModels,
  roleProviders,
  stepProblem,
  takesThinkingLevel,
  withModel,
} from './model-group-view.js';
import { type RoleMeta, THINKING_LEVELS } from './roles.js';

// '' leaves the step without a level, so the model runs at the default depth.
const THINKING_OPTIONS: SelectOption[] = [
  { value: '', label: '默认', hint: '不单独指定' },
  ...THINKING_LEVELS.map((level) => ({ value: level, label: level })),
];

const MODE_OPTIONS: ReadonlyArray<{ value: ModelFallbackMode; label: string }> = [
  { value: 'fallback', label: '回退' },
  { value: 'rotate', label: '轮换' },
];

type Steps = readonly ModelFallbackStep[];

/** Takes what is typed as far as it is a temperature; anything else keeps the form from saving. */
function TemperatureInput({
  value,
  onChange,
}: {
  value: number | undefined;
  onChange: (value: number | undefined) => void;
}) {
  const [draft, setDraft] = useState(value?.toString() ?? '');
  const [shown, setShown] = useState(value);
  if (shown !== value) {
    setShown(value);
    // The text on the way to a number, such as `1.`, stays as it was typed.
    if (parseTemperature(draft) !== value) setDraft(value?.toString() ?? '');
  }
  return (
    <Input
      ref={(el) => {
        el?.setCustomValidity(parseTemperature(draft) === null ? '请填 0 到 2 之间的数字' : '');
      }}
      aria-label="temperature"
      inputMode="decimal"
      placeholder="默认"
      value={draft}
      onChange={(e) => {
        setDraft(e.target.value);
        const next = parseTemperature(e.target.value);
        if (next !== null) onChange(next);
      }}
    />
  );
}

/** The models of one role, in the order they are tried. */
export function RoleEditor({
  role,
  steps,
  mode,
  providers,
  providersLoading,
  onSteps,
  onMode,
  children,
}: {
  role: RoleMeta;
  steps: Steps;
  mode: ModelFallbackMode;
  /** undefined until they are loaded. */
  providers: readonly ProviderRow[] | undefined;
  providersLoading: boolean;
  onSteps: (change: (steps: Steps) => ModelFallbackStep[]) => void;
  onMode: (mode: ModelFallbackMode) => void;
  /** The settings that hold for the role whichever of its models answers. */
  children?: ReactNode;
}) {
  const services = providers ?? [];
  const provById = new Map(services.map((p) => [p.id, p]));

  /** The services with a model for the role, and the step's own one whatever its state. */
  const providerOptions = (currentId: string): SelectOption[] => {
    const usable = roleProviders(role.key, services);
    const current = provById.get(currentId);
    const listed = !current || usable.includes(current) ? usable : [current, ...usable];
    return listed.map((p) => ({
      value: p.id,
      label: p.enabled ? p.name : `${p.name}（已停用）`,
    }));
  };

  const addStep = () => {
    const next = nextRoleStep(role.key, services, steps);
    if (!next) return;
    onSteps((prev) => [
      ...prev,
      { ...next, ...(role.showVision ? { visionMode: 'disabled' } : {}) },
    ]);
  };

  const updateStep = (idx: number, patch: Partial<ModelFallbackStep>) =>
    onSteps((prev) => prev.map((step, i) => (i === idx ? { ...step, ...patch } : step)));

  const setThinking = (idx: number, value: string) =>
    onSteps((prev) =>
      prev.map((step, i) => {
        if (i !== idx) return step;
        const { thinkingLevel: _previous, ...rest } = step;
        return value === ''
          ? rest
          : { ...rest, thinkingLevel: value as NonNullable<ModelFallbackStep['thinkingLevel']> };
      }),
    );

  const setTemperature = (idx: number, value: number | undefined) =>
    onSteps((prev) =>
      prev.map((step, i) => {
        if (i !== idx) return step;
        const { temperature: _previous, ...rest } = step;
        return value === undefined ? rest : { ...rest, temperature: value };
      }),
    );

  const changeModel = (
    idx: number,
    to: Pick<ModelFallbackStep, 'providerId' | 'modelId'>,
    patch: Partial<ModelFallbackStep> = {},
  ) =>
    onSteps((prev) =>
      prev.map((step, i) => (i === idx ? { ...withModel(step, to), ...patch } : step)),
    );

  const removeStep = (idx: number) => onSteps((prev) => prev.filter((_, i) => i !== idx));

  const moveStep = (idx: number, dir: -1 | 1) =>
    onSteps((prev) => {
      const list = [...prev];
      const item = list[idx];
      const swap = list[idx + dir];
      if (!item || !swap) return list;
      list[idx] = swap;
      list[idx + dir] = item;
      return list;
    });

  const available = roleProviders(role.key, services).length > 0;
  return (
    <div className="p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <span className="font-medium text-[13px]">{role.label}</span>
          <HelpTip content={role.help} />
        </div>
        <div className="flex items-center gap-3">
          {steps.length > 1 && (
            <div className="flex items-center gap-1.5">
              <SegmentedToggle
                value={mode}
                options={MODE_OPTIONS}
                ariaLabel={`${role.label}失败时怎么换`}
                onChange={onMode}
              />
              <HelpTip content="回退：失败时临时用下一个，之后仍从第一个开始。轮换：失败时换到下一个，之后一直用它，直到它也失败；保存组合后从第一个重新开始。" />
            </div>
          )}
          <Button size="sm" variant="outline" disabled={!available} onClick={addStep}>
            <Plus className="w-3.5 h-3.5" strokeWidth={1.75} />
            添加
          </Button>
        </div>
      </div>

      {!available && !providersLoading && (
        <p className="text-[13px] text-[var(--color-graphite)]">
          现有服务里没有能用于{role.label}的模型。可以先同步模型，或到「服务与密钥」添加服务。
        </p>
      )}

      {steps.length > 0 && (
        <div className="space-y-2">
          {steps.map((step, idx) => {
            const prov = provById.get(step.providerId);
            const modelOptions = (prov ? roleModels(role.key, prov) : []).map((m) => m.modelId);
            const problem =
              providers && step.modelId !== '' ? stepProblem(role.key, step, prov) : null;

            return (
              <div
                key={`step-${idx}`}
                className="space-y-2 bg-[var(--color-layer)] border border-[var(--color-hairline)] p-2.5 rounded-[var(--radius-control)]"
              >
                <div
                  className={`grid grid-cols-1 gap-2 items-center ${
                    role.showThinking
                      ? 'sm:grid-cols-[minmax(0,4fr)_minmax(0,5fr)_minmax(0,2fr)_auto]'
                      : 'sm:grid-cols-[minmax(0,5fr)_minmax(0,6fr)_auto]'
                  }`}
                >
                  <div>
                    <Select
                      value={step.providerId}
                      options={providerOptions(step.providerId)}
                      placeholder="选择服务"
                      ariaLabel="服务"
                      onChange={(nextId) => {
                        const nextProv = provById.get(nextId);
                        if (!nextProv) return;
                        changeModel(idx, {
                          providerId: nextId,
                          modelId: modelAfterProviderChange(role.key, nextProv, step.modelId),
                        });
                      }}
                    />
                  </div>
                  <div>
                    <Combobox
                      value={step.modelId}
                      options={modelOptions}
                      placeholder="选择模型，可输入筛选"
                      pickOnly
                      emptyText="没有匹配的模型"
                      toggleLabel="展开模型列表"
                      ariaLabel="模型"
                      required
                      onChange={(nextModelId) => {
                        const picked = prov?.models.find((m) => m.modelId === nextModelId);
                        changeModel(
                          idx,
                          { providerId: step.providerId, modelId: nextModelId },
                          role.showVision && picked && nextModelId !== step.modelId
                            ? { visionMode: picked.visionMode }
                            : {},
                        );
                      }}
                    />
                  </div>
                  {role.showThinking && (
                    <div>
                      {takesThinkingLevel(step, prov) ? (
                        <Select
                          value={step.thinkingLevel ?? ''}
                          options={THINKING_OPTIONS}
                          ariaLabel="思考深度"
                          onChange={(v) => setThinking(idx, v)}
                        />
                      ) : (
                        <p className="px-2 text-[13px] text-[var(--color-graphite)]">
                          使用模型默认设置
                        </p>
                      )}
                    </div>
                  )}
                  <div className="flex justify-end gap-0.5">
                    {steps.length > 1 && (
                      <>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={idx === 0}
                          onClick={() => moveStep(idx, -1)}
                          aria-label="上移"
                          className="px-1.5"
                        >
                          <ArrowUp className="w-3 h-3" strokeWidth={1.75} />
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={idx === steps.length - 1}
                          onClick={() => moveStep(idx, 1)}
                          aria-label="下移"
                          className="px-1.5"
                        >
                          <ArrowDown className="w-3 h-3" strokeWidth={1.75} />
                        </Button>
                      </>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => removeStep(idx)}
                      aria-label="移除"
                      className="px-1.5"
                    >
                      <Trash2 className="w-3.5 h-3.5" strokeWidth={1.75} />
                    </Button>
                  </div>
                </div>
                {problem && (
                  <p
                    className={`text-[12px] ${
                      problem.tone === 'destructive'
                        ? 'text-[var(--color-destructive-fg)]'
                        : 'text-[var(--color-warning-fg)]'
                    }`}
                  >
                    {problem.text}，运行时会跳过这一项。
                  </p>
                )}
                {role.showVision && (
                  <div className="flex flex-wrap items-center gap-2 pt-1.5 border-t border-[var(--color-hairline)]">
                    <span className="inline-flex items-center gap-1 text-[12px] text-[var(--color-graphite)]">
                      看图方式
                      <HelpTip content="仅文字描述：只传入图片描述；按需看原图：需要细节时再传原图；本轮附原图：本轮附带原图，下轮自动清除。" />
                    </span>
                    <div className="w-40">
                      <Select
                        size="sm"
                        value={step.visionMode ?? 'disabled'}
                        options={VISION_OPTIONS}
                        ariaLabel="看图方式"
                        onChange={(v) =>
                          updateStep(idx, {
                            visionMode: v as ModelFallbackStep['visionMode'],
                          })
                        }
                      />
                    </div>
                    {role.showTemperature && (
                      <>
                        <span className="inline-flex items-center gap-1 sm:ml-3 text-[12px] text-[var(--color-graphite)]">
                          temperature
                          <HelpTip content="0 到 2。调高后说法更多样，也更容易跑偏，建议每次只调 0.1 左右。留空用服务的默认值。有的模型会忽略它，有的只接受固定值，填了会请求失败。" />
                        </span>
                        <div className="w-20">
                          {/* Text that is no temperature goes with its model when the list changes. */}
                          <TemperatureInput
                            key={`${step.providerId}/${step.modelId}`}
                            value={step.temperature}
                            onChange={(v) => setTemperature(idx, v)}
                          />
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {children}
    </div>
  );
}
