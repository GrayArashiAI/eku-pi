import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { WakeupStatus } from '@eku-pi/shared';
import { Type } from 'typebox';
import type { WakeupRepository, WakeupRow } from '../db/wakeups.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import { formatLocalDateTime } from '../util/zoned-time.js';
import {
  WakeupError,
  type WakeupErrorCode,
  type WakeupService,
  type WakeupTurn,
  type WakeupWhen,
  wakeupErrorText,
  wakeupLabel,
} from '../wakeup/service.js';

export const SCHEDULE_WAKEUP_TOOL = 'schedule_wakeup';

const ACTIONS = ['create', 'list', 'update', 'cancel'] as const;
type WakeupAction = (typeof ACTIONS)[number];
const WAKEUP_ID = /^w[1-9]\d*$/;

// A plain string enum: some providers refuse the anyOf of literals a union would give.
const scheduleWakeupSchema = Type.Object({
  action: Type.Unsafe<WakeupAction>({
    type: 'string',
    enum: [...ACTIONS],
    description: 'create、list、update 或 cancel。',
  }),
  id: Type.Optional(Type.String({ description: 'update 和 cancel 用：唤醒编号，比如 w3。' })),
  at: Type.Optional(
    Type.String({
      description:
        '唤醒时间，格式 YYYY-MM-DD HH:mm，和聊天记录的时间同一个时区。和 after_minutes 二选一。',
    }),
  ),
  after_minutes: Type.Optional(
    Type.Integer({ minimum: 1, description: '过多少分钟唤醒，和 at 二选一。' }),
  ),
  prompt: Type.Optional(
    Type.String({ description: '到时给自己看的提示，一行，写清楚要做什么、为了谁。' }),
  ),
});

export type ScheduleWakeupDetails =
  | { ok: true; action: WakeupAction; id: string | null }
  | { ok: false; action: WakeupAction; reason: 'rule' | 'id' | WakeupErrorCode };

const RULE_TEXT: Record<WakeupAction, string> = {
  create: 'create 要填 prompt，以及 at 或 after_minutes 中的一个。',
  list: 'list 不需要别的参数。',
  update:
    'update 要填 id，以及要改的 at、after_minutes 或 prompt；at 和 after_minutes 只能填一个。',
  cancel: 'cancel 只需要 id。',
};
const ID_TEXT = 'id 的格式是 w 加数字，比如 w3。';

function result(text: string, details: ScheduleWakeupDetails) {
  return {
    content: [{ type: 'text' as const, text }],
    details,
    ...(details.ok ? {} : { isError: true }),
  };
}

function endedWord(status: WakeupStatus): string {
  switch (status) {
    case 'fired':
    case 'delivered':
      return '已唤醒';
    case 'cancelled':
      return '已取消';
    case 'missed':
      return '错过了';
    case 'scheduled':
      throw new Error('A scheduled wakeup has not ended');
  }
}

/** Whether the parameters fit the action; each action allows exactly its own fields. */
function fitsAction(params: {
  action: WakeupAction;
  id?: string;
  at?: string;
  after_minutes?: number;
  prompt?: string;
}): boolean {
  const id = params.id !== undefined;
  const at = params.at !== undefined;
  const after = params.after_minutes !== undefined;
  const prompt = params.prompt !== undefined;
  switch (params.action) {
    case 'create':
      return !id && prompt && at !== after;
    case 'list':
      return !id && !at && !after && !prompt;
    case 'update':
      return id && (at || after || prompt) && !(at && after);
    case 'cancel':
      return id && !at && !after && !prompt;
  }
}

/**
 * schedule_wakeup: her own wakeups in this entity. Firing sends nothing; the gateway gives her a
 * turn with the prompt when the time comes.
 */
