import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import type { ProviderModelRow, ProviderRow } from '../../api/responses.js';
import { RowMenu } from '../../components/RowMenu.js';
import { Button } from '../../components/ui/button.js';
import { ConfirmDialog } from '../../components/ui/dialog.js';
import { Input, SearchInput } from '../../components/ui/input.js';
import { Count, TableBox } from '../../components/ui/page.js';
import { Select } from '../../components/ui/select.js';
import { CodeValue, StatusDot, Tag } from '../../components/ui/status.js';
import { HelpTip } from '../../components/ui/tip.js';
import { CLOSURE_HELP, ModelEditor } from './ModelEditor.js';
import { formatPrices } from './model-draft.js';

type UsableCategory = Exclude<ProviderModelRow['category'], 'other'>;

export const CATEGORY_LABELS: Record<UsableCategory, string> = {
  llm: '语言模型',
  decision: '判断模型',
  search: '联网搜索',
  transcribe: '语音转文字',
};

const CATEGORY_ORDER: Record<ProviderModelRow['category'], number> = {
  decision: 0,
  search: 1,
  llm: 2,
  transcribe: 3,
  other: 4,
};

export interface NewModel {
  modelId: string;
  displayName: string;
  category: UsableCategory;
}

const BLANK_MODEL: NewModel = { modelId: '', displayName: '', category: 'llm' };

