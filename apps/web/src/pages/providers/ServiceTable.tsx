import { searchServiceOf } from '@eku-pi/shared';
import { ChevronRight, RefreshCw } from 'lucide-react';
import { Fragment, type ReactNode } from 'react';
import type { ProviderRow } from '../../api/responses.js';
import { RowMenu } from '../../components/RowMenu.js';
import { Frame } from '../../components/ui/page.js';
import { StatusDot } from '../../components/ui/status.js';
import { Switch } from '../../components/ui/toggle.js';

/** Where the service answers, as a line below its name. */
export function addressOf(prov: ProviderRow): string {
  if (prov.baseUrl) return prov.baseUrl;
  if (prov.kind === 'google') return 'Google 官方接口';
  if (prov.kind === 'typesafe') return 'TypeSafe 官方接口';
  return searchServiceOf(prov.kind)?.baseUrl ?? '没有填写接口地址';
}

/** Stands for a service, like the avatar of a person. */
export function ServiceTile({ name }: { name: string }) {
  return (
    <span
      aria-hidden="true"
      className="inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--radius-control)] bg-[var(--color-inset)] shadow-[inset_0_0_0_0.5px_var(--color-divider)] text-[13px] font-medium text-[var(--color-graphite)] select-none"
    >
      {Array.from(name.trim())[0]?.toUpperCase()}
    </span>
  );
}

function Credential({ prov }: { prov: ProviderRow }) {
  if (prov.secretSource === 'none') {
    return <span className="text-[var(--color-graphite)]">无需密钥</span>;
  }
  if (prov.secretSource === 'inline') return <>{prov.secretMask}</>;
  return (
    <>
      <span className="block [overflow-wrap:anywhere]">{prov.envVarName}</span>
      {!prov.envConfigured && <StatusDot tone="warning" label="没有找到这个环境变量" />}
    </>
  );
}

// Below `md` these columns move under the name and into the menu. Their cells stay, a pixel wide
// and empty, because an open row spans every column whether or not it is shown.
const WIDE_CELL = 'max-md:w-px max-md:p-0!';

/** One group of services as a table; a row opens in place for its models. */
export function ServiceTable({
  title,
  services,
  openIds,
  syncingId,
  onToggleModels,
  onEdit,
  onSync,
  onToggle,
  onDelete,
  children,
}: {
  title: string;
  services: readonly ProviderRow[];
  /** The services whose models are shown. */
  openIds: ReadonlySet<string>;
  syncingId: string | null;
  onToggleModels: (id: string) => void;
  onEdit: (prov: ProviderRow) => void;
  onSync: (prov: ProviderRow) => void;
  onToggle: (prov: ProviderRow, enabled: boolean) => void;
  onDelete: (prov: ProviderRow) => void;
  /** The models of an open row. */
  children: (prov: ProviderRow) => ReactNode;
}) {
  const listsModels = services.some((p) => searchServiceOf(p.kind) === null);
  return (
    <Frame title={title} count={services.length} body="table">
      <table className="data-table table-fixed">
        <thead>
          <tr>
            <th>名称</th>
            <th className={`md:w-60 ${WIDE_CELL}`}>
              <span className="max-md:hidden">凭证</span>
            </th>
            <th className={`md:w-28 ${WIDE_CELL}`}>
              {listsModels && <span className="max-md:hidden">模型</span>}
            </th>
            <th className="w-16">启用</th>
            <th className="w-[52px] pointer-coarse:w-[60px]">
              <span className="sr-only">操作</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {services.map((prov) => {
            // A search service has the one model that stands for its search, so there is no list
            // to open; without that model it cannot be used, and a sync brings it back.
            const isSearch = searchServiceOf(prov.kind) !== null;
            const usable = prov.models.filter((m) => m.category !== 'other').length;
            const open = openIds.has(prov.id);
            const dim = prov.enabled ? '' : 'opacity-55';
            return (
              <Fragment key={prov.id}>
                <tr className={open ? '[&>td]:border-b-0!' : ''}>
                  <td>
                    <div className={`flex items-center gap-2.5 ${dim}`}>
                      <ServiceTile name={prov.name} />
                      <div className="min-w-0">
                        <span className="block truncate font-medium">{prov.name}</span>
                        <span
                          className="block truncate text-[12px] leading-4 text-[var(--color-graphite)]"
                          title={addressOf(prov)}
                        >
                          {addressOf(prov)}
                        </span>
                        <span className="md:hidden block pt-0.5 text-[12px] leading-4">
                          <Credential prov={prov} />
                        </span>
                      </div>
                    </div>
                  </td>
                  <td className={WIDE_CELL}>
                    <div className={`max-md:hidden ${dim}`}>
                      <Credential prov={prov} />
                    </div>
                  </td>
                  <td className={WIDE_CELL}>
                    {!isSearch && (
                      <button
                        type="button"
                        aria-expanded={open}
                        aria-label={`「${prov.name}」的 ${usable} 个模型`}
                        onClick={() => onToggleModels(prov.id)}
                        className={`max-md:hidden group inline-flex items-center gap-1 py-1 tabular-nums cursor-pointer ${dim}`}
                      >
                        {usable} 个
                        {syncingId === prov.id ? (
                          <RefreshCw
                            className="w-3.5 h-3.5 text-[var(--color-graphite)] animate-spin motion-reduce:animate-none"
                            strokeWidth={1.75}
                            aria-hidden="true"
                          />
                        ) : (
                          <ChevronRight
                            className={`w-3.5 h-3.5 text-[var(--color-graphite)] group-hover:text-[var(--color-ink)] transition-transform duration-150 ${
                              open ? 'rotate-90' : ''
                            }`}
                            strokeWidth={1.75}
                            aria-hidden="true"
                          />
                        )}
                      </button>
                    )}
                  </td>
                  <td>
                    <span className="inline-flex" title={prov.enabled ? '停用' : '启用'}>
                      <Switch
                        checked={prov.enabled}
                        onChange={(enabled) => onToggle(prov, enabled)}
                        ariaLabel={`启用「${prov.name}」`}
                      />
                    </span>
                  </td>
                  <td className="text-right">
                    <RowMenu
                      label={`「${prov.name}」`}
                      items={[
                        !isSearch && {
                          label: open ? '收起模型' : '查看模型',
                          onSelect: () => onToggleModels(prov.id),
                        },
                        (!isSearch || usable === 0) && {
                          label: '同步模型',
                          disabled: syncingId !== null,
                          onSelect: () => onSync(prov),
                        },
                        { label: '编辑', onSelect: () => onEdit(prov) },
                        { label: '删除…', onSelect: () => onDelete(prov) },
                      ]}
                    />
                  </td>
                </tr>
                {open && (
                  <tr>
                    <td colSpan={5} className="pt-1! pb-4!">
                      {children(prov)}
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </Frame>
  );
}
