import type {
  AnswerSetting,
  JudgedMessage,
  ThresholdChangesResponse,
  ThresholdEstimatesResponse,
  ThresholdMessageResponse,
  ThresholdSetting,
} from '@eku-pi/shared';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { type ReactNode, useEffect, useId, useState } from 'react';
import { apiFetch } from '../../api/client.js';
import type { EntityRow, PersonaRow } from '../../api/responses.js';
import { Fold } from '../../components/fold.js';
import { formatShortDateTime } from '../format.js';
import { answerText, type JudgmentKey, timesText } from './judgment-fields.js';
import { ParamRow } from './ParamRows.js';
import { editedNumber, type ParamSource, shownNumber } from './params.js';

/** As it is saved, which is what the recorded scores are counted with; null for a new one. */
type Saved = Pick<PersonaRow, 'id' | 'judgmentConfig'> | null;

/** The slider has stopped for this long before its messages are looked up. */
const SETTLE_MS = 250;
/** Messages listed before the rest is asked for. */
const LISTED_FIRST = 4;
/** The recorded scores change slowly. */
const STALE_MS = 60_000;

function useSettled(value: number): number {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return settled;
}

/** A threshold with how often it lets something through. */
export function ThresholdRow({
  source,
  name,
  persona,
  detail,
  children,
}: {
  source: ParamSource<JudgmentKey>;
  name: ThresholdSetting;
  persona: Saved;
  /** Behind the count. */
  detail?: ReactNode;
  /** Under the row, as wide as it is. */
  children?: ReactNode;
}) {
  const estimates = useQuery({
    queryKey: ['threshold-estimates', persona?.id, persona?.judgmentConfig],
    queryFn: () =>
      apiFetch<ThresholdEstimatesResponse>(`/api/judgment/estimates?personaId=${persona?.id}`),
    enabled: persona !== null,
    staleTime: STALE_MS,
    placeholderData: keepPreviousData,
  }).data;
  const days = estimates?.days[name] ?? null;
  const times =
    estimates &&
    days !== null &&
    timesText(
      estimates.counts[name],
      days,
      shownNumber(source.currentOf(name)),
      editedNumber(source, name),
    );
  return (
    <ParamRow
      source={source}
      name={name}
      detail={
        (times || detail) && (
          <p className="tabular-nums">
            <span aria-live="polite">{times}</span>
            {times && detail && ' · '}
            {detail}
          </p>
        )
      }
    >
      {children}
    </ParamRow>
  );
}

/** A message of a chat, with what the character said to it. */
function JudgedLines({ message }: { message: JudgedMessage }) {
  const entities = useQuery({
    queryKey: ['entities'],
    queryFn: () => apiFetch<{ entities: EntityRow[] }>('/api/entities'),
  }).data?.entities;
  const chat = entities?.find((e) => e.id === message.entityId)?.targetLabel;
  const at = formatShortDateTime(message.at);
  return (
    <div className="flex flex-col sm:flex-row sm:justify-between gap-x-6 text-[13px] leading-5 text-[var(--color-graphite)]">
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <p className="line-clamp-3">
          {message.author}：<span className="text-[var(--color-ink)]">{message.text}</span>
        </p>
        {message.reply !== null && <p className="line-clamp-3">角色：{message.reply}</p>}
      </div>
      <p className="shrink-0 text-[12px] tabular-nums text-[var(--color-faint)]">
        {[chat, at].filter(Boolean).join(' · ')}
      </p>
    </div>
  );
}

