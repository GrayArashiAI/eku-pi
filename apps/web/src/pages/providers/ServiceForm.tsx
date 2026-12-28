import { ChevronRight } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import type { ProviderRow } from '../../api/responses.js';
import { Button } from '../../components/ui/button.js';
import { Field, Input } from '../../components/ui/input.js';
import { Select, type SelectOption } from '../../components/ui/select.js';
import { InlineBanner } from '../../components/ui/status.js';
import { entersAddress, type ServiceDraft } from './service-draft.js';

const SECRET_SOURCE_OPTIONS: SelectOption[] = [
  { value: 'env', label: '环境变量', hint: '只填变量名，密钥不入库' },
  { value: 'inline', label: '密钥', hint: '加密后存入数据库' },
  { value: 'none', label: '无需密钥', hint: '本地或免鉴权接口' },
];

const SECRET_SOURCE_HELP =
  '推荐把密钥放在服务器的环境变量里，在这里只填变量名，密钥不会存入数据库。';

const SEARXNG_ADDRESS_HELP =
  'SearXNG 要在 settings.yml 的 search.formats 里加上 json，否则会拒绝搜索请求（403）。';

const SESSION_HEADER_HELP = '服务要求按会话路由和缓存时填写，每个对话发同一个会话 ID。留空则不发。';

/** The fields of one service, for adding and for editing. */
export function ServiceForm({
  draft,
  onChange,
  onRename,
  choice,
  keepsKey = false,
  submitLabel,
  busy,
  onSubmit,
  onCancel,
  error,
}: {
  draft: ServiceDraft;
  onChange: (draft: ServiceDraft) => void;
  onRename?: (name: string) => void;
  /** Which service is added, in front of the other fields. */
  choice?: ReactNode;
  /** A key is stored, so its field may stay empty. */
  keepsKey?: boolean;
  submitLabel: string;
  busy: boolean;
  onSubmit: () => void;
  onCancel: () => void;
  error: string | null;
}) {
  const [moreOpen, setMoreOpen] = useState(false);
  const patch = (change: Partial<ServiceDraft>) => onChange({ ...draft, ...change });
  const hasMore = draft.kind === 'openai_compat';

  return (
    <form
      className="grid grid-cols-1 md:grid-cols-2 gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      {choice}
      <Field label="名称">
        <Input
          aria-label="名称"
          value={draft.name}
          onChange={(e) => (onRename ? onRename(e.target.value) : patch({ name: e.target.value }))}
          required
        />
      </Field>
      {entersAddress(draft.kind) && (
        <div className={choice ? 'md:col-span-2' : ''}>
          <Field
            label="接口地址"
            {...(draft.kind === 'searxng' ? { help: SEARXNG_ADDRESS_HELP } : {})}
          >
            <Input
              aria-label="接口地址"
              type="url"
              value={draft.baseUrl}
              onChange={(e) => patch({ baseUrl: e.target.value })}
              placeholder="https://"
              required
            />
          </Field>
        </div>
      )}
      <div className="md:col-start-1">
        <Field label="凭证来源" help={SECRET_SOURCE_HELP}>
          <Select
            ariaLabel="凭证来源"
            value={draft.secretSource}
            onChange={(v) => patch({ secretSource: v as ProviderRow['secretSource'] })}
            options={SECRET_SOURCE_OPTIONS}
          />
        </Field>
      </div>
      {draft.secretSource === 'env' && (
        <Field label="环境变量名">
          <Input
            aria-label="环境变量名"
            value={draft.envVarName}
            onChange={(e) =>
              patch({ envVarName: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '') })
            }
            placeholder="XXX_API_KEY"
            required
          />
        </Field>
      )}
      {draft.secretSource === 'inline' && (
        <Field label="密钥">
          <Input
            aria-label="密钥"
            type="password"
            autoComplete="off"
            value={draft.secret}
            onChange={(e) => patch({ secret: e.target.value })}
            placeholder={keepsKey ? '留空则保持原来的密钥' : ''}
            required={!keepsKey}
          />
        </Field>
      )}
      {hasMore && (
        <div className="md:col-span-2 space-y-4">
          <button
            type="button"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen((v) => !v)}
            className="inline-flex items-center gap-1 text-[13px] text-[var(--color-graphite)] hover:text-[var(--color-ink)] transition-colors cursor-pointer"
          >
            <ChevronRight
              className={`w-3.5 h-3.5 transition-transform duration-150 ${moreOpen ? 'rotate-90' : ''}`}
              strokeWidth={1.75}
              aria-hidden="true"
            />
            更多设置
          </button>
          {moreOpen && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <Field label="模型列表地址" help="留空则请求「接口地址/models」。">
                <Input
                  aria-label="模型列表地址"
                  type="url"
                  value={draft.modelsUrl}
                  onChange={(e) => patch({ modelsUrl: e.target.value })}
                  placeholder="选填"
                />
              </Field>
              <Field label="会话 ID 请求头" help={SESSION_HEADER_HELP}>
                <Input
                  aria-label="会话 ID 请求头"
                  value={draft.sessionHeader}
                  onChange={(e) => patch({ sessionHeader: e.target.value })}
                  placeholder="选填"
                />
              </Field>
            </div>
          )}
        </div>
      )}
      {error !== null && (
        <div className="md:col-span-2">
          <InlineBanner tone="destructive" title={error} />
        </div>
      )}
      <div className="md:col-span-2 flex justify-end gap-2">
        <Button variant="ghost" onClick={onCancel}>
          取消
        </Button>
        <Button type="submit" variant="primary" disabled={busy}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