export function createScheduleWakeupTool(deps: {
  service: Pick<WakeupService, 'create' | 'update' | 'cancel' | 'list'>;
  repo: Pick<WakeupRepository, 'getByNo'>;
  entityId: string;
  settings: AppSettingsService;
  currentTurn: () => WakeupTurn | null;
}): ToolDefinition<typeof scheduleWakeupSchema, ScheduleWakeupDetails> {
  const time = (at: number) => formatLocalDateTime(at, deps.settings.get().timeZone);
  const turn = (): WakeupTurn => {
    const current = deps.currentTurn();
    if (!current) throw new Error(`${SCHEDULE_WAKEUP_TOOL} called outside a turn`);
    return current;
  };
  const when = (params: { at?: string; after_minutes?: number }): WakeupWhen | undefined => {
    if (params.at !== undefined) return { at: params.at };
    if (params.after_minutes !== undefined) return { afterMinutes: params.after_minutes };
    return undefined;
  };

  const listText = (): string => {
    const { active, recent } = deps.service.list(deps.entityId);
    const hours = deps.settings.get().wakeup.listRecentHours;
    if (active.length === 0 && recent.length === 0) {
      return `现在没有待唤醒的，最近 ${hours} 小时也没有结束的。`;
    }
    const lines: string[] = [];
    if (active.length > 0) {
      lines.push('待唤醒：');
      for (const row of active) {
        const owner = row.createdBy === 'owner' ? '（主人定的）' : '';
        lines.push(`${wakeupLabel(row.no)}｜${time(row.fireAt)}｜${owner}${row.prompt}`);
      }
    }
    if (recent.length > 0) {
      lines.push(`最近 ${hours} 小时结束的：`);
      for (const row of recent) {
        lines.push(
          `${wakeupLabel(row.no)}｜${time(row.fireAt)}｜${endedWord(row.status)}｜${row.prompt}`,
        );
      }
    }
    return lines.join('\n');
  };

  return defineTool({
    name: SCHEDULE_WAKEUP_TOOL,
    label: '定时唤醒',
    description:
      '定时唤醒你自己：到了时间你会收到当时写下的提示，再决定要不要说话。唤醒本身不发任何消息。答应了晚点提醒或跟进，就用它定好；定之前先看有没有定过。让你定时发广告或刷屏的，不定。action：create 新建，list 查看，update 修改，cancel 取消。',
    parameters: scheduleWakeupSchema,
    async execute(_toolCallId, params) {
      const action = params.action;
      if (!fitsAction(params)) {
        return result(RULE_TEXT[action], { ok: false, action, reason: 'rule' });
      }
      try {
        if (action === 'list') {
          return result(listText(), { ok: true, action, id: null });
        }
        if (action === 'create') {
          const prompt = params.prompt;
          const at = when(params);
          if (prompt === undefined || at === undefined) throw new Error('Unchecked create');
          const row = deps.service.create({
            entityId: deps.entityId,
            when: at,
            prompt,
            by: 'agent',
            turn: turn(),
          });
          const label = wakeupLabel(row.no);
          return result(`已定好 ${label}：${time(row.fireAt)} 唤醒。`, {
            ok: true,
            action,
            id: label,
          });
        }
        const id = params.id;
        if (id === undefined) throw new Error('Unchecked id');
        if (!WAKEUP_ID.test(id)) {
          return result(ID_TEXT, { ok: false, action, reason: 'id' });
        }
        const no = Number(id.slice(1));
        const row: WakeupRow | undefined = Number.isSafeInteger(no)
          ? deps.repo.getByNo(deps.entityId, no)
          : undefined;
        if (!row) throw new WakeupError('not_found', { label: id });
        if (action === 'cancel') {
          deps.service.cancel(row.id, 'agent');
          return result(`已取消 ${id}。`, { ok: true, action, id });
        }
        const patch: { when?: WakeupWhen; prompt?: string } = {};
        const at = when(params);
        if (at !== undefined) patch.when = at;
        if (params.prompt !== undefined) patch.prompt = params.prompt;
        const updated = deps.service.update(row.id, patch, 'agent', turn());
        return result(`已改好 ${id}：${time(updated.fireAt)} 唤醒，提示：${updated.prompt}`, {
          ok: true,
          action,
          id,
        });
      } catch (err) {
        if (err instanceof WakeupError) {
          return result(wakeupErrorText(err), { ok: false, action, reason: err.code });
        }
        throw err;
      }
    },
  });
}
