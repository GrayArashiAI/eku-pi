import { ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTip } from '../../components/ui/tip.js';

/** A few words that show the whole text under the mouse, and open it in the page when pressed. */
export function MoreButton({
  text,
  long = false,
  open,
  controls,
  onToggle,
  className = 'h-6 pointer-coarse:h-9',
  children,
}: {
  text: string;
  /** The text runs over many lines. */
  long?: boolean;
  open: boolean;
  /** Id of what opens. */
  controls: string;
  onToggle: () => void;
  /** Its height. */
  className?: string;
  children: ReactNode;
}) {
  const { setOpen, anchorProps, tip } = useTip(
    text,
    long ? { maxWidth: 420, roomAbove: 240 } : undefined,
  );
  return (
    <>
      <button
        {...anchorProps}
        type="button"
        aria-expanded={open}
        aria-controls={open ? controls : undefined}
        onClick={() => {
          setOpen(false);
          onToggle();
        }}
        className={`flex items-center gap-0.5 px-1 -mx-1 rounded-[var(--radius-control)] hover:bg-[var(--color-veil)] hover:text-[var(--color-graphite)] transition-colors cursor-pointer ${className}`}
      >
        {children}
        <ChevronRight
          className={`w-3 h-3 transition-[rotate] motion-reduce:transition-none duration-100 ${open ? 'rotate-90' : ''}`}
          strokeWidth={1.5}
          aria-hidden="true"
        />
      </button>
      {!open && tip}
    </>
  );
}
