import type { SendApproval } from '@eku-pi/shared';
import { useMutation } from '@tanstack/react-query';
import { apiFetch } from '../../api/client.js';
import { SelfAvatar } from '../../components/Avatar.js';
import { Button } from '../../components/ui/button.js';
import { Arrival } from './motion.js';
import { useRefresh } from './OwnerMessages.js';
import { BUBBLES, Sent } from './OwnMessage.js';

/** A message that goes to the chat only if the owner says so, where it will stand then. */
export function SendApprovalBlock({
  entityId,
  approval,
  live,
}: {
  entityId: string;
  approval: SendApproval;
  live: boolean;
}) {
  const refresh = useRefresh(live);
  const answer = useMutation({
    mutationFn: (approved: boolean) =>
      apiFetch(`/api/entities/${entityId}/send-approvals/${approval.id}`, {
        method: 'POST',
        body: JSON.stringify({ approved }),
      }),
    onSettled: refresh,
  });
  // Once answered it stays as it is until the page hears that it no longer waits.
  const busy = answer.isPending || answer.isSuccess;
  return (
    <Arrival stepId={approval.id}>
      <div className="flex items-start gap-2.5">
        <span className="flex pt-1.5">
          <SelfAvatar size={24} />
        </span>
        <div className="flex-1 min-w-0 space-y-2">
          <div className={BUBBLES}>
            <Sent message={approval} waits />
          </div>
          <fieldset className="flex flex-wrap items-center gap-2">
            <legend className="float-left mr-1 text-[13px] leading-7 pointer-coarse:leading-9">
              要发到聊天里吗？
            </legend>
            <Button disabled={busy} onClick={() => answer.mutate(false)}>
              不发
            </Button>
            <Button variant="primary" disabled={busy} onClick={() => answer.mutate(true)}>
              发送
            </Button>
          </fieldset>
          {answer.isError && (
            <p className="text-[12px] leading-5 text-[var(--color-destructive-fg)]">
              {answer.error.message}
            </p>
          )}
        </div>
      </div>
    </Arrival>
  );
}
