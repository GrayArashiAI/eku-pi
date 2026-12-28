import { Frame } from '../../components/ui/page.js';
import { StatusDot } from '../../components/ui/status.js';
import type { NavKey } from '../../nav.js';

export interface SetupCounts {
  providers: number;
  modelGroups: number;
  personas: number;
  accounts: number;
}

const STEPS: Array<{
  title: string;
  hint: string;
  page: NavKey;
  /** None for 对话接入: the steps show only until the first chat is connected. */
  count?: keyof SetupCounts;
}> = [
  { title: '服务与密钥', hint: '接入模型与搜索', page: 'providers', count: 'providers' },
  { title: '模型组合', hint: '搭配各用途模型', page: 'model-groups', count: 'modelGroups' },
  { title: '角色设定', hint: '性格、能力和发言判断', page: 'personas', count: 'personas' },
  { title: '机器人账号', hint: '连接 QQ 机器人', page: 'accounts', count: 'accounts' },
  { title: '对话接入', hint: '绑定到群聊或私聊', page: 'entities' },
];

/** Stands in place of the figures until the first chat is connected. */
export function SetupSteps({
  counts,
  onNavigate,
}: {
  counts: SetupCounts;
  onNavigate: (tab: NavKey) => void;
}) {
  return (
    <Frame title="开始使用" description="按顺序完成配置即可开始对话。">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
        {STEPS.map((step, i) => {
          const count = step.count ? counts[step.count] : 0;
          return (
            <button
              key={step.page}
              type="button"
              onClick={() => onNavigate(step.page)}
              className="text-left p-3 rounded-[var(--radius-chip)] bg-[var(--color-paper)] shadow-raised hover:bg-[var(--color-layer)] transition-colors cursor-pointer flex flex-col justify-between gap-2"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12px] text-[var(--color-graphite)] tabular-nums">
                  {String(i + 1).padStart(2, '0')}
                </span>
                <StatusDot
                  tone={count > 0 ? 'success' : 'neutral'}
                  label={count > 0 ? `${count} 项` : '待配置'}
                />
              </div>
              <div>
                <div className="text-[13px] font-medium text-[var(--color-ink)]">{step.title}</div>
                <div className="text-[12px] text-[var(--color-graphite)] mt-0.5">{step.hint}</div>
              </div>
            </button>
          );
        })}
      </div>
    </Frame>
  );
}
