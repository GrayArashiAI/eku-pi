import type { TranscriptRetry, TranscriptStep } from '@eku-pi/shared';
import {
  AtSign,
  Bookmark,
  BookOpen,
  Brain,
  Captions,
  CircleAlert,
  Clapperboard,
  Clock,
  Cpu,
  FilePen,
  FileText,
  Gauge,
  Globe,
  History,
  ListTree,
  type LucideIcon,
  MessagesSquare,
  Play,
  ScanEye,
  ScrollText,
  Search,
  Send,
  Terminal,
  Undo2,
  Users,
  VolumeX,
  Wrench,
} from 'lucide-react';
import { type ReactNode, useContext, useState } from 'react';
import { StatusDot } from '../../components/ui/status.js';
import { formatDuration } from '../format.js';
import { LinkedText, MessageList } from './ChatMessages.js';
import { parseResult } from './chat-batch.js';
import { useRevealIn } from './jump.js';
import { ChatEndContext, useIsNewest } from './live.js';
import { Arrival, StreamedText, useArrived } from './motion.js';
import { OwnMessage } from './OwnMessage.js';
import { CallPanel, CallPart, CodeWell, StepGroup, StepRow } from './StepRow.js';
import {
  argumentsOf,
  callSummary,
  resultSummary,
  systemParts,
  toolLabel,
  type WorkStep,
  workSummary,
} from './step-view.js';
import { oneLine } from './text.js';

type ToolStep = TranscriptStep & { kind: 'tool' };

const TOOL_ICONS: Record<string, LucideIcon> = {
  send_message: Send,
  stay_silent: VolumeX,
  unsend_message: Undo2,
  read_chat: History,
  recall_memory: BookOpen,
  remember: Bookmark,
  schedule_wakeup: Clock,
  inspect_media: ScanEye,
  open_forward: MessagesSquare,
  group_info: Users,
  web_search: Search,
  fetch_url: Globe,
  x_post: AtSign,
  douyin_post: Clapperboard,
  bilibili_video: Play,
  bilibili_search: Search,
  bilibili_subtitles: Captions,
  read: FileText,
  write: FilePen,
  edit: FilePen,
  bash: Terminal,
};

/** The tools that answer with a file or a program's output. */
const CODE_TOOLS = new Set(['read', 'write', 'edit', 'bash']);

function ToolDetails({ step, writing }: { step: ToolStep; writing: boolean }) {
  const { name, args, result } = step;
  const inputs = argumentsOf(args);
  /** What was there when the call opened; the rest comes in as she writes it. */
  const [began] = useState({ inputs: inputs.map((a) => a.name), result });
  const answer = result && parseResult(result.text);
  if (inputs.length === 0 && !answer) return null;
  return (
    <CallPanel>
      {inputs.length > 0 && (
        <CallPart label="参数" text={JSON.stringify(args, null, 2)}>
          <dl className="space-y-1">
            {inputs.map((a) => (
              // Not one grid, where a long name that comes in later would move the other values.
              <div key={a.name} className="flex gap-3">
                <dt className="shrink-0 min-w-16 text-[var(--color-graphite)]">{a.name}</dt>
                <dd className="flex-1 min-w-0">
                  <StreamedText
                    stepId={step.id}
                    text={a.value}
                    writing={writing}
                    late={!began.inputs.includes(a.name)}
                    followed={result !== null}
                  />
                </dd>
              </div>
            ))}
          </dl>
        </CallPart>
      )}
      {result && answer && (
        <CallPart
          label="结果"
          text={result.text}
          mono={CODE_TOOLS.has(name)}
          arrived={began.result === null}
        >
          {answer.text || (answer.messages.length === 0 && '（没有文字）')}
          {answer.messages.length > 0 && (
            <div className={`whitespace-normal ${answer.text ? 'mt-2' : ''}`}>
              <MessageList messages={answer.messages} />
            </div>
          )}
          {result.images > 0 && (
            <p className="mt-1 text-[var(--color-graphite)]">另有 {result.images} 张图片</p>
          )}
        </CallPart>
      )}
    </CallPanel>
  );
}

