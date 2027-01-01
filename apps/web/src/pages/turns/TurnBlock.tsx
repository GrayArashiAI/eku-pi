import type { TranscriptItem, TranscriptStep, TranscriptTurn, TriggerType } from '@eku-pi/shared';
import { useQuery } from '@tanstack/react-query';
import { Braces, MessageSquareOff, RotateCcw } from 'lucide-react';
import { memo, type ReactNode, useEffect, useMemo, useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type { TurnDetailResponse } from '../../api/responses.js';
import { Button } from '../../components/ui/button.js';
import { InlineBanner, StatusDot } from '../../components/ui/status.js';
import { formatCost, formatDuration, formatRatio, formatSpeed } from '../format.js';
import { outcomeMeta, triggerLabel } from '../turn-outcome.js';
import { InputBlock } from './InputBlock.js';
import { useRevealIn } from './jump.js';
import { useIsNewest } from './live.js';
import { Arrival, Eased } from './motion.js';
import { CodeWell, StepRow } from './StepRow.js';
import { StepView, WorkGroup } from './StepView.js';
import { partsOf } from './step-view.js';
import { oneLine } from './text.js';

function parsed(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return json;
  }
}

/** The stored record, with the JSON it holds as text opened up. */
function RawRecord({ turnId }: { turnId: string }) {
  const q = useQuery({
    queryKey: ['turn', turnId],
    queryFn: () => apiFetch<TurnDetailResponse>(`/api/turns/${turnId}`),
    staleTime: Number.POSITIVE_INFINITY,
  });
  if (q.isError) return <InlineBanner tone="destructive" title={q.error.message} />;
  if (!q.data) return <p className="text-[var(--color-graphite)]">正在读取</p>;
  const { turn, systemPromptText } = q.data;
  const record = Object.fromEntries(
    Object.entries({ ...turn, systemPromptText }).map(([key, value]) =>
      key.endsWith('Json') && typeof value === 'string'
        ? [key.slice(0, -4), parsed(value)]
        : [key, value],
    ),
  );
  return <CodeWell text={JSON.stringify(record, null, 2)} />;
}

/** How the turn ended and what it cost. */
function TurnFooter({ turn }: { turn: TranscriptTurn }) {
  const [raw, setRaw] = useState(false);
  const outcome = outcomeMeta(turn);
  const facts = [
    `用时 ${formatDuration(turn.durationMs)}`,
    `输入 ${turn.inputTokens.toLocaleString()}（缓存 ${formatRatio(turn.cachedInputTokens, turn.inputTokens)}）`,
    `输出 ${turn.outputTokens.toLocaleString()}${formatSpeed(turn.outputTokensPerSecond)}`,
    ...(turn.estimatedCostUsd > 0 ? [formatCost(turn.estimatedCostUsd)] : []),
  ];
  return (
    <footer className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 text-[12px] leading-6 tabular-nums text-[var(--color-faint)]">
        {outcome.tone !== 'success' && <StatusDot {...outcome} />}
        {facts.map((fact) => (
          <span key={fact}>{fact}</span>
        ))}
        <Button
          size="sm"
          variant="ghost"
          className="!w-6 !px-0 -ml-1.5"
          aria-pressed={raw}
          aria-label="消息记录"
          title={raw ? '收起消息记录' : '查看消息记录'}
          onClick={() => setRaw(!raw)}
        >
          <Braces className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden="true" />
        </Button>
      </div>
      {raw && <RawRecord turnId={turn.id} />}
    </footer>
  );
}

/** An attempt that later requests leave out, in one line, which opens to all of it. */
function DroppedPart({ steps }: { steps: readonly TranscriptStep[] }) {
  const failure = steps.find((s) => s.kind === 'failure');
  // Without a failure it is an answer in plain text, which never reached the chat.
  const unsent = failure ? undefined : steps.findLast((s) => s.kind === 'text');
  return (
    <StepRow
      icon={unsent ? MessageSquareOff : RotateCcw}
      title={unsent ? '未发送' : '失败'}
      summary={oneLine(unsent?.text ?? failure?.message ?? '之后的请求里不再包含')}
      newest={useIsNewest(steps)}
      reveal={useRevealIn(steps)}
    >
      <div className="space-y-3">
        <TurnParts steps={steps} running={false} insideDropped />
      </div>
    </StepRow>
  );
}

/** Says that the turn goes on, and for how long already. */
function RunningFooter({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  const minutes = Math.floor(seconds / 60);
  return (
    <p className="flex items-center gap-x-3 text-[12px] leading-6 tabular-nums text-[var(--color-faint)]">
      <StatusDot tone="info" label="正在回复" busy />
      {minutes > 0 && `${minutes} 分 `}
      {seconds % 60} 秒
    </p>
  );
}

/** Blocks of steps in the order of the model: what came in on the right, what it did on the left. */
function TurnParts({
  steps,
  trigger,
  running,
  insideDropped = false,
}: {
  steps: readonly TranscriptStep[];
  /** What started the turn; missing where that is not known. */
  trigger?: TriggerType;
  running: boolean;
  insideDropped?: boolean;
}) {
  const parts = useMemo(() => partsOf(steps, insideDropped), [steps, insideDropped]);
  const firstInput = parts.find((p) => p.kind === 'input');
  return parts.map((part) => {
    const key = part.steps[0]?.id;
    if (part.kind === 'input') {
      if (part !== firstInput) return <InputBlock key={key} steps={part.steps} label="中途收到" />;
      // A wakeup says so at its head.
      const label = trigger === undefined || trigger === 'wakeup' ? '' : triggerLabel(trigger);
      return <InputBlock key={key} steps={part.steps} label={label} trigger={trigger} />;
    }
    if (part.kind === 'dropped') return <DroppedPart key={key} steps={part.steps} />;
    if (part.kind === 'work') return <WorkGroup key={key} steps={part.steps} running={running} />;
    return (
      <div key={key} className={part.kind === 'chat' ? 'space-y-2' : undefined}>
        {part.steps.map((step) => (
          <Arrival key={step.id} stepId={step.id}>
            <StepView step={step} running={running} />
          </Arrival>
        ))}
      </div>
    );
  });
}

/** One turn from top to bottom, or the entries no finished turn covers. */
export const TurnBlock = memo(function TurnBlock({
  item,
  running,
  children,
}: {
  item: TranscriptItem;
  /** The turn is still going on. */
  running: boolean;
  /** What the running turn waits for. */
  children?: ReactNode;
}) {
  const { turn, steps } = item;
  /** It ended while the owner looked. */
  const [ends] = useState(turn === null);
  // Entries between two turns, such as a compaction while the chat rests, did not break off.
  const input = steps.find((s) => s.kind === 'input');
  // The step that failed says it already.
  const told = steps.some((s) => s.kind === 'failure' && !s.dropped && s.message === turn?.error);
  return (
    <section data-turn={turn?.id} className="scroll-mt-5">
      <Eased active={running} className="space-y-3">
        <TurnParts steps={steps} trigger={turn?.triggerType} running={running} />
        {children}
        {turn?.error && !told && (
          <InlineBanner tone="destructive" title="这一轮出错了" detail={turn.error} />
        )}
      </Eased>
      <div data-foot className="pt-3 empty:pt-0">
        {turn ? (
          <div className={ends ? 'animate-text-enter' : undefined}>
            <TurnFooter turn={turn} />
          </div>
        ) : running ? (
          !children && <RunningFooter since={input?.at ?? item.at} />
        ) : (
          input && <StatusDot tone="neutral" label="没有结束记录" />
        )}
      </div>
    </section>
  );
});
