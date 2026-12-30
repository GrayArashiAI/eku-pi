import {
  JUDGMENT_REASON_TEXTS,
  type MessageJudgment,
  SELF_UID,
  type TranscriptJudgments,
  type TranscriptMedia,
} from '@eku-pi/shared';
import { Reply } from 'lucide-react';
import { type ReactNode, useContext, useId, useState } from 'react';
import { MemberAvatar, SelfAvatar } from '../../components/Avatar.js';
import { Fold } from '../../components/fold.js';
import { Tag } from '../../components/ui/status.js';
import type { BodyPart, ChatMessage, MediaPart } from './chat-batch.js';
import { JumpContext } from './jump.js';
import { MoreButton } from './MoreButton.js';
import { MediaThumb, useMedia } from './media.js';
import { ReasonLine } from './ReasonLine.js';
import { wasLeft } from './reasons.js';
import { splitLinks } from './text.js';

export function LinkedText({ text }: { text: string }) {
  return splitLinks(text).map((part, i) =>
    part.type === 'text' ? (
      part.text
    ) : (
      <a
        key={`${i}-${part.url}`}
        href={part.url}
        target="_blank"
        rel="noreferrer"
        className="underline decoration-[var(--color-track)] hover:decoration-current"
      >
        {part.url}
      </a>
    ),
  );
}

/** An attachment told in words: one that is no picture, or whose file is gone. */
function AttachmentLine({ part, gone }: { part: MediaPart; gone: boolean }) {
  return (
    <p className="text-[12px] leading-[18px] text-[var(--color-graphite)] line-clamp-3 [overflow-wrap:anywhere]">
      <span className="font-medium">{part.noun}</span>
      {part.text && <span title={part.text}> {part.text}</span>}
      {gone && <span className="text-[var(--color-faint)]"> 文件已清理</span>}
    </p>
  );
}

const VISUAL_KINDS = new Set(['image', 'gif', 'video']);

function isShown(media: TranscriptMedia | undefined): media is TranscriptMedia {
  return media?.available === true && VISUAL_KINDS.has(media.kind);
}

function Attachment({ part, large }: { part: MediaPart; large: boolean }) {
  const media = useMedia(part.ref);
  // What was deleted from the library is not among the media at all.
  const gone = part.ref !== null && media?.available !== true;
  if (!isShown(media)) return <AttachmentLine part={part} gone={gone} />;
  return (
    <MediaThumb
      contentId={media.contentId}
      video={media.kind === 'video'}
      noun={part.noun}
      text={part.text}
      small={!large || part.noun === '表情'}
    />
  );
}

/** Text and attachments in their order; pictures that follow each other share a row. */
export function MessageBody({
  parts,
  large = false,
}: {
  parts: readonly BodyPart[];
  large?: boolean;
}) {
  const runs: Array<{ type: 'text'; text: string } | { type: 'media'; parts: MediaPart[] }> = [];
  for (const part of parts) {
    const last = runs.at(-1);
    if (part.type === 'text') runs.push(part);
    else if (last?.type === 'media') last.parts.push(part);
    else runs.push({ type: 'media', parts: [part] });
  }
  return runs.map((run, i) =>
    run.type === 'text' ? (
      <p
        key={`${i}-text`}
        className={`whitespace-pre-wrap [overflow-wrap:anywhere] ${large ? 'text-[14px] leading-[22px]' : ''}`}
      >
        <LinkedText text={run.text} />
      </p>
    ) : (
      <div key={`${i}-media`} className="flex flex-wrap items-start gap-1.5 py-1">
        {run.parts.map((part, n) => (
          <Attachment key={`${n}-${part.ref ?? part.noun}`} part={part} large={large} />
        ))}
      </div>
    ),
  );
}

function DescribedPart({ part }: { part: MediaPart }) {
  const media = useMedia(part.ref);
  if (!isShown(media)) return <Attachment part={part} large={false} />;
  return (
    <div className="flex items-start gap-3 py-1">
      <Attachment part={part} large={false} />
      <p className="min-w-0 text-[12px] leading-[18px] text-[var(--color-graphite)] [overflow-wrap:anywhere]">
        {part.text}
      </p>
    </div>
  );
}

/** Attachments whose descriptions are the news: each picture beside its text. */
export function DescribedMedia({ parts }: { parts: readonly BodyPart[] }) {
  return parts.map((part, i) =>
    part.type === 'text' ? (
      <p key={`${i}-text`}>{part.text}</p>
    ) : (
      <DescribedPart key={`${i}-${part.ref ?? part.noun}`} part={part} />
    ),
  );
}

