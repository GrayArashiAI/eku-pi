import type { StatusTone } from '../components/ui/status.js';

const TRIGGER_LABELS: Record<string, string> = {
  addressed: '唤醒',
  follow: '继续对话',
  chime: '插话',
  wakeup: '定时唤醒',
  owner: '后台消息',
};

const OUTCOMES: Record<string, { label: string; tone: StatusTone }> = {
  completed: { label: '完成', tone: 'success' },
  error: { label: '失败', tone: 'destructive' },
  timeout: { label: '超时', tone: 'warning' },
  aborted: { label: '已中止', tone: 'neutral' },
};

/** Why a turn started. */
export function triggerLabel(triggerType: string): string {
  return TRIGGER_LABELS[triggerType] ?? triggerType;
}

export function outcomeMeta(turn: { outcome: string; uncalledSendAnomaly: boolean }): {
  label: string;
  tone: StatusTone;
} {
  if (turn.outcome === 'completed' && turn.uncalledSendAnomaly) {
    return { label: '未发送', tone: 'warning' };
  }
  return OUTCOMES[turn.outcome] ?? { label: turn.outcome, tone: 'neutral' };
}