function formatK(n: number): string {
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(2))}M`;
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

function compareModels(a: ProviderModelRow, b: ProviderModelRow): number {
  return (
    CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category] || a.modelId.localeCompare(b.modelId)
  );
}

/** The models of one service: a table to look through and edit, and a form for adding one by hand. */
export function ModelList({
  prov,
  addBusy,
  onAdd,
  onRemove,
  onSaved,
}: {
  prov: ProviderRow;
  addBusy: boolean;
  onAdd: (model: NewModel) => Promise<unknown>;
  onRemove: (id: string) => void;
  onSaved: () => void;
}) {
  const [search, setSearch] = useState('');
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState(BLANK_MODEL);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showUnsupported, setShowUnsupported] = useState(false);
  const [removing, setRemoving] = useState<ProviderModelRow | null>(null);

  const models = [...prov.models].sort(compareModels);
  const usable = models.filter((m) => m.category !== 'other');
  const unsupported = models.filter((m) => m.category === 'other');
  const term = search.trim().toLowerCase();
  const shown = usable.filter(
    (m) => m.modelId.toLowerCase().includes(term) || m.displayName.toLowerCase().includes(term),
  );
  const editing = usable.find((m) => m.id === editingId);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {usable.length > 10 ? (
          <SearchInput
            className="w-56"
            aria-label="搜索模型"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索模型"
          />
        ) : (
          <span />
        )}
        <Button size="sm" variant="ghost" aria-expanded={adding} onClick={() => setAdding(!adding)}>
          {adding ? '收起手动添加' : '手动添加'}
        </Button>
      </div>

      {adding && (
        <form
          className="grid grid-cols-1 sm:grid-cols-[5fr_4fr_3fr_auto] gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void onAdd(draft).then(
              () => setDraft(BLANK_MODEL),
              () => undefined,
            );
          }}
        >
          <Input
            aria-label="模型 ID"
            placeholder="模型 ID"
            value={draft.modelId}
            onChange={(e) => setDraft({ ...draft, modelId: e.target.value })}
            required
          />
          <Input
            aria-label="备注名"
            placeholder="备注名（选填）"
            value={draft.displayName}
            onChange={(e) => setDraft({ ...draft, displayName: e.target.value })}
          />
          <Select
            ariaLabel="模型类型"
            value={draft.category}
            onChange={(v) => setDraft({ ...draft, category: v as UsableCategory })}
            options={Object.entries(CATEGORY_LABELS).map(([value, label]) => ({ value, label }))}
          />
          <Button type="submit" disabled={addBusy}>
            添加
          </Button>
        </form>
      )}

      {usable.length === 0 ? (
        <p className="text-[13px] text-[var(--color-graphite)]">
          还没有模型，点击「同步模型」获取。
        </p>
      ) : shown.length === 0 ? (
        <p className="py-4 text-center text-[13px] text-[var(--color-graphite)]">
          没有匹配「{search}」的模型
        </p>
      ) : (
        <TableBox className="overflow-auto max-h-96">
          <table className="data-table min-w-[620px]">
            <thead className="sticky -top-0.5 z-10 bg-[var(--color-layer)]">
              <tr>
                <th>模型 ID</th>
                <th>类型</th>
                <th className="text-right">上下文</th>
                <th className="text-right">输出</th>
                <th className="text-right" title="输入 / 输出，美元每百万 Token">
                  价格
                </th>
                <th>
                  <span className="sr-only">操作</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((m) => (
                <tr
                  key={m.id}
                  className={editingId === m.id ? '[&>td]:bg-[var(--color-inset)]!' : ''}
                >
                  <td>
                    <span className="inline-flex flex-wrap items-center gap-x-2">
                      <CodeValue>{m.modelId}</CodeValue>
                      {m.deprecatedAt && <StatusDot tone="destructive" label="不可用" />}
                      {m.toolTerminationClosure && (
                        <span className="inline-flex items-center gap-1">
                          <Tag>会话闭合</Tag>
                          <HelpTip content={CLOSURE_HELP} />
                        </span>
                      )}
                    </span>
                  </td>
                  <td className="text-[var(--color-graphite)] whitespace-nowrap">
                    {CATEGORY_LABELS[m.category as UsableCategory]}
                  </td>
                  <td className="text-right tabular-nums text-[var(--color-graphite)]">
                    {m.contextWindow > 0 ? formatK(m.contextWindow) : '—'}
                  </td>
                  <td className="text-right tabular-nums text-[var(--color-graphite)]">
                    {m.category === 'llm' ? formatK(m.maxOutputTokens) : '—'}
                  </td>
                  <td className="text-right tabular-nums whitespace-nowrap text-[var(--color-graphite)]">
                    {formatPrices(m)}
                  </td>
                  <td className="w-0 py-1.5! text-right">
                    <RowMenu
                      label={`「${m.modelId}」`}
                      items={[
                        { label: '编辑参数', onSelect: () => setEditingId(m.id) },
                        { label: '移除…', onSelect: () => setRemoving(m) },
                      ]}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableBox>
      )}

      <ConfirmDialog
        open={removing !== null}
        title={`移除「${removing?.modelId ?? ''}」？`}
        description="选了它的模型组合会跳过这一项。同步模型时，服务还提供的会重新出现。"
        confirmLabel="移除"
        onClose={() => setRemoving(null)}
        onConfirm={() => {
          if (removing) onRemove(removing.id);
          setRemoving(null);
        }}
      />

      {editing && (
        <ModelEditor
          key={editing.id}
          model={editing}
          onClose={() => setEditingId(null)}
          onSaved={() => {
            setEditingId(null);
            onSaved();
          }}
        />
      )}

      {unsupported.length > 0 && (
        <div>
          <button
            type="button"
            aria-expanded={showUnsupported}
            onClick={() => setShowUnsupported((v) => !v)}
            className="inline-flex items-center gap-1 text-[13px] text-[var(--color-graphite)] hover:text-[var(--color-ink)] transition-colors cursor-pointer"
          >
            <ChevronRight
              className={`w-3.5 h-3.5 transition-transform duration-150 ${showUnsupported ? 'rotate-90' : ''}`}
              strokeWidth={1.75}
              aria-hidden="true"
            />
            暂不支持的模型
            <Count value={unsupported.length} />
          </button>
          {showUnsupported && (
            <p className="pt-1.5 pl-[18px] text-[12px] leading-5 text-[var(--color-graphite)]">
              {unsupported.map((m) => m.modelId).join('、')}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