const ASKING = '等你同意';

/** The state of a call, or how long it took. */
function callState(
  { name, result, fromText }: ToolStep,
  { running, writing, asking }: { running: boolean; writing: boolean; asking: boolean },
): ReactNode {
  if (writing) return '正在生成';
  if (result === null) {
    if (!running) return '已中止';
    return asking && name === 'send_message' ? ASKING : '正在执行';
  }
  if (result.bounced) return <StatusDot tone="warning" label="未发送" />;
  const took = result.durationMs ? formatDuration(result.durationMs) : undefined;
  return fromText ? ['自动转成发送', took].filter(Boolean).join(' · ') : took;
}

function ToolCall({
  step,
  running,
  newest,
  alone,
}: {
  step: ToolStep;
  running: boolean;
  newest: boolean;
  alone: boolean;
}) {
  const { name, args, result } = step;
  // What it sent stands right below it.
  const shown = alone && name === 'send_message' && (result?.messages ?? 0) > 0;
  const end = useContext(ChatEndContext);
  const writing = end.writing === step.id;
  return (
    <StepRow
      icon={TOOL_ICONS[name] ?? Wrench}
      title={toolLabel(name)}
      summary={
        result?.isError || result?.bounced
          ? resultSummary(result)
          : shown
            ? undefined
            : callSummary(args)
      }
      failed={result?.isError ? 'step' : undefined}
      aside={callState(step, { running, writing, asking: end.asking })}
      newest={newest}
    >
      <ToolDetails step={step} writing={writing} />
    </StepRow>
  );
}

/** The parts of the prompt, each folded; a change to a single part opens at once. */
function SystemPrompt({
  step,
  newest,
}: {
  step: TranscriptStep & { kind: 'system' };
  newest: boolean;
}) {
  const parts = systemParts(step);
  const [only, second] = parts;
  return (
    <StepRow
      icon={ScrollText}
      title="系统提示"
      summary={parts.map((p) => (p.kind === 'tools' ? `${p.title} ${p.size}` : p.title)).join('、')}
      newest={newest}
    >
      {only && !second ? (
        <CodeWell text={only.text} />
      ) : (
        parts.map((p) => (
          <StepRow
            key={`${p.kind}-${p.title}`}
            icon={p.kind === 'tools' ? Wrench : FileText}
            title={p.title}
            summary={oneLine(p.text.slice(0, 200))}
            aside={p.size}
          >
            {p.text === '' ? undefined : <CodeWell text={p.text} />}
          </StepRow>
        ))
      )}
    </StepRow>
  );
}

/** What she thought and did without the chat seeing it; more than one step goes into one line. */
export function WorkGroup({ steps, running }: { steps: readonly WorkStep[]; running: boolean }) {
  const { writing, asking } = useContext(ChatEndContext);
  const newest = useIsNewest(steps);
  const arrived = useArrived(steps[0]?.id ?? '');
  const written = steps.find((s) => s.id === writing);
  const { done, failed, held } = workSummary(steps.filter((s) => s !== written));
  const busy = written
    ? written.kind === 'thinking'
      ? '正在思考'
      : '正在生成'
    : running && steps.some((s) => s.kind === 'tool' && s.result === null)
      ? asking
        ? ASKING
        : '正在执行'
      : '';
  const parts = [
    { key: 'done', text: done, className: '' },
    { key: 'held', text: held, className: 'text-[var(--color-warning-fg)]' },
    { key: 'failed', text: failed, className: 'text-[var(--color-destructive-fg)]' },
    { key: 'busy', text: busy, className: 'text-[var(--color-faint)]' },
  ].filter((p) => p.text !== '');
  return (
    <StepGroup
      single={steps.length === 1}
      newest={newest}
      arrived={arrived}
      line={parts.map((p, i) => (
        <span key={p.key} className={p.className}>
          {i > 0 && '，'}
          {p.text}
        </span>
      ))}
    >
      {steps.map((step) => (
        <Arrival key={step.id} stepId={step.id}>
          <StepView step={step} running={running} alone={steps.length === 1} />
        </Arrival>
      ))}
    </StepGroup>
  );
}

