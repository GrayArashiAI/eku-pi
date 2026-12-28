import { type ReactNode, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { prefersStill } from '../../components/fold.js';
import { type Arrivals, ArrivalsContext } from './live.js';
import { advance, type Flow, flowOn, lagFor, type Pace, spring } from './pace.js';

/** The last text still flows in for a while after its turn has ended. */
const EASED_AFTER_MS = 1500;
/** New text shows this often. */
const TEXT_STEP_MS = 40;

/** Whether a step came in while the owner looked, as opposed to with what was loaded. */
export function useArrived(stepId: string): boolean {
  const { isNew } = useContext(ArrivalsContext);
  return useState(() => isNew(stepId))[0];
}

/** The same for messages, which may have stood on the page already, waiting. */
export function useNewInput(stepId: string): boolean {
  const { isNew, takesIn } = useContext(ArrivalsContext);
  return useState(() => isNew(stepId) && !takesIn())[0];
}

/** Fades a step in that came in while the owner looked. */
export function Arrival({ stepId, children }: { stepId: string; children: ReactNode }) {
  return <div className={useArrived(stepId) ? 'animate-arrive' : undefined}>{children}</div>;
}

interface HeightEase {
  /** Goes on to the height of the content. */
  start: () => void;
  stop: () => void;
}

/**
 * Lets `outer` grow evenly to the height of `inner`, or takes the height at once while `eases` says
 * no. When the content shrinks it goes along, as what folds moves evenly by itself.
 */
function easeHeight(
  outer: HTMLElement,
  inner: HTMLElement,
  { eases, clips }: Pick<Arrivals, 'eases' | 'clips'>,
): HeightEase {
  const measure = () => inner.getBoundingClientRect().height;
  let height = measure();
  let speed = 0;
  let frame = 0;
  let at = 0;
  const show = (content: number) => {
    const grows = height < content;
    // Whole pixels, as the view scrolls by them.
    outer.style.setProperty('--eased-height', `${grows ? Math.round(height) : content}px`);
    // At rest nothing cuts off a focus ring or a shadow.
    outer.style.overflowY = grows && clips() ? 'clip' : '';
  };
  const step = (now: number) => {
    const content = measure();
    const offset = Math.min(0, height - content);
    const next = spring({ offset, speed }, Math.max(0, now - at));
    at = now;
    const there = next.offset > -0.5;
    height = there ? content : content + next.offset;
    speed = there ? 0 : next.speed;
    show(content);
    frame = there ? 0 : requestAnimationFrame(step);
  };
  return {
    start: () => {
      // Before it is painted, so that new content does not stick out, nor a gap show for a frame.
      const content = measure();
      height = eases() ? Math.min(height, content) : content;
      show(content);
      if (height === content || frame !== 0) return;
      at = performance.now();
      frame = requestAnimationFrame(step);
    },
    stop: () => {
      cancelAnimationFrame(frame);
      outer.style.removeProperty('--eased-height');
      outer.style.overflowY = '';
    },
  };
}

/**
 * Grows evenly with its content while `active`, so that what stands below it, and a view that
 * keeps to the end, move evenly.
 */
export function Eased({
  active,
  className = '',
  children,
}: {
  active: boolean;
  className?: string;
  children: ReactNode;
}) {
  const arrivals = useContext(ArrivalsContext);
  const outer = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const ease = useRef<HeightEase>(null);
  const [on, setOn] = useState(active);
  if (active && !on) setOn(true);
  useEffect(() => {
    if (active || !on) return;
    const timer = setTimeout(() => setOn(false), EASED_AFTER_MS);
    return () => clearTimeout(timer);
  }, [active, on]);
  useLayoutEffect(() => {
    if (!on || !outer.current || !inner.current || prefersStill()) return;
    const started = easeHeight(outer.current, inner.current, arrivals);
    ease.current = started;
    const observer = new ResizeObserver(started.start);
    observer.observe(inner.current);
    return () => {
      observer.disconnect();
      started.stop();
      ease.current = null;
    };
  }, [on, arrivals]);
  // Whoever measures the page after this update finds it as it will be.
  useLayoutEffect(() => {
    if (!arrivals.eases()) ease.current?.start();
  });
  return (
    <div ref={outer} className="eased">
      <div ref={inner} className={`flow-root ${className}`}>
        {children}
      </div>
    </div>
  );
}

/**
 * A text the model may still be writing. It flows in at an even speed however it comes, and its
 * newest words fade in; what was there when the owner began to look stands at once.
 */
export function StreamedText({
  stepId,
  text,
  writing,
  late = false,
  followed = false,
  children = (shown) => shown,
}: {
  stepId: string;
  text: string;
  writing: boolean;
  /** It came in after the rest of its step. */
  late?: boolean;
  /** What comes after it stands there already, so the rest of it does too. */
  followed?: boolean;
  /** Draws the part that has faded in. */
  children?: (shown: string) => ReactNode;
}) {
  const arrived = useArrived(stepId) || late;
  const [flow, setFlow] = useState<Flow>(() => ({
    shown: arrived && !prefersStill() ? 0 : text.length,
    fading: [],
  }));
  const pace = useRef<Pace>({ shown: flow.shown, speed: 0 });
  const flowRef = useRef(flow);
  const lumpAt = useRef<number>(undefined);
  const lag = useRef(0);
  /** When more of it showed last; what came just before the page was hidden then catches up. */
  const stepAt = useRef<number>(undefined);

  useEffect(() => {
    const now = performance.now();
    lag.current = followed
      ? 0
      : lagFor(lumpAt.current === undefined ? 0 : now - lumpAt.current, writing);
    lumpAt.current = now;
  }, [text, writing, followed]);

  useEffect(() => {
    const show = (next: Flow) => {
      flowRef.current = next;
      setFlow(next);
    };
    if (prefersStill() || document.hidden) {
      stepAt.current = undefined;
      pace.current = { shown: text.length, speed: 0 };
      if (flowRef.current.shown !== text.length) show({ shown: text.length, fading: [] });
      return;
    }
    const settled = () =>
      flowRef.current.shown === text.length && flowRef.current.fading.length === 0;
    if (settled()) return;
    stepAt.current ??= performance.now();
    let frame = requestAnimationFrame(function step(now) {
      const elapsed = now - (stepAt.current ?? now);
      if (elapsed >= TEXT_STEP_MS) {
        pace.current = advance(pace.current, text.length, elapsed, lag.current);
        stepAt.current = now;
        const last = flowRef.current;
        const next = flowOn(last, text, pace.current.shown, now);
        if (next.shown !== last.shown || next.fading.length !== last.fading.length) show(next);
      }
      if (settled()) stepAt.current = undefined;
      else frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [text]);

  const { shown, fading } = flow;
  return (
    <>
      {children(text.slice(0, fading[0]?.from ?? shown))}
      {fading.map((f, i) => (
        <span key={f.from} className="animate-text-enter">
          {text.slice(f.from, fading[i + 1]?.from ?? shown)}
        </span>
      ))}
    </>
  );
}
