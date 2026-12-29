import {
  LIVE_ITEMS,
  type TranscriptItem,
  type TranscriptLive,
  type TranscriptStep,
} from '@eku-pi/shared';
import { useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useState } from 'react';
import { type Reveal, useOnReveal } from './jump.js';

/** A lost connection is tried again after this long. */
const RETRY_MS = 3000;
/** What was the newest stays open this long, so that its end can be read. */
const FOLD_AFTER_MS = 900;

/** Puts items with a known key in their place and new ones behind. */
function withItems(
  items: readonly TranscriptItem[],
  newer: readonly TranscriptItem[],
): TranscriptItem[] {
  const byKey = new Map([...items, ...newer].map((item) => [item.key, item]));
  return [...byKey.values()];
}

/**
 * What an open chat shows after an update; only the first one has every part. It keeps the items
 * that updates still cover, as the loaded pages have the ones before them.
 */
export function updated(
  before: TranscriptLive | null,
  update: Partial<TranscriptLive>,
): TranscriptLive {
  const all = { ...before, ...update } as TranscriptLive;
  return {
    ...all,
    items: update.items
      ? withItems(before?.items ?? [], update.items).slice(-LIVE_ITEMS)
      : all.items,
    media: update.media ? { ...before?.media, ...update.media } : all.media,
  };
}

/** The loaded items as they are now, with what the model is writing at the end of the last one. */
export function joinLive(
  loaded: readonly TranscriptItem[],
  { items, writing }: Pick<TranscriptLive, 'items' | 'writing'>,
): TranscriptItem[] {
  const joined = withItems(loaded, items);
  const last = joined[joined.length - 1];
  if (last && writing.length > 0) {
    joined[joined.length - 1] = { ...last, steps: [...last.steps, ...writing] };
  }
  return joined;
}

/** What goes into a request, as opposed to what came of it. */
const INPUT_KINDS = new Set<TranscriptStep['kind']>([
  'input',
  'note',
  'system',
  'model',
  'thinking_level',
  'compaction',
]);

/** The end of the shown chat, by step ids. */
export interface ChatEnd {
  /** The last thing that went in, and the last that came out; null where something follows. */
  input: string | null;
  output: string | null;
  /** The step the model is writing. */
  writing: string | null;
  /** A message waits for the owner's word. */
  asking: boolean;
  /** The view keeps to the end. Someone who scrolled up may be reading what would fold. */
  following: boolean;
}

export function newestSteps(items: readonly TranscriptItem[]): Pick<ChatEnd, 'input' | 'output'> {
  let input: string | null = null;
  let output: string | null = null;
  for (const { steps } of items.toReversed()) {
    for (const step of steps.toReversed()) {
      if (INPUT_KINDS.has(step.kind)) input ??= step.id;
      else output ??= step.id;
      if (input !== null && output !== null) return { input, output };
    }
  }
  return { input, output };
}

export const ChatEndContext = createContext<ChatEnd>({
  input: null,
  output: null,
  writing: null,
  asking: false,
  following: true,
});

/** Tells what comes in while the owner looks from what was loaded. */
export interface Arrivals {
  isNew: (stepId: string) => boolean;
  /** Whether the update being drawn takes in messages that waited at the end. */
  takesIn: () => boolean;
  /** Whether a height may take its time. Otherwise it would move what the reader looks at. */
  eases: () => boolean;
  /** Whether what is still to grow may be cut off; not while messages come in from below. */
  clips: () => boolean;
}

export const ArrivalsContext = createContext<Arrivals>({
  isNew: () => false,
  takesIn: () => false,
  eases: () => false,
  clips: () => true,
});

/** Whether one of the steps is the last that went in or came out. */
export function useIsNewest(steps: readonly TranscriptStep[]): boolean {
  const { input, output } = useContext(ChatEndContext);
  return steps.some((s) => s.id === input || s.id === output);
}

/**
 * Whether a folded part is open: as the reader last put it, else while it is the newest. A jump to
 * a message inside opens it.
 */
export function useFold(
  newest: boolean,
  reveal: Reveal | null = null,
): [open: boolean, toggle: () => void] {
  const { following } = useContext(ChatEndContext);
  const [chosen, setChosen] = useState<boolean>();
  useOnReveal(reveal, () => setChosen(true));
  const [held, setHeld] = useState(newest);
  if (newest && !held) setHeld(true);
  const folds = held && !newest && following;
  useEffect(() => {
    if (!folds) return;
    const timer = setTimeout(() => setHeld(false), FOLD_AFTER_MS);
    return () => clearTimeout(timer);
  }, [folds]);
  const open = chosen ?? held;
  return [open, () => setChosen(!open)];
}

/** The end of a chat as it goes on; null while there is no connection. */
export function useLive(entityId: string | undefined): TranscriptLive | null {
  const qc = useQueryClient();
  const [state, setState] = useState<{ entityId: string; live: TranscriptLive | null }>();
  useEffect(() => {
    if (entityId === undefined) return;
    let live: TranscriptLive | null = null;
    /** Turns may have come and gone without a connection. */
    let missed = false;
    let source: EventSource;
    let timer: ReturnType<typeof setTimeout>;
    const connect = () => {
      source = new EventSource(`/api/transcript/live?${new URLSearchParams({ entityId })}`);
      source.onmessage = (event: MessageEvent<string>) => {
        const update = JSON.parse(event.data) as Partial<TranscriptLive>;
        const ended = live?.running === true && update.running === false;
        const switched = live !== null && update.running !== undefined;
        live = updated(live, update);
        setState({ entityId, live });
        // The loaded pages take over the turn, which may have changed older ones as well.
        if (ended || missed) void qc.invalidateQueries({ queryKey: ['transcript'] });
        if (switched) void qc.invalidateQueries({ queryKey: ['transcript-conversations'] });
        missed = false;
      };
      source.onerror = () => {
        source.close();
        // The loaded pages have to do without what came in live.
        if (live) void qc.invalidateQueries({ queryKey: ['transcript'] });
        live = null;
        missed = true;
        setState({ entityId, live });
        timer = setTimeout(connect, RETRY_MS);
      };
    };
    connect();
    return () => {
      clearTimeout(timer);
      source.close();
    };
  }, [qc, entityId]);
  return state?.entityId === entityId ? (state?.live ?? null) : null;
}
