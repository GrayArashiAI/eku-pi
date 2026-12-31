import {
  JUDGMENT_REASON_TEXTS,
  type SentFiles,
  type TranscriptLive,
  type TranscriptStep,
  type TriggerType,
} from '@eku-pi/shared';
import { BookOpen, Braces, Clock, History, Paperclip } from 'lucide-react';
import { type ReactNode, useContext, useId, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { AvatarFrame } from '../../components/Avatar.js';
import { Fold } from '../../components/fold.js';
import { Button } from '../../components/ui/button.js';
import { formatClock } from '../format.js';
import { DescribedMedia, MessageBody, MessageList, MessageRow } from './ChatMessages.js';
import { type ChatMessage, parseBatch, type Wakeup } from './chat-batch.js';
import { JumpContext, QUEUE, type Reveal, useOnReveal, useRevealIn } from './jump.js';
import { MoreButton } from './MoreButton.js';
import { Eased, useNewInput } from './motion.js';
import { OwnerText } from './OwnerText.js';
import { JudgmentsContext, ReasonLine } from './ReasonLine.js';
import { reasonsOf } from './reasons.js';
import { CopyButton, StepRow } from './StepRow.js';
import { noteCount, noteText } from './step-view.js';

/** Messages shown before the rest folds away; what she answers is always among them. */
const SHOWN_MESSAGES = 8;

/** Reads like a message, with the timer as its sender. */
function WakeupMessage({ wakeup }: { wakeup: Wakeup }) {
  return (
    <MessageRow
      avatar={
        <AvatarFrame size={24}>
          <Clock className="w-3.5 h-3.5" strokeWidth={1.5} />
        </AvatarFrame>
      }
    >
      <p className="flex items-center gap-1.5 text-[12px] leading-[18px]">
        <span className="font-medium text-[var(--color-graphite)]">定时唤醒</span>
        {wakeup.by !== '我' && <span className="text-[var(--color-faint)]">管理员定的</span>}
        <span className="ml-auto shrink-0 tabular-nums text-[var(--color-faint)]">
          {wakeup.id} · {wakeup.at.slice(-5)}
          {wakeup.late && ` · 晚了 ${wakeup.late}`}
        </span>
      </p>
      <MessageBody parts={[{ type: 'text', text: wakeup.prompt }]} large />
    </MessageRow>
  );
}

/** A long part of the input scrolls inside the block. */
function Scroll({ children }: { children: ReactNode }) {
  return (
    <div
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling area has to be reachable by keyboard
      tabIndex={0}
      className="max-h-96 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]"
    >
      {children}
    </div>
  );
}

function BatchParts({
  xml,
  files,
  reveal,
  stood,
}: {
  xml: string;
  /** What came with what the owner wrote. */
  files?: SentFiles;
  reveal: Reveal | null;
  /** Where messages still join it, the ones that were there first. */
  stood?: ReadonlySet<string>;
}) {
  const [all, setAll] = useState(false);
  const { judgments } = useContext(JudgmentsContext);
  const batch = useMemo(() => parseBatch(xml), [xml]);
  const { messages, context, mediaUpdates, memories, replyTargets, wakeups, rest } = batch;
  const firstTarget = messages.findIndex((m) => replyTargets.has(m.id));
  const hidden = all
    ? 0
    : Math.min(
        Math.max(0, messages.length - SHOWN_MESSAGES),
        firstTarget === -1 ? messages.length : firstTarget,
      );
  const revealed = (part: readonly ChatMessage[]) =>
    reveal && part.some((m) => m.id === reveal.messageId) ? reveal : null;
  useOnReveal(revealed(messages.slice(0, hidden)), () => setAll(true));
  return (
    <>
      <div data-late>
        {mediaUpdates.length > 0 && (
          <StepRow
            icon={Paperclip}
            title={`${mediaUpdates.length} 条附件描述更新`}
            summary={mediaUpdates.flatMap((u) => u.body.map((p) => p.text)).join(' ')}
          >
            <div className="space-y-2">
              {mediaUpdates.map((u, i) => (
                <div key={`${u.messageId}-${i}`}>
                  <p className="text-[12px] text-[var(--color-faint)]">{u.messageId}</p>
                  <DescribedMedia parts={u.body} />
                </div>
              ))}
            </div>
          </StepRow>
        )}
        {context.length > 0 && (
          <StepRow
            icon={History}
            title={`${context.length} 条历史消息`}
            summary={context
              .map((m) => `${m.from}：${m.body.map((p) => p.text).join(' ')}`)
              .join(' ')}
            reveal={revealed(context)}
          >
            <MessageList messages={context} judgments={judgments} />
          </StepRow>
        )}
        {memories.length > 0 && (
          <StepRow
            icon={BookOpen}
            title={`${memories.length} 条想起的记忆`}
            summary={memories.map((m) => m.text).join(' ')}
          >
            <div className="space-y-2">
              {memories.map((m, i) => (
                <div key={`${i}-${m.text}`}>
                  <p className="text-[12px] text-[var(--color-faint)]">{m.source}</p>
                  <p className="[overflow-wrap:anywhere]">{m.text}</p>
                </div>
              ))}
            </div>
          </StepRow>
        )}
      </div>
      {(messages.length > 0 || wakeups.length > 0 || rest !== '') && (
        <div className="py-1 space-y-2">
          {hidden > 0 && (
            <Button size="sm" variant="ghost" className="-ml-2" onClick={() => setAll(true)}>
              展开前面 {hidden} 条
            </Button>
          )}
          {messages.length > 0 && (
            <MessageList
              messages={messages.slice(hidden)}
              replyTargets={messages.length > replyTargets.size ? replyTargets : undefined}
              judgments={judgments}
              large
              stood={stood}
            />
          )}
          {wakeups.map((w) => (
            <WakeupMessage key={w.id} wakeup={w} />
          ))}
          {rest !== '' && <OwnerText text={rest} files={files} />}
        </div>
      )}
    </>
  );
}

const WAITING: Record<NonNullable<TranscriptLive['waitingFor']>, string> = {
  turn: '排队中',
  pause: '等对方说完',
  quiet: '想插话，等群里停一下',
};

/** Messages of the chat that the model has not got yet, where a request will bring them in. */
export function QueuedInput({
  xml,
  waitingFor,
}: {
  xml: string;
  waitingFor: TranscriptLive['waitingFor'];
}) {
  const { reveal } = useContext(JumpContext);
  const [stood] = useState(() => new Set(parseBatch(xml).messages.map((m) => m.id)));
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="w-full max-w-[760px] overflow-y-clip rounded-[var(--radius-overlay)] bg-[var(--color-inset)] px-3.5 py-1.5">
        <Eased active>
          <BatchParts xml={xml} reveal={reveal?.itemKey === QUEUE ? reveal : null} stood={stood} />
        </Eased>
      </div>
      {waitingFor && (
        <p className="text-[12px] leading-6 text-[var(--color-faint)]">{WAITING[waitingFor]}</p>
      )}
    </div>
  );
}

