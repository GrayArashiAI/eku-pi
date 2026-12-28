/** A text that comes in lumps, shown at an even speed. */
export interface Pace {
  /** Characters shown; the fraction counts towards the next one. */
  shown: number;
  /** Characters a second. */
  speed: number;
}

/** What is shown stays about this far behind while more is coming, so that it does not run dry. */
const LAG_MS = 600;
const MAX_LAG_MS = 2000;
/** The rest of a finished text appears sooner. */
const END_LAG_MS = 250;
/** How fast the speed follows a change of the rest. */
const SPEED_EASE_MS = 150;
/** Characters a second, so that the last ones do not crawl. */
const MIN_SPEED = 20;

/** The value after a while on its way to a target, fast at first; frames of any length add up. */
function approach(from: number, to: number, elapsedMs: number, easeMs: number): number {
  return to + (from - to) * Math.exp(-elapsedMs / easeMs);
}

/** Settles most of the way within 0.3 seconds. */
const SPRING_RATE = 16;

/**
 * One frame of the way to a target, `offset` away. It sets off gently, takes a new target along
 * without a jolt, and does not go past it.
 */
export function spring(
  { offset, speed }: { offset: number; speed: number },
  elapsedMs: number,
): { offset: number; speed: number } {
  const t = elapsedMs / 1000;
  const push = speed + SPRING_RATE * offset;
  const rest = Math.exp(-SPRING_RATE * t);
  return { offset: (offset + push * t) * rest, speed: (speed - SPRING_RATE * push * t) * rest };
}

/** Without a lag the rest shows at once. */
export function advance(
  { shown, speed }: Pace,
  length: number,
  elapsedMs: number,
  lagMs: number,
): Pace {
  const rest = length - shown;
  if (rest <= 0 || lagMs === 0) return { shown: length, speed: 0 };
  const wanted = Math.max(MIN_SPEED, (rest * 1000) / lagMs);
  const next = approach(speed, wanted, elapsedMs, SPEED_EASE_MS);
  return { shown: Math.min(length, shown + (next * elapsedMs) / 1000), speed: next };
}

/** How far to stay behind; a model that writes in rare, large lumps needs more. */
export function lagFor(sinceLastLumpMs: number, writing: boolean): number {
  if (!writing) return END_LAG_MS;
  return Math.min(MAX_LAG_MS, Math.max(LAG_MS, sinceLastLumpMs * 1.25));
}

const graphemes = new Intl.Segmenter();

/** The nearest place from `at` on that does not split a character such as an emoji. */
export function cutAt(text: string, at: number): number {
  if (at >= text.length) return text.length;
  const part = graphemes.segment(text).containing(at);
  return !part || part.index === at ? at : part.index + part.segment.length;
}

/** As long as `.animate-text-enter` in theme.css. */
const TEXT_FADE_MS = 320;

/** The part of a text that has come in, and where its newest pieces begin. */
export interface Flow {
  shown: number;
  fading: ReadonlyArray<{ from: number; at: number }>;
}

/** Shows a text up to about `upTo`; what was not there yet becomes a piece that fades in. */
export function flowOn(
  { shown: before, fading }: Flow,
  text: string,
  upTo: number,
  now: number,
): Flow {
  const shown = Math.max(Math.min(before, text.length), cutAt(text, Math.floor(upTo)));
  const left = fading.filter((f) => f.from < shown && now - f.at < TEXT_FADE_MS);
  if (shown > before) left.push({ from: before, at: now });
  return { shown, fading: left };
}
