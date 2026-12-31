import {
  characterPath,
  SHARED_PLACE,
  type WakeupDto,
  type WakeupStatus,
  type WakeupStatusReason,
} from '@eku-pi/shared';
import type { PlacedFile } from '../../api/files.js';
import type { StatusTone } from '../../components/ui/status.js';

/** The form the server takes a wakeup time in: 'YYYY-MM-DD HH:mm' in the app time zone. */
export const LOCAL_DATE_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;

export const LOCAL_DATE_TIME_ERROR = '时间要写成 YYYY-MM-DD HH:mm，如 2026-12-20 09:00';

export const STATUS_META: Record<WakeupStatus, { label: string; tone: StatusTone }> = {
  scheduled: { label: '待唤醒', tone: 'info' },
  fired: { label: '等待处理', tone: 'warning' },
  delivered: { label: '已唤醒', tone: 'success' },
  cancelled: { label: '已取消', tone: 'neutral' },
  missed: { label: '已错过', tone: 'warning' },
};

const REASON_TEXT: Record<WakeupStatusReason, string> = {
  cancelled_by_agent: '已取消：角色取消的',
  cancelled_by_owner: '已取消：管理员取消的',
  missed_entity_disabled: '已错过：对话已停用',
  missed_turn_failed: '已错过：这一轮出错了',
  missed_capability_off: '已错过：功能已关闭',
};

/** The status column: the status's own words, or the reason when the row carries one. */
export function wakeupStatusText(row: Pick<WakeupDto, 'status' | 'statusReason'>): {
  label: string;
  tone: StatusTone;
} {
  const meta = STATUS_META[row.status];
  return {
    label: row.statusReason === null ? meta.label : REASON_TEXT[row.statusReason],
    tone: meta.tone,
  };
}

export const STATUS_FILTER_ORDER: readonly WakeupStatus[] = [
  'scheduled',
  'fired',
  'delivered',
  'cancelled',
  'missed',
];

/** A file in the words of a prompt, so that the character finds it. */
export function fileInPrompt({ place, path }: Pick<PlacedFile, 'place' | 'path'>): string {
  const named = characterPath(place, path);
  return place === SHARED_PLACE ? named : `工作区里的 ${named}`;
}

/** Only the fields the owner changed; null when nothing did, since the API needs at least one. */
export function wakeupPatch(
  original: { at: string; prompt: string },
  draft: { at: string; prompt: string },
): { at?: string; prompt?: string } | null {
  const patch: { at?: string; prompt?: string } = {};
  if (draft.at !== original.at) patch.at = draft.at;
  // Naming a file leaves a space behind it.
  const prompt = draft.prompt.trim();
  if (prompt !== original.prompt.trim()) patch.prompt = prompt;
  return Object.keys(patch).length === 0 ? null : patch;
}

/** GET /api/wakeups for one page of the filtered list. */
export function wakeupListUrl(filters: {
  entityId: string | null;
  status: WakeupStatus | null;
  cursor: string | null;
}): string {
  const params = new URLSearchParams();
  if (filters.entityId !== null) params.set('entityId', filters.entityId);
  if (filters.status !== null) params.set('status', filters.status);
  if (filters.cursor !== null) params.set('cursor', filters.cursor);
  const query = params.toString();
  return query === '' ? '/api/wakeups' : `/api/wakeups?${query}`;
}