/**
 * Everything one request brought in: what it is about in the open, earlier messages folded above
 * it. Under the block, why it came in and the note, which nobody in the chat wrote, are behind a
 * few words.
 */
export function InputBlock({
  steps,
  label,
  trigger,
}: {
  steps: ReadonlyArray<TranscriptStep & { kind: 'input' | 'note' }>;
  /** Why it came in. */
  label: string;
  /** What started the turn; missing for what came in while it ran. */
  trigger?: TriggerType;
}) {
  const [raw, setRaw] = useState(false);
  const [whyOpen, setWhyOpen] = useState(false);
  const whyId = useId();
  const [noteOpen, setNoteOpen] = useState(false);
  const noteId = useId();
  const arrived = useNewInput(steps[0]?.id ?? '');
  const blockRef = useRef<HTMLDivElement>(null);
  const reveal = useRevealIn(steps);
  useOnReveal(reveal, () => setRaw(false));
  const toggleRaw = () => {
    flushSync(() => setRaw(!raw));
    // The button is below the block, which may have been far longer a moment ago.
    blockRef.current?.scrollIntoView({ block: 'nearest' });
  };
  const source = steps.map((s) => s.text).join('\n\n');
  const note = noteText(steps.flatMap((s) => (s.kind === 'note' ? [s.text] : [])).join('\n'));
  const { judgments } = useContext(JudgmentsContext);
  const reasons = useMemo(() => {
    const targets = steps.flatMap((s) =>
      s.kind === 'input' ? [...parseBatch(s.text).replyTargets] : [],
    );
    return reasonsOf(targets, judgments, trigger);
  }, [steps, judgments, trigger]);
  return (
    <div
      ref={blockRef}
      data-input={steps[0]?.id}
      className={`relative flex flex-col items-end gap-1 ${arrived ? 'animate-arrive' : ''}`}
    >
      <div className="group relative w-full max-w-[760px] rounded-[var(--radius-overlay)] bg-[var(--color-inset)] px-3.5 py-1.5">
        {raw ? (
          <>
            <div className="py-1 font-mono text-[12px] leading-[19px]">
              <Scroll>{source}</Scroll>
            </div>
            <CopyButton text={source} />
          </>
        ) : (
          steps.map(
            (step) =>
              step.kind === 'input' && (
                <BatchParts
                  key={step.id}
                  xml={step.text}
                  files={step.files}
                  reveal={reveal?.stepId === step.id ? reveal : null}
                />
              ),
          )
        )}
      </div>
      <div className="max-w-full">
        <div
          data-late
          className="flex items-center justify-end gap-1.5 text-[12px] tabular-nums text-[var(--color-faint)]"
        >
          {label && (
            <>
              {reasons.length > 0 ? (
                <MoreButton
                  text={reasons.map((r) => JUDGMENT_REASON_TEXTS[r.reason]).join('\n')}
                  open={whyOpen}
                  controls={whyId}
                  onToggle={() => setWhyOpen(!whyOpen)}
                >
                  {label}
                </MoreButton>
              ) : (
                <span>{label}</span>
              )}
              <span>·</span>
            </>
          )}
          {note !== '' && (
            <>
              <MoreButton
                text={note}
                long
                open={noteOpen}
                controls={noteId}
                onToggle={() => setNoteOpen(!noteOpen)}
              >
                {noteCount(note)} 条附注
              </MoreButton>
              <span>·</span>
            </>
          )}
          {steps[0] && <span>{formatClock(steps[0].at)}</span>}
          <Button
            size="sm"
            variant="ghost"
            className="!w-6 !px-0"
            aria-pressed={raw}
            aria-label="发给模型的原文"
            title={raw ? '收起原文' : '查看发给模型的原文'}
            onClick={toggleRaw}
          >
            <Braces className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden="true" />
          </Button>
        </div>
        {reasons.length > 0 && (
          <Fold open={whyOpen} id={whyId} className="ml-auto max-w-[760px] pt-1">
            {reasons.map((r) => (
              <ReasonLine key={r.reason} judgment={r} className="justify-end" />
            ))}
          </Fold>
        )}
        <Fold
          open={noteOpen}
          id={noteId}
          className="ml-auto max-w-[760px] px-1 pt-1 text-[13px] leading-5 text-[var(--color-graphite)]"
        >
          <Scroll>{note}</Scroll>
        </Fold>
      </div>
    </div>
  );
}
