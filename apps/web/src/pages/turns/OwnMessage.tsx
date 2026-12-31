import type { TranscriptAttachment, TranscriptOwnMessage } from '@eku-pi/shared';
import { File, Film, Link2, type LucideIcon, Mic, Undo2 } from 'lucide-react';
import { SelfAvatar } from '../../components/Avatar.js';
import { formatClock } from '../format.js';
import { LinkedText, QuoteLine } from './ChatMessages.js';
import type { Reveal } from './jump.js';
import { MediaThumb } from './media.js';
import { StepRow } from './StepRow.js';
import { cardOf } from './text.js';

const FILE_FORMS: Partial<
  Record<TranscriptAttachment['kind'], { icon: LucideIcon; noun: string }>
> = {
  video: { icon: Film, noun: '视频' },
  audio: { icon: Mic, noun: '语音' },
  file: { icon: File, noun: '文件' },
};

const PICTURE_NOUNS: Partial<Record<TranscriptAttachment['kind'], string>> = {
  sticker: '表情',
  gif: '动图',
  card: '卡片',
};

export function nounOf(kind: TranscriptAttachment['kind']): string {
  return FILE_FORMS[kind]?.noun ?? PICTURE_NOUNS[kind] ?? '图片';
}

const PICTURES = new Set<TranscriptAttachment['kind']>(['image', 'gif', 'sticker']);

/** Shows as itself, without a bubble around it. */
export function isVisual({ kind, contentId, available }: TranscriptAttachment): boolean {
  return contentId !== null && available && (PICTURES.has(kind) || kind === 'video');
}

function OwnAttachment({ attachment }: { attachment: TranscriptAttachment }) {
  const { kind, contentId, available, text, url } = attachment;
  if (kind === 'card') {
    const card = cardOf(text ?? '');
    const target = url ?? card.url;
    return (
      <a
        href={target}
        target="_blank"
        rel="noreferrer"
        className="flex items-start gap-2 hover:underline"
      >
        <Link2
          className="w-3.5 h-3.5 mt-[3px] shrink-0 text-[var(--color-graphite)]"
          strokeWidth={1.5}
          aria-hidden="true"
        />
        <span className="min-w-0">
          <span className="block font-medium [overflow-wrap:anywhere]">
            {card.title || '链接卡片'}
          </span>
          {target && (
            <span className="block text-[12px] text-[var(--color-graphite)] truncate">
              {target}
            </span>
          )}
        </span>
      </a>
    );
  }
  if (isVisual(attachment) && contentId) {
    return (
      <MediaThumb
        contentId={contentId}
        video={kind === 'video'}
        noun={nounOf(kind)}
        text={text ?? ''}
        small={kind === 'sticker'}
      />
    );
  }
  const Icon = FILE_FORMS[kind]?.icon ?? File;
  const label = (
    <>
      <Icon
        className="w-3.5 h-3.5 shrink-0 text-[var(--color-graphite)]"
        strokeWidth={1.5}
        aria-hidden="true"
      />
      <span className="font-medium shrink-0">{nounOf(kind)}</span>
      {text && <span className="min-w-0 truncate text-[var(--color-graphite)]">{text}</span>}
      {!available && <span className="shrink-0 text-[var(--color-faint)]">文件已清理</span>}
    </>
  );
  const row = 'flex items-center gap-2 min-w-0';
  return contentId && available ? (
    <a
      href={`/api/media/${contentId}/file`}
      target="_blank"
      rel="noreferrer"
      className={`${row} hover:underline`}
    >
      {label}
    </a>
  ) : (
    <div className={row}>{label}</div>
  );
}

export const BUBBLES = 'flex flex-col items-start gap-1.5 max-w-[min(100%,720px)]';

/** What a message of hers says and shows; `waits` for one the chat has not got yet. */
export function Sent({
  message,
  waits = false,
}: {
  message: Pick<TranscriptOwnMessage, 'text' | 'quote' | 'attachments'>;
  waits?: boolean;
}) {
  const { text, quote, attachments } = message;
  const visuals = attachments.filter(isVisual);
  const others = attachments.filter((a) => !isVisual(a));
  const words = text.trim() !== '';
  return (
    <>
      {(quote || words || others.length > 0) && (
        <div
          className={`max-w-full space-y-1.5 px-3.5 py-2 rounded-[var(--radius-overlay)] ${
            waits ? 'bg-[var(--color-inset)]' : 'bg-[var(--color-paper)] shadow-raised'
          }`}
        >
          {quote && (
            <QuoteLine messageId={quote.messageId} author={quote.authorName} text={quote.text} />
          )}
          {words && (
            <p className="text-[14px] leading-[22px] whitespace-pre-wrap [overflow-wrap:anywhere]">
              <LinkedText text={text} />
            </p>
          )}
          {others.map((a, i) => (
            <OwnAttachment key={`${i}-${a.kind}`} attachment={a} />
          ))}
        </div>
      )}
      {visuals.map((a) => (
        <OwnAttachment key={a.contentId} attachment={a} />
      ))}
    </>
  );
}

/** A message of hers as it arrived in the QQ chat; one taken back folds into a line. */
export function OwnMessage({
  message,
  reveal,
}: {
  message: TranscriptOwnMessage;
  reveal: Reveal | null;
}) {
  const id = `m${message.seq}`;
  const facts = `${id} · ${formatClock(message.at)}`;
  if (message.recalled) {
    return (
      <StepRow icon={Undo2} title="已撤回消息" aside={facts} reveal={reveal}>
        <div data-message={id} className={`${BUBBLES} rounded-[var(--radius-chip)] outline-none`}>
          <Sent message={message} />
        </div>
      </StepRow>
    );
  }
  return (
    <div
      data-message={id}
      className="flex items-start gap-2.5 rounded-[var(--radius-chip)] outline-none"
    >
      <span className="flex pt-1.5">
        <SelfAvatar size={24} />
      </span>
      <div className="flex-1 min-w-0 space-y-1">
        <div className={BUBBLES}>
          <Sent message={message} />
        </div>
        <p className="text-[12px] leading-[18px] tabular-nums text-[var(--color-faint)]">{facts}</p>
      </div>
    </div>
  );
}
