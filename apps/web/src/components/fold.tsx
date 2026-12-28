import { type ReactNode, useEffect, useState } from 'react';

/** As long as the transition of `.fold` in theme.css. */
export const FOLD_MS = 360;

export function prefersStill(): boolean {
  return matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Marks for a moment what the page went to. */
export function mark(element: HTMLElement): void {
  const color = 'var(--color-info-soft)';
  // The shadow is the room around it.
  const marked = { backgroundColor: color, boxShadow: `0 0 0 4px ${color}` };
  element.animate([marked, { ...marked, offset: 0.5 }, {}], { duration: 2000, easing: 'ease-out' });
}

/** Opens and closes over the height of what is in it, which is there only while it shows. */
export function Fold({
  open = true,
  appear = false,
  id,
  className,
  children,
}: {
  open?: boolean;
  /** Opens on its own when it comes in. */
  appear?: boolean;
  id?: string;
  className?: string;
  children: ReactNode;
}) {
  const [last, setLast] = useState(open);
  const [moving, setMoving] = useState(appear);
  if (last !== open) {
    setLast(open);
    setMoving(true);
  }
  useEffect(() => {
    if (!moving) return;
    const timer = setTimeout(() => setMoving(false), FOLD_MS);
    return () => clearTimeout(timer);
  }, [moving, open]);
  return (
    <div
      className={`fold ${moving || !open ? 'overflow-y-clip' : ''}`}
      data-open={open}
      data-appear={appear || undefined}
    >
      <div inert={!open}>
        {(open || moving) && (
          <div id={id} className={className}>
            {children}
          </div>
        )}
      </div>
    </div>
  );
}
