import { Copy, FolderInput, type LucideIcon, Upload } from 'lucide-react';
import type { Over } from './drag.js';
import type { Place } from './places.js';
import { type Transfer, VERBS } from './transfer.js';

const ICONS: Record<Over['action'], LucideIcon> = {
  upload: Upload,
  move: FolderInput,
  copy: Copy,
};

/**
 * Says over the pane what letting go would do. For the whole pane it stands in the middle of a
 * veil; for one folder it keeps to the foot, so that the folders stay in sight.
 */
export function DragHint({
  over,
  moving,
  places,
}: {
  over: Over | null;
  moving: Transfer | null;
  places: readonly Place[];
}) {
  const action = over?.action ?? moving;
  if (action === null) return null;
  const Icon = ICONS[action];
  const goal = over && (over.to.way.at(-1) ?? places.find((p) => p.id === over.to.place)?.name);
  return (
    <div
      className={`absolute inset-0 z-20 grid justify-items-center p-4 pointer-events-none ${
        over?.onPane ? 'items-center bg-white/75' : 'items-end'
      }`}
    >
      <p
        // Most moves are over before anyone could read it.
        style={over ? undefined : { animationDelay: '500ms' }}
        className="flex items-center gap-2 max-w-full h-10 px-4 rounded-full bg-[var(--color-paper)] text-[14px] font-medium shadow-floating animate-popover-enter"
      >
        <Icon className="shrink-0 w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
        <span className="truncate">
          {over
            ? `松开后${action === 'upload' ? '上传' : VERBS[action]}到「${goal}」`
            : `正在${VERBS[action as Transfer]}…`}
        </span>
      </p>
    </div>
  );
}
