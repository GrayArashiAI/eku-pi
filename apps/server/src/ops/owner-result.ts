/** A message she wants to send to the chat, for the owner's yes or no. */
export interface Draft {
  id: string;
  quote: string | null;
  text: string;
}

/** What became of a 后台消息. */
export interface OwnerResult {
  id: string;
  /**
   * queued: waits for its turn; running: she is at it; asking: the `draft` waits for a yes or no;
   * done; failed: `error` says why.
   */
  status: 'queued' | 'running' | 'asking' | 'done' | 'failed';
  draft: Draft | null;
  /** What she answered the owner; nobody in the chat sees it. */
  reply: string;
  /** What she sent to the chat and did not take back. */
  sent: string[];
  /** What she was told when her last send did not go out; null once the turn has sent anything. */
  refusal: string | null;
  error: string | null;
  /** The turn that took the message, once it has ended. */
  turnId: string | null;
}

export function isPending({ status }: OwnerResult): boolean {
  return status === 'queued' || status === 'running';
}