/** A quoted message in one line; pressing it goes to the message. */
export function QuoteLine({
  messageId,
  author,
  text,
}: {
  /** null when the chat does not have the message. */
  messageId: string | null;
  /** null when it is not known who wrote it. */
  author: string | null;
  text: string;
}) {
  const { jump } = useContext(JumpContext);
  const [problem, setProblem] = useState('');
  const row =
    'flex items-center gap-1.5 text-[12px] leading-[18px] text-left text-[var(--color-graphite)]';
  const line = (
    <>
      <Reply className="w-3 h-3 shrink-0" strokeWidth={1.5} aria-label="引用" />
      <span className="min-w-0 truncate" title={text}>
        {author !== null && `${author}：`}
        {text}
      </span>
    </>
  );
  if (messageId === null || !jump) return <p className={row}>{line}</p>;
  const go = async (from: Element) => {
    try {
      setProblem((await jump(messageId, from)) ? '' : '没有找到这条消息');
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <button
      type="button"
      onClick={(e) => void go(e.currentTarget)}
      className={`${row} max-w-[calc(100%+8px)] -mx-1 px-1 pointer-coarse:py-1.5 rounded-[var(--radius-control)] hover:bg-[var(--color-veil)] hover:text-[var(--color-ink)] transition-colors cursor-pointer`}
    >
      {line}
      <span role="status" className="shrink-0 text-[var(--color-faint)]">
        {problem}
      </span>
    </button>
  );
}

/** A message beside the avatar of who wrote it. */
export function MessageRow({ avatar, children }: { avatar: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-start gap-2.5">
      <span className="flex pt-0.5">{avatar}</span>
      <div className="flex-1 min-w-0">{children}</div>
    </div>
  );
}

function Message({
  message: m,
  isTarget,
  large,
  judgment,
}: {
  message: ChatMessage;
  /** The turn answers it. */
  isTarget: boolean;
  large: boolean;
  judgment: MessageJudgment | undefined;
}) {
  const [whyOpen, setWhyOpen] = useState(false);
  const whyId = useId();
  const left = wasLeft(judgment) ? judgment : null;
  return (
    <MessageRow
      avatar={
        m.uid === SELF_UID ? (
          <SelfAvatar size={24} />
        ) : (
          <MemberAvatar uid={m.uid} name={m.from} size={24} />
        )
      }
    >
      <div className="flex items-center gap-1.5 text-[12px] leading-[18px]">
        <span className="min-w-0 truncate font-medium text-[var(--color-graphite)]">{m.from}</span>
        {m.callAs && m.callAs !== m.from && (
          <span className="shrink-0 text-[var(--color-faint)]">{m.callAs}</span>
        )}
        {m.isBot && <Tag>机器人</Tag>}
        {m.recalled && <Tag>已撤回</Tag>}
        {isTarget && <Tag>要回应</Tag>}
        <span className="ml-auto shrink-0 flex gap-1.5 tabular-nums text-[var(--color-faint)]">
          {left && (
            <>
              <MoreButton
                text={JUDGMENT_REASON_TEXTS[left.reason]}
                open={whyOpen}
                controls={whyId}
                onToggle={() => setWhyOpen(!whyOpen)}
                // A finger gets more room than the line has.
                className="relative h-[18px] pointer-coarse:after:absolute pointer-coarse:after:-inset-2.5"
              >
                没回
              </MoreButton>
              <span>·</span>
            </>
          )}
          <span>
            {m.id} · {m.time.slice(-5)}
          </span>
        </span>
      </div>
      {m.quote && <QuoteLine {...m.quote} />}
      <MessageBody parts={m.body} large={large} />
      {left && (
        <Fold open={whyOpen} id={whyId}>
          <ReasonLine judgment={left} />
        </Fold>
      )}
    </MessageRow>
  );
}

/** Messages as the model reads them, one under the other. */
export function MessageList({
  messages,
  replyTargets,
  judgments,
  large = false,
  stood,
}: {
  messages: readonly ChatMessage[];
  /** Marks the messages the turn answers; left out where every message counts the same. */
  replyTargets?: ReadonlySet<string>;
  /** Tells why messages were left. */
  judgments?: TranscriptJudgments;
  /** At the size of body text, for what a turn is about. */
  large?: boolean;
  /** Messages that were there first; any other one came in since, with a short fade. */
  stood?: ReadonlySet<string>;
}) {
  return (
    <ul className="space-y-2">
      {messages.map((m, i) => (
        <li
          // The place alone would change for all of them when older ones leave the list.
          key={messages.findIndex((other) => other.id === m.id) === i ? m.id : `${m.id}-${i}`}
          data-message={m.id}
          className={`rounded-[var(--radius-chip)] outline-none ${m.recalled ? 'opacity-60' : ''} ${stood && !stood.has(m.id) ? 'animate-arrive' : ''}`}
        >
          <Message
            message={m}
            isTarget={replyTargets?.has(m.id) ?? false}
            large={large}
            judgment={judgments?.[m.id]}
          />
        </li>
      ))}
    </ul>
  );
}
