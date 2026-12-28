import { showsMessage, type TranscriptItem, type TranscriptStep } from '@eku-pi/shared';
import { createContext, useContext, useState } from 'react';

/** Stands for an item and its step where the messages in the queue are meant. */
export const QUEUE = 'queue';

/** The message a jump goes to; every jump is an object of its own. */
export interface Reveal {
  itemKey: string;
  stepId: string;
  messageId: string;
}

export interface Jumps {
  /** The last jump; what is folded over its message opens. */
  reveal: Reveal | null;
  /** Brings the message into view that `from` quotes; false when no turn shows it. */
  jump: ((messageId: string, from: Element) => Promise<boolean>) | null;
}

/** Without a transcript around it, a quote leads nowhere. */
export const JumpContext = createContext<Jumps>({ reveal: null, jump: null });

/** The last place among the items that shows the message. */
export function placeOf(items: readonly TranscriptItem[], messageId: string): Reveal | null {
  for (const item of items.toReversed()) {
    const step = item.steps.findLast((s) => showsMessage(s, messageId));
    if (step) return { itemKey: item.key, stepId: step.id, messageId };
  }
  return null;
}

/** The last jump, when it goes into one of the steps. */
export function useRevealIn(steps: readonly TranscriptStep[]): Reveal | null {
  const { reveal } = useContext(JumpContext);
  return reveal && steps.some((s) => s.id === reveal.stepId) ? reveal : null;
}

/** Calls `open` once for each jump, while rendering, so that it sets only its component's state. */
export function useOnReveal(reveal: Reveal | null, open: () => void): void {
  const [last, setLast] = useState<Reveal | null>(null);
  if (reveal === last) return;
  setLast(reveal);
  if (reveal) open();
}
