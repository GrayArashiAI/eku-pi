import type { StatusTone } from '../../components/ui/status.js';

const STATUSES: Record<string, { label: string; tone: StatusTone }> = {
  connected: { label: '在线', tone: 'success' },
  connecting: { label: '连接中', tone: 'info' },
  error: { label: '异常', tone: 'destructive' },
};

/** Whether a bot account is connected to QQ. */
export function accountStatus(status: string): { label: string; tone: StatusTone } {
  return STATUSES[status] ?? { label: '已停止', tone: 'neutral' };
}
