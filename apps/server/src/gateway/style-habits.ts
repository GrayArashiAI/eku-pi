/**
 * What the turn note says about her recent messages: an opening or an ending she has used too
 * often, and whether they have run long. She copies her own messages more closely than any rule,
 * so a habit grows from one turn to the next unless the turn names it.
 */
export interface StyleHabits {
  /** Openings used at least `repeats` times in the window, most used first. */
  openings: string[];
  endings: string[];
  /** The median length of the window is past `longChars`. */
  long: boolean;
}

export interface StyleHabitConfig {
  /** How many of her last messages are read. */
  window: number;
  /** An opening or ending used this many times in the window is named; 0 names none. */
  repeats: number;
  /** A median length past this many characters is called long; 0 never is. */
  longChars: number;
}

/**
 * The first or last character of a text, and the run of it there: 「诶诶」 and 「诶」 open the same
 * way, 「www」 and 「w」 end the same way.
 */
function edge(chars: readonly string[], from: 'start' | 'end'): { key: string; run: number } {
  const at = from === 'start' ? 0 : chars.length - 1;
  const step = from === 'start' ? 1 : -1;
  const key = chars[at] as string;
  let run = 0;
  for (let i = at; i >= 0 && i < chars.length && chars[i] === key; i += step) run += 1;
  return { key, run };
}

/** The keys used at least `repeats` times, each shown in its most common run, up to two. */
function repeated(
  edges: readonly { key: string; run: number }[],
  repeats: number,
  order: ReadonlyMap<string, number>,
): string[] {
  const byKey = new Map<string, number[]>();
  for (const e of edges) byKey.set(e.key, [...(byKey.get(e.key) ?? []), Math.min(2, e.run)]);
  return [...byKey.entries()]
    .filter(([, runs]) => runs.length >= repeats)
    .sort((a, b) => b[1].length - a[1].length || (order.get(b[0]) ?? 0) - (order.get(a[0]) ?? 0))
    .map(([key, runs]) => {
      const twos = runs.filter((r) => r === 2).length;
      return twos * 2 > runs.length ? key + key : key;
    });
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/**
 * Her habits in `texts`, her last messages oldest first, of which the last `window` are read.
 * The length is judged once half the window is there. Null when there is nothing to name.
 */
export function styleHabits(texts: readonly string[], c: StyleHabitConfig): StyleHabits | null {
  if (!Number.isInteger(c.window) || c.window < 1) throw new Error('window must be at least 1');
  if (!Number.isInteger(c.repeats) || c.repeats < 0) throw new Error('repeats must be at least 0');
  if (!Number.isInteger(c.longChars) || c.longChars < 0) {
    throw new Error('longChars must be at least 0');
  }
  const recent = texts
    .slice(-c.window)
    .map((t) => Array.from(t.trim()))
    .filter((chars) => chars.length > 0);
  // Ties go to the habit used last.
  const lastStart = new Map<string, number>();
  const lastEnd = new Map<string, number>();
  const starts: { key: string; run: number }[] = [];
  const ends: { key: string; run: number }[] = [];
  recent.forEach((chars, i) => {
    const s = edge(chars, 'start');
    const e = edge(chars, 'end');
    starts.push(s);
    ends.push(e);
    lastStart.set(s.key, i);
    lastEnd.set(e.key, i);
  });
  const openings = c.repeats > 0 ? repeated(starts, c.repeats, lastStart) : [];
  const endings = c.repeats > 0 ? repeated(ends, c.repeats, lastEnd) : [];
  const long =
    c.longChars > 0 &&
    recent.length >= Math.ceil(c.window / 2) &&
    median(recent.map((chars) => chars.length)) > c.longChars;
  if (openings.length === 0 && endings.length === 0 && !long) return null;
  return { openings, endings, long };
}

const HABITS_TAG = '【少用】';
const LONG_TAG = '【偏长】';

/** The note lines of `habits`: the openings and endings, then the length. */
export function styleHabitLines(habits: StyleHabits): string[] {
  const lines: string[] = [];
  const parts: string[] = [];
  if (habits.openings.length > 0) {
    parts.push(`开头${habits.openings.map((h) => `「${h}」`).join('')}`);
  }
  if (habits.endings.length > 0) {
    parts.push(`结尾${habits.endings.map((h) => `「${h}」`).join('')}`);
  }
  if (parts.length > 0) lines.push(`${HABITS_TAG}${parts.join('，')}`);
  if (habits.long) lines.push(LONG_TAG);
  return lines;
}

/** The system prompt lines that say what the habit tags mean. */
export function styleHabitPromptLines(c: { repeats: boolean; long: boolean }): string[] {
  const lines: string[] = [];
  if (c.repeats) {
    lines.push(`- 附注里的${HABITS_TAG}是你最近的话里用得太多的开头和结尾，这一轮不用。`);
  }
  if (c.long) lines.push(`- 附注里的${LONG_TAG}表示你最近的话偏长，这一轮闲聊就说短的。`);
  return lines;
}
