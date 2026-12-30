import type { ModelPricing } from '@eku-pi/shared';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type { ProviderModelRow } from '../../api/responses.js';
import { Button } from '../../components/ui/button.js';
import { Field, Input, NumberStepper } from '../../components/ui/input.js';
import { Select } from '../../components/ui/select.js';
import { CodeValue, InlineBanner } from '../../components/ui/status.js';
import { Switch } from '../../components/ui/toggle.js';
import { VISION_OPTIONS } from '../../components/vision-modes.js';
import { draftOfModel, type ModelEditDraft, modelBody } from './model-draft.js';

export const CLOSURE_HELP = '部分 API 不接受以工具调用结束的请求，这种情况下请开启此选项。';

const PRICE_FIELDS: ReadonlyArray<{ key: keyof ModelPricing; label: string }> = [
  { key: 'inputPerMillionUsd', label: '输入' },
  { key: 'cachedInputPerMillionUsd', label: '缓存命中' },
  { key: 'outputPerMillionUsd', label: '输出' },
];

/** The parameters of one model row. */
export function ModelEditor({
  model,
  onClose,
  onSaved,
}: {
  model: ProviderModelRow;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [draft, setDraft] = useState<ModelEditDraft>(() => draftOfModel(model));
  const [error, setError] = useState<string | null>(null);
  const onChange = (patch: Partial<ModelEditDraft>) => setDraft((prev) => ({ ...prev, ...patch }));
  const saveMut = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      apiFetch(`/api/models/${model.id}`, { method: 'PATCH', body: JSON.stringify(body) }),
    onSuccess: onSaved,
    onError: (e) => setError(e.message),
  });
  const hasListedPrice = Object.keys(model.listedPricing).length > 0;

  const isLlm = model.category === 'llm';
  // Only valid while nothing custom is stored; otherwise the server reports the custom values.
  const derived = model.effectiveCompactionPolicy;
  const windowChanged = draft.contextWindow !== model.contextWindow;

  return (
    <form
      className="space-y-4 p-4 rounded-[var(--radius-panel)] border border-[var(--color-hairline)] bg-[var(--color-layer)]"
      onSubmit={(e) => {
        e.preventDefault();
        const body = modelBody(model, draft);
        if (body) saveMut.mutate(body, { onSuccess: onClose });
        else setError('价格只能填写数字，留空则使用自动获取的价格');
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <CodeValue className="text-[13px] font-medium text-[var(--color-ink)]">
          {model.modelId}
        </CodeValue>
      </div>

      {isLlm ? (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <Field label="上下文窗口" help="模型一次能处理的 Token 总数。">
              <NumberStepper
                ariaLabel="上下文窗口"
                value={draft.contextWindow}
                min={1024}
                max={10_000_000}
                step={1000}
                precision={0}
                onChange={(v) => onChange({ contextWindow: v })}
              />
            </Field>
            <Field label="最大输出" help="单次回复最多生成的 Token 数，要小于上下文窗口。">
              <NumberStepper
                ariaLabel="最大输出"
                value={draft.maxOutputTokens}
                min={1}
                max={1_000_000}
                step={1000}
                precision={0}
                onChange={(v) => onChange({ maxOutputTokens: v })}
              />
            </Field>
            <Field label="缓存时长（秒）" help="服务商保留提示缓存的时长。">
              <NumberStepper
                ariaLabel="缓存时长（秒）"
                value={draft.cacheTtlSec}
                min={0}
                max={86_400}
                step={60}
                precision={0}
                onChange={(v) => onChange({ cacheTtlSec: v })}
              />
            </Field>
            <Field
              label="空闲压缩比例"
              help="上下文超过自动压缩阈值的这个比例、缓存过期时还没有新的一轮，就提前压缩。0 表示不提前压缩。"
            >
              <NumberStepper
                ariaLabel="空闲压缩比例"
                value={draft.idleCompactRatio}
                min={0}
                max={1}
                step={0.05}
                precision={2}
                onChange={(v) => onChange({ idleCompactRatio: v })}
              />
            </Field>
          </div>

          <div className="space-y-3 pt-3 border-t border-[var(--color-hairline)]">
            <Switch
              checked={draft.customCompaction}
              onChange={(checked) => onChange({ customCompaction: checked })}
              label="自定义压缩阈值"
              help="关闭时按上下文窗口自动推算，最晚到 200,000 Token 时压缩。"
            />
            {draft.customCompaction ? (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <Field label="压缩预留" help="上下文剩余不足这么多 Token 时开始压缩。">
                  <NumberStepper
                    ariaLabel="压缩预留"
                    value={draft.reserveTokens}
                    min={1024}
                    max={10_000_000}
                    step={1024}
                    precision={0}
                    onChange={(v) => onChange({ reserveTokens: v })}
                  />
                </Field>
                <Field label="保留近期内容" help="压缩时原样保留的最近 Token 数。">
                  <NumberStepper
                    ariaLabel="保留近期内容"
                    value={draft.keepRecentTokens}
                    min={1024}
                    max={1_000_000}
                    step={1024}
                    precision={0}
                    onChange={(v) => onChange({ keepRecentTokens: v })}
                  />
                </Field>
              </div>
            ) : (
              <p className="text-[13px] text-[var(--color-graphite)] tabular-nums">
                {model.compactionPolicy === null && !windowChanged
                  ? `自动：达到 ${(model.contextWindow - derived.reserveTokens).toLocaleString()} Token 时压缩 · 保留近期内容 ${derived.keepRecentTokens.toLocaleString()}`
                  : '保存后按上下文窗口自动推算。'}
              </p>
            )}
          </div>

          <div className="pt-3 border-t border-[var(--color-hairline)]">
            <Switch
              checked={draft.toolTerminationClosure}
              onChange={(checked) => onChange({ toolTerminationClosure: checked })}
              label="会话闭合"
              help={CLOSURE_HELP}
            />
          </div>
        </>
      ) : (
        <p className="text-[13px] text-[var(--color-graphite)]">
          上下文、输出和压缩只对语言模型生效。
        </p>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-3 border-t border-[var(--color-hairline)]">
        <Field
          label="默认看图方式"
          help="模型组合里没有单独设置时使用。选「仅文字描述」表示模型不能看图：模型组合里的看图方式不再起作用，「看图理解」留空时也不会用它描述图片。"
        >
          <Select
            value={draft.visionMode}
            options={VISION_OPTIONS}
            onChange={(v) => onChange({ visionMode: v as ProviderModelRow['visionMode'] })}
          />
        </Field>
        <div className="sm:col-span-2 flex items-center sm:pt-6">
          <Switch
            checked={draft.supportsThinking}
            onChange={(checked) => onChange({ supportsThinking: checked })}
            label="可调思考深度"
            help="关闭后，请求里不说明思考深度，使用模型的默认设置。"
          />
        </div>
      </div>

      <div className="space-y-2 pt-3 border-t border-[var(--color-hairline)]">
        <div>
          <div className="text-[13px] font-medium text-[var(--color-ink)]">
            价格（美元 / 百万 Token）
          </div>
          <p className="text-[12px] text-[var(--color-graphite)]">
            {hasListedPrice
              ? '留空时使用自动获取的公开价格，不收费的填 0。只用来估算费用。'
              : '没有查到公开价格，需要估算费用时请填写。'}
          </p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          {PRICE_FIELDS.map(({ key, label }) => (
            <Field key={key} label={label}>
              <Input
                aria-label={`${label}价格`}
                inputMode="decimal"
                value={draft.prices[key]}
                onChange={(e) => onChange({ prices: { ...draft.prices, [key]: e.target.value } })}
                placeholder={model.listedPricing[key]?.toString() ?? '未知'}
              />
            </Field>
          ))}
        </div>
      </div>

      {error && <InlineBanner tone="destructive" title={error} />}

      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onClose}>
          取消
        </Button>
        <Button size="sm" type="submit" variant="primary" disabled={saveMut.isPending}>
          {saveMut.isPending ? '保存中…' : '保存'}
        </Button>
      </div>
    </form>
  );
}
