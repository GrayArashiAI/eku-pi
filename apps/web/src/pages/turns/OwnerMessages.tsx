import type { OwnerMessage } from '@eku-pi/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowUp } from 'lucide-react';
import { type KeyboardEvent, useState } from 'react';
import { apiFetch } from '../../api/client.js';
import { Button } from '../../components/ui/button.js';
import { Textarea } from '../../components/ui/input.js';
import { InlineBanner, StatusDot } from '../../components/ui/status.js';
import { formatClock } from '../format.js';
import { MessageBody } from './ChatMessages.js';

/** What is typed but not sent, by entity; it outlives a look at another chat or page. */
const drafts = new Map<string, string>();

/** An open connection brings the chat itself up to date, and shows what comes in as it comes. */
function useRefresh(live: boolean) {
  const qc = useQueryClient();
  return () => {
    if (!live) void qc.invalidateQueries({ queryKey: ['transcript'] });
    void qc.invalidateQueries({ queryKey: ['transcript-conversations'] });
  };
}

function send(entityId: string, text: string): Promise<OwnerMessage> {
  return apiFetch(`/api/entities/${entityId}/owner-messages`, {
    method: 'POST',
    body: JSON.stringify({ text }),
  });
}

function remove(entityId: string, id: string): Promise<unknown> {
  return apiFetch(`/api/entities/${entityId}/owner-messages/${id}`, { method: 'DELETE' });
}

/** A message of the owner's that no turn shows yet, where its turn will stand. */
export function PendingOwnerMessage({
  entityId,
  message,
  live,
}: {
  entityId: string;
  message: OwnerMessage;
  live: boolean;
}) {
  const refresh = useRefresh(live);
  const removal = useMutation({
    mutationFn: () => remove(entityId, message.id),
    onSettled: refresh,
  });
  const resend = useMutation({
    mutationFn: async () => {
      // In this order a refused message stays where it is.
      await send(entityId, message.text);
      await remove(entityId, message.id);
    },
    onSettled: refresh,
  });
  const busy = removal.isPending || resend.isPending;
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="w-full max-w-[760px] rounded-[var(--radius-overlay)] bg-[var(--color-inset)] px-3.5 py-2.5">
        <MessageBody parts={[{ type: 'text', text: message.text }]} large />
      </div>
      <div className="flex flex-wrap items-center justify-end gap-x-2 text-[12px] leading-6 tabular-nums text-[var(--color-faint)]">
        {message.status === 'failed' && (
          <>
            <StatusDot tone="destructive" label="发送失败" />
            <span className="text-[var(--color-graphite)]">
              {resend.error?.message ?? message.error}
            </span>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => resend.mutate()}>
              重新发送
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => removal.mutate()}>
              删除
            </Button>
          </>
        )}
        {message.status === 'queued' && (
          <>
            <span>排队中 · {formatClock(message.at)}</span>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => removal.mutate()}>
              取消
            </Button>
          </>
        )}
        {message.status === 'running' && <span>{formatClock(message.at)}</span>}
      </div>
    </div>
  );
}

/** Where the owner writes to her; nothing of it reaches the chat. */
export function Composer({
  entityId,
  botName,
  isDm,
  enabled,
  live,
  onSent,
}: {
  entityId: string;
  botName: string;
  isDm: boolean;
  enabled: boolean;
  /** Whether the connection to the open chat stands. */
  live: boolean;
  onSent: () => void;
}) {
  const refresh = useRefresh(live);
  const [text, setText] = useState(drafts.get(entityId) ?? '');
  const write = (next: string) => {
    drafts.set(entityId, next);
    setText(next);
  };
  const sending = useMutation({
    mutationFn: (body: string) => send(entityId, body),
    onSuccess: () => {
      write('');
      refresh();
      onSent();
    },
  });
  const ready = enabled && !sending.isPending && text.trim() !== '';
  const submit = () => {
    if (ready) sending.mutate(text.trim());
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
    // A touch keyboard has no other way to start a new line.
    if (matchMedia('(pointer: coarse)').matches) return;
    e.preventDefault();
    submit();
  };
  const hint = matchMedia('(pointer: coarse)').matches ? undefined : 'Shift+Enter 换行';
  return (
    // The gutter of the transcript's scrollbar, so that both columns line up.
    <div className="shrink-0 overflow-hidden [scrollbar-gutter:stable]">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="w-full max-w-[1080px] mx-auto px-5 md:px-8 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))] space-y-2"
      >
        {sending.isError && (
          <InlineBanner tone="destructive" title="发送失败" detail={sending.error.message} />
        )}
        <div className="relative">
          <Textarea
            rows={1}
            value={text}
            disabled={!enabled}
            aria-label={`在后台跟${botName}说话，${isDm ? '对方' : '群里'}看不到`}
            placeholder={enabled ? hint : '这个聊天已停用'}
            onChange={(e) => write(e.target.value)}
            onKeyDown={onKeyDown}
            className="block resize-none [field-sizing:content] max-h-48 !rounded-[var(--radius-overlay)] !pl-3.5 !pr-12 !py-2.5 leading-5"
          />
          <Button
            type="submit"
            size="icon"
            variant="primary"
            aria-label="发送"
            title="发送"
            disabled={!ready}
            className="absolute right-1.5 bottom-1.5 pointer-coarse:right-0.5 pointer-coarse:bottom-0.5"
          >
            <ArrowUp className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
          </Button>
        </div>
      </form>
    </div>
  );
}