const RETRY_LABELS: Record<TranscriptRetry, string> = {
  switched: '已自动切换模型',
  without_tool_choice: '已自动去掉 tool_choice 重试',
  again: '已自动重试',
};

/** A step of the model, or a change of what it runs with; the input has a block of its own. */
export function StepView({
  step,
  running,
  alone = false,
}: {
  step: TranscriptStep;
  running: boolean;
  /** Not one of several under a line. */
  alone?: boolean;
}) {
  const newest = useIsNewest([step]);
  const reveal = useRevealIn([step]);
  const writing = useContext(ChatEndContext).writing === step.id;
  switch (step.kind) {
    case 'system':
      return <SystemPrompt step={step} newest={newest} />;
    case 'model':
      return (
        <StepRow
          icon={Cpu}
          title="切换模型"
          summary={[step.from, step.to]
            .map(({ id, thinkingLevel }) => (thinkingLevel ? `${id} ${thinkingLevel}` : id))
            .join(' → ')}
        />
      );
    case 'thinking_level':
      return <StepRow icon={Gauge} title="切换思考深度" summary={`${step.from} → ${step.to}`} />;
    case 'thinking':
      return (
        <StepRow
          icon={Brain}
          title={
            writing
              ? '正在思考'
              : step.durationMs === null
                ? '思考'
                : `思考 ${formatDuration(step.durationMs)}`
          }
          summary={oneLine(step.text)}
          newest={newest}
        >
          <p className="whitespace-pre-wrap [overflow-wrap:anywhere] text-[var(--color-graphite)]">
            <StreamedText stepId={step.id} text={step.text} writing={writing} />
          </p>
        </StepRow>
      );
    case 'text':
      return (
        <p className="py-1 text-[14px] leading-[22px] whitespace-pre-wrap [overflow-wrap:anywhere]">
          <StreamedText stepId={step.id} text={step.text.trim()} writing={writing}>
            {(shown) => <LinkedText text={shown} />}
          </StreamedText>
        </p>
      );
    case 'tool':
      return <ToolCall step={step} running={running} newest={newest} alone={alone} />;
    case 'chat':
      return <OwnMessage message={step.message} reveal={reveal} />;
    case 'failure': {
      const failed = step.reason === 'aborted' ? undefined : step.dropped ? 'step' : 'turn';
      return (
        <StepRow
          icon={CircleAlert}
          title={
            <>
              {step.reason === 'aborted' ? '请求被中止' : '请求失败'}
              {step.retry && (
                <span className="text-[var(--color-graphite)]">，{RETRY_LABELS[step.retry]}</span>
              )}
            </>
          }
          summary={oneLine(step.message ?? '')}
          failed={failed}
          newest={newest}
        >
          {step.message ? <CodeWell text={step.message} failed={failed === 'turn'} /> : undefined}
        </StepRow>
      );
    }
    case 'compaction':
      return (
        <StepRow
          icon={ListTree}
          title="压缩了之前的对话"
          summary={oneLine(step.summary)}
          aside={`压缩前 ${step.tokensBefore.toLocaleString()} Token`}
          newest={newest}
        >
          <p className="whitespace-pre-wrap [overflow-wrap:anywhere] text-[var(--color-graphite)]">
            {step.summary}
          </p>
        </StepRow>
      );
    case 'other':
      return (
        <StepRow icon={FileText} title="其他记录" summary={step.type} newest={newest}>
          <CodeWell text={JSON.stringify(JSON.parse(step.json), null, 2)} />
        </StepRow>
      );
    case 'input':
    case 'note':
      return null;
  }
}
