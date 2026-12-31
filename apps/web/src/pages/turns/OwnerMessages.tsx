import type { OwnerMessage } from '@eku-pi/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../../api/client.js';
import { Button } from '../../components/ui/button.js';
import { StatusDot } from '../../components/ui/status.js';
import { formatClock } from '../format.js';
import { postOwnerMessage } from './draft.js';
import { OwnerText } from './OwnerText.js';

/** An open connection brings the chat itself up to date, and shows what comes in as it comes. */
export function useRefresh(live: boolean) {
  const qc = useQueryClient();
  return () => {
    if (!live) void qc.invalidateQueries({ queryKey: ['transcript'] });
    void qc.invalidateQueries({ queryKey: ['transcript-conversations'] });
  };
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
      await postOwnerMessage(entityId, { text: message.text });
      await remove(entityId, message.id);
    },
    onSettled: refresh,
  });
  const busy = removal.isPending || resend.isPending;
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="w-full max-w-[760px] rounded-[var(--radius-overlay)] bg-[var(--color-inset)] px-3.5 py-2.5">
        <OwnerText text={message.text} files={message.files} />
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
