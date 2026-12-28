import type { MediaDescribeLogDto } from '@eku-pi/shared';
import { Fragment, useState } from 'react';
import { RecordedModel, ServiceName } from '../../components/ModelName.js';
import { Num, StatusDot, type StatusTone } from '../../components/ui/status.js';
import { formatDuration, formatShortDateTime } from '../format.js';
import { DEMAND_TEXT } from './media-view.js';

const OUTCOME_META: Record<MediaDescribeLogDto['outcome'], { label: string; tone: StatusTone }> = {
  running: { label: '进行中', tone: 'info' },
  ok: { label: '成功', tone: 'success' },
  failed: { label: '失败', tone: 'destructive' },
  timeout: { label: '超时', tone: 'warning' },
  interrupted: { label: '中断', tone: 'neutral' },
};

const INPUT_FORM_TEXT: Record<MediaDescribeLogDto['inputForm'], string> = {
  image: '图片',
  animation: '动图帧',
  video: '视频',
  animation_sheet: '动图帧拼成的图片',
  video_sheet: '视频帧拼成的图片',
};

function LogText({ label, text }: { label: string; text: string }) {
  return (
    <div className="space-y-1">
      <div className="text-[12px] font-medium text-[var(--color-graphite)]">{label}</div>
      <p className="text-[13px] whitespace-pre-wrap break-words">{text}</p>
    </div>
  );
}

export function LogsTable({ logs }: { logs: MediaDescribeLogDto[] }) {
  const [open, setOpen] = useState<string | null>(null);
  if (logs.length === 0) {
    return <p className="text-[13px] text-[var(--color-graphite)]">还没有描述或重看过</p>;
  }
  const num = 'tabular-nums whitespace-nowrap align-top';
  return (
    <table className="data-table">
      <thead>
        <tr>
          <th>时间</th>
          <th>用途</th>
          <th>结果</th>
          <th>模型</th>
          <th>耗时</th>
          <th>Token（输入 / 输出）</th>
        </tr>
      </thead>
      <tbody>
        {logs.map((log) => {
          const expanded = open === log.id;
          const outcome = OUTCOME_META[log.outcome];
          return (
            <Fragment key={log.id}>
              <tr className={expanded ? '[&>td]:border-b-0' : undefined}>
                <td className="align-top">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => setOpen(expanded ? null : log.id)}
                    className="text-left cursor-pointer group"
                  >
                    <span className="block text-[13px] tabular-nums text-[var(--color-ink)] group-hover:underline underline-offset-2 decoration-[var(--color-input-edge)] whitespace-nowrap">
                      {formatShortDateTime(log.createdAt)}
                    </span>
                    <span className="block text-[12px] text-[var(--color-graphite)]">
                      {expanded ? '收起' : '展开'}
                    </span>
                  </button>
                </td>
                <td className="whitespace-nowrap align-top">{DEMAND_TEXT[log.demand]}</td>
                <td className="align-top">
                  <StatusDot tone={outcome.tone} label={outcome.label} />
                </td>
                <td className={num}>{log.modelId ?? '—'}</td>
                <td className={num}>
                  {log.durationMs === null ? '—' : formatDuration(log.durationMs)}
                </td>
                <td className={num}>
                  {log.inputTokens ?? '—'} / {log.outputTokens ?? '—'}
                </td>
              </tr>
              {expanded && (
                <tr>
                  <td colSpan={6} className="pt-0">
                    <div className="rounded-[var(--radius-control)] bg-[var(--color-canvas)] border border-[var(--color-hairline)] p-3 space-y-3">
                      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-[var(--color-graphite)]">
                        <span>发给模型的形式：{INPUT_FORM_TEXT[log.inputForm]}</span>
                        {log.providerId !== null && (
                          <span>
                            服务：
                            <ServiceName providerId={log.providerId} />
                          </span>
                        )}
                        {log.thinkingLevel !== null && (
                          <span>
                            思考深度：<span>{log.thinkingLevel}</span>
                          </span>
                        )}
                        {log.mediaTokens !== null && (
                          <span>
                            其中图片 Token：<Num>{log.mediaTokens}</Num>
                          </span>
                        )}
                      </div>
                      {log.error !== null && (
                        <p className="text-[13px] text-[var(--color-destructive-fg)] break-words">
                          {log.error}
                        </p>
                      )}
                      {log.attempts.length > 0 && (
                        <div className="space-y-1">
                          <div className="text-[12px] font-medium text-[var(--color-graphite)]">
                            尝试过的模型
                          </div>
                          <ul className="divide-y divide-[var(--color-divider)]">
                            {log.attempts.map((a, i) => (
                              <li
                                // Attempts are a fixed list in order, and a step can repeat.
                                key={i}
                                className="py-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] tabular-nums"
                              >
                                <RecordedModel step={a.step} />
                                <span className="text-[var(--color-graphite)]">
                                  {formatDuration(a.durationMs)}
                                </span>
                                {a.error === null ? (
                                  <StatusDot tone="success" label="成功" />
                                ) : (
                                  <StatusDot
                                    tone="destructive"
                                    label={a.category ? `${a.category}：${a.error}` : a.error}
                                  />
                                )}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {log.question !== null && <LogText label="问题" text={log.question} />}
                      {log.answer !== null && <LogText label="回答" text={log.answer} />}
                    </div>
                  </td>
                </tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}
