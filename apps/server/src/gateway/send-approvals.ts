import { newId } from '../db/ids.js';
import type { NewMessageMedia } from '../db/messages.js';
import type { Clock, TimerHandle } from '../util/clock.js';

/** A message as send_message would send it. */
export interface SendDraft {
  text: string;
  /** messages.id of the message it quotes. */
  quotes: string | null;
  attachment: {
    kind: NewMessageMedia['kind'];
    contentId: string | null;
    text: string | null;
    url: string | null;
  } | null;
}

/** A send that waits for the owner's word. */
export interface PendingSend {
  id: string;
  /** Since when. */
  at: number;
  draft: SendDraft;
}

/**
 * expired: nobody answered in time and the chat needs a reply; superseded: the owner wrote
 * something else instead.
 */
export type SendDecision = 'approved' | 'refused' | 'expired' | 'superseded' | 'aborted';

/** Asks the owner about one send. */
export type ApproveSend = (draft: SendDraft, signal: AbortSignal) => Promise<SendDecision>;

interface Question {
  send: PendingSend;
  timer: TimerHandle;
  /** Its time is up, so it goes as soon as the chat needs a reply. */
  overdue: boolean;
  settle: (decision: SendDecision) => void;
}

/**
 * What she wants to say in a chat while she answers the owner in the web UI. It goes out once the
 * owner agrees. The turn waits meanwhile, and with it every reply the chat needs, so after a while
 * the first of those ends the wait with a no.
 */
export class SendApprovals {
  private readonly questions = new Map<string, Question>();

  constructor(
    private readonly deps: {
      clock: Clock;
      waitMs: () => number;
      /** Whether a reply waits for the entity's running turn to end. */
      isAwaited: (entityId: string) => boolean;
    },
  ) {}

  /** For the sends of one turn, which asks no more once a question has gone unanswered. */
  forTurn(entityId: string): ApproveSend {
    let over: SendDecision | null = null;
    return async (draft, signal) => {
      if (over !== null) return over;
      const decision = await this.ask(entityId, draft, signal);
      if (decision === 'expired' || decision === 'superseded') over = decision;
      return decision;
    };
  }

  get(entityId: string): PendingSend | null {
    return this.questions.get(entityId)?.send ?? null;
  }

  /** false when the question is settled already. */
  decide(entityId: string, id: string, approved: boolean): boolean {
    const question = this.questions.get(entityId);
    if (question?.send.id !== id) return false;
    question.settle(approved ? 'approved' : 'refused');
    return true;
  }

  isOverdue(entityId: string): boolean {
    return this.questions.get(entityId)?.overdue === true;
  }

  /** A reply waits for the turn from now on. */
  noteAwaited(entityId: string): void {
    const question = this.questions.get(entityId);
    if (question?.overdue) question.settle('expired');
  }

  supersede(entityId: string): void {
    this.questions.get(entityId)?.settle('superseded');
  }

  private ask(entityId: string, draft: SendDraft, signal: AbortSignal): Promise<SendDecision> {
    if (this.questions.has(entityId)) {
      throw new Error(`A send of entity ${entityId} waits for approval already`);
    }
    if (signal.aborted) return Promise.resolve('aborted');
    return new Promise((resolve) => {
      const onAbort = () => question.settle('aborted');
      const question: Question = {
        send: { id: newId('apv'), at: this.deps.clock.now(), draft },
        timer: this.deps.clock.setTimeout(() => {
          question.overdue = true;
          if (this.deps.isAwaited(entityId)) question.settle('expired');
        }, this.deps.waitMs()),
        overdue: false,
        settle: (decision) => {
          this.questions.delete(entityId);
          question.timer.cancel();
          signal.removeEventListener('abort', onAbort);
          resolve(decision);
        },
      };
      this.questions.set(entityId, question);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}
