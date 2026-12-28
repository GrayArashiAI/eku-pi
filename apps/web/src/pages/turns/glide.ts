import { spring } from './pace.js';

const FRAME_MS = 20;
const FRAMES = 25;
export const GLIDE_MS = FRAME_MS * FRAMES;
const LEAVE_MS = 200;

/** What an update may move, by name, and where it stands in the window. */
export interface Places {
  rects: ReadonlyMap<string, DOMRect>;
  /** The blocks at the end that wait for a request. */
  waiting: readonly HTMLElement[];
}

const itemName = (el: HTMLElement) => `item ${el.dataset.item}`;
const blockName = (el: HTMLElement) => `waiting ${el.dataset.waiting}`;
const messageName = (el: HTMLElement) => `message ${el.dataset.message}`;

function all(root: HTMLElement, selector: string): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(selector)];
}

const itemsIn = (content: HTMLElement) => all(content, '[data-item]:not([data-waiting])');

export function placesOf(content: HTMLElement): Places {
  const waiting = all(content, '[data-waiting]');
  const rects = new Map<string, DOMRect>();
  const note = (els: HTMLElement[], name: (el: HTMLElement) => string) => {
    for (const el of els) rects.set(name(el), el.getBoundingClientRect());
  };
  note(itemsIn(content), itemName);
  note(waiting, blockName);
  note(all(content, '[data-waiting] [data-message]'), messageName);
  return { rects, waiting };
}

const STILL = { offset: 0, speed: 0 };
/** The last slide of an element and how it set off. */
const slides = new WeakMap<Element, { from: typeof STILL; animation: Animation }>();

/**
 * Brings an element from where it stood to its place, with the motion of a height that grows in
 * `Eased`. A slide that still runs goes over into the new one without a jolt.
 */
function slide(el: Element, by: number): void {
  if (Math.abs(by) < 1) return;
  const last = slides.get(el);
  const { offset, speed } =
    last && last.animation.playState !== 'finished'
      ? spring(last.from, Number(last.animation.currentTime))
      : STILL;
  const from = { offset: offset + by, speed };
  const transform = Array.from(
    { length: FRAMES + 1 },
    (_, i) => `translateY(${i === FRAMES ? 0 : spring(from, i * FRAME_MS).offset}px)`,
  );
  // Only one at a time, and nothing but the transform, runs beside the work of the page.
  last?.animation.cancel();
  const animation = el.animate({ transform }, GLIDE_MS);
  // It would else stand for a frame before it sets off.
  animation.startTime = document.timeline.currentTime;
  slides.set(el, { from, animation });
}

/** Fades in what stands where something else has yet to move away. */
function showLate(el: Element): void {
  el.animate({ opacity: [0, 0, 1] }, 2 * LEAVE_MS);
}

/** Lets a block that is gone from the page fade over the one that has taken its messages. */
function leave(block: HTMLElement, over: HTMLElement, top: number): void {
  delete block.dataset.waiting;
  delete block.dataset.item;
  block.inert = true;
  Object.assign(block.style, { position: 'absolute', insetInline: '0', top: `${top}px` });
  over.append(block);
  // They would play again, as in a block that comes in.
  for (const entrance of block.getAnimations({ subtree: true })) entrance.finish();
  const remove = () => block.remove();
  block
    .animate({ opacity: [1, 0] }, { duration: LEAVE_MS, easing: 'ease-out', fill: 'forwards' })
    .finished.then(remove, remove);
}

/**
 * Moves everything that an update put somewhere else from where it stood. The content glides as
 * one, like a view that scrolls on, and what is new comes along; messages that a request took in
 * go from where they waited to their turn.
 */
export function glide(
  content: HTMLElement,
  before: Places,
  {
    room,
    held,
    isNewInput,
  }: {
    /** The height of the view. */
    room: number;
    /** The key of the item that the view keeps in its place, unless it follows the end. */
    held: string | undefined;
    isNewInput: (stepId: string) => boolean;
  },
): void {
  const moved = (name: string, el: HTMLElement, edge: 'top' | 'bottom' = 'top') => {
    const from = before.rects.get(name);
    return from && from[edge] - el.getBoundingClientRect()[edge];
  };
  const stood = itemsIn(content).filter((el) => before.rects.has(itemName(el)));
  const known = stood.find((el) => el.dataset.item === held) ?? stood.at(-1);
  const way = known ? (moved(itemName(known), known) ?? 0) : 0;
  const shift = Math.max(-room, Math.min(room, way));

  const starts = [() => slide(content, shift)];
  for (const block of all(content, '[data-waiting]')) {
    const top = moved(blockName(block), block);
    const bottom = moved(blockName(block), block, 'bottom');
    if (top === undefined || bottom === undefined) {
      // It comes in with the content, through what waits below it.
      if (before.waiting.some((el) => el === block.nextElementSibling)) {
        starts.push(() => showLate(block));
      }
      continue;
    }
    // One that grew does so below; one that shrank has lost its first messages.
    const by = Math.max(top, bottom);
    starts.push(() => slide(block, by - shift));
    const row = all(block, '[data-message]').find((el) => before.rects.has(messageName(el)));
    const rowBy = row && moved(messageName(row), row);
    if (row?.parentElement && rowBy !== undefined) {
      const rows = row.parentElement;
      starts.push(() => slide(rows, rowBy - by));
    }
  }

  const gone = before.waiting.filter((el) => !el.isConnected);
  const lastGone = gone.at(-1);
  const inputs = all(content, '[data-input]').filter((el) => isNewInput(el.dataset.input ?? ''));
  for (const input of inputs) {
    const last = input === inputs.at(-1);
    const row = all(input, '[data-message]').findLast((el) => before.rects.has(messageName(el)));
    // The owner's own message ends its block, as it ended the page.
    const ends = last && lastGone && (!row || lastGone.dataset.waiting !== 'queue');
    const by = ends
      ? moved(blockName(lastGone), input, 'bottom')
      : row && moved(messageName(row), row);
    if (by === undefined) continue;
    const { top } = input.getBoundingClientRect();
    const foot = input.closest('section')?.querySelector('[data-foot]');
    starts.push(() => {
      for (const late of all(input, '[data-late]')) showLate(late);
      if (foot) showLate(foot);
      if (last) {
        for (const block of gone) {
          leave(block, input, (before.rects.get(blockName(block))?.top ?? 0) - top - by);
        }
      }
      // What it passes over does not show through.
      input.animate({ backgroundColor: Array(2).fill('var(--color-paper)') }, GLIDE_MS);
      slide(input, by - shift);
    });
  }
  // Only now, as everything above was measured where it ends up.
  for (const start of starts) start();
}