/** The message whose reason led here, and what becomes of it where the slider stands. */
function PickedMessage({
  persona,
  setting,
  messageId,
  threshold,
  isEdited,
}: {
  persona: NonNullable<Saved>;
  setting: AnswerSetting;
  messageId: string;
  threshold: number;
  isEdited: boolean;
}) {
  const q = useQuery({
    queryKey: ['threshold-message', persona.id, persona.judgmentConfig, setting, messageId],
    queryFn: () =>
      apiFetch<ThresholdMessageResponse>(
        `/api/judgment/message?${new URLSearchParams({ personaId: persona.id, setting, messageId })}`,
      ),
    staleTime: STALE_MS,
    placeholderData: keepPreviousData,
  });
  if (!q.data) {
    return q.isError ? (
      <p className="py-2.5 text-[13px] text-[var(--color-graphite)]">{q.error.message}</p>
    ) : null;
  }
  return (
    <div className="py-2.5 space-y-0.5">
      <p aria-live="polite" className="text-[13px] leading-5 font-medium">
        这条消息{answerText(q.data.highest, threshold, isEdited)}
      </p>
      <JudgedLines message={q.data.message} />
    </div>
  );
}

function ChangedMessages({ changes: { total, messages } }: { changes: ThresholdChangesResponse }) {
  const [all, setAll] = useState(false);
  const shown = all ? messages : messages.slice(0, LISTED_FIRST);
  const hidden = messages.length - shown.length;
  const older = total - messages.length;
  return (
    <ul className="divide-y divide-[var(--color-hairline)]">
      {shown.map((m) => (
        <li key={m.id} className="py-2.5">
          <JudgedLines message={m} />
        </li>
      ))}
      {hidden > 0 && (
        <li className="py-2.5">
          <button
            type="button"
            onClick={() => setAll(true)}
            className="text-[13px] text-[var(--color-ink)] underline underline-offset-2 decoration-[var(--color-input-edge)] hover:decoration-[var(--color-ink)] cursor-pointer"
          >
            再看 {hidden} 条
          </button>
        </li>
      )}
      {hidden === 0 && older > 0 && (
        <li className="py-2.5 text-[13px] text-[var(--color-graphite)]">
          更早的 {older} 条没有列出
        </li>
      )}
    </ul>
  );
}

/** One of the thresholds that decide whom she answers: moving it shows the messages it changes. */
export function AnswerRow({
  source,
  name,
  persona,
  messageId,
}: {
  source: ParamSource<JudgmentKey>;
  name: AnswerSetting;
  persona: Saved;
  /** A message to show with it. */
  messageId: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const saved = shownNumber(source.currentOf(name));
  const value = editedNumber(source, name);
  const to = useSettled(value);
  const { data } = useQuery({
    queryKey: ['threshold-changes', persona?.id, persona?.judgmentConfig, name, to],
    queryFn: async () => {
      const query = new URLSearchParams({
        personaId: persona?.id ?? '',
        setting: name,
        to: String(to),
      });
      return {
        less: to > saved,
        ...(await apiFetch<ThresholdChangesResponse>(`/api/judgment/changes?${query}`)),
      };
    },
    enabled: persona !== null && to !== saved,
    staleTime: STALE_MS,
    placeholderData: keepPreviousData,
  });
  // What is kept while the slider moves holds only for the side it was moved to.
  const isCurrent = value !== saved && data?.less === value > saved;
  const changes = isCurrent && data.total > 0 ? data : null;
  return (
    <ThresholdRow
      source={source}
      name={name}
      persona={persona}
      detail={
        changes && (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={open ? listId : undefined}
            onClick={() => setOpen(!open)}
            className="inline-flex items-center gap-0.5 pointer-coarse:py-2 text-[var(--color-ink)] cursor-pointer"
          >
            {changes.less ? '少说' : '多说'}的 {changes.total} 条
            <ChevronRight
              className={`w-3 h-3 transition-[rotate] motion-reduce:transition-none duration-100 ${open ? 'rotate-90' : ''}`}
              strokeWidth={1.75}
              aria-hidden="true"
            />
          </button>
        )
      }
    >
      {persona && messageId !== undefined && (
        <div className="border-t border-[var(--color-hairline)]">
          <PickedMessage
            persona={persona}
            setting={name}
            messageId={messageId}
            threshold={value}
            isEdited={value !== saved}
          />
        </div>
      )}
      {changes && (
        <Fold open={open} id={listId} className="border-t border-[var(--color-hairline)]">
          <ChangedMessages changes={changes} />
        </Fold>
      )}
    </ThresholdRow>
  );
}
