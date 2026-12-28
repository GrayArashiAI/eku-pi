import { useEffect, useRef, useState } from 'react';
import type { StickerRow } from '../../api/responses.js';
import { prefersStill } from '../../components/fold.js';
import { CodeValue, StatusDot } from '../../components/ui/status.js';
import { StickerPicture } from './StickerPicture.js';

/** The pointer rests this long before a GIF is fetched, so crossing the grid loads nothing. */
const HOVER_PLAY_DELAY_MS = 150;

function StickerCell({
  sticker,
  selected,
  onSelect,
}: {
  sticker: StickerRow;
  selected: boolean;
  onSelect: () => void;
}) {
  const [play, setPlay] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stop = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    setPlay(false);
  };
  const start = () => {
    if (prefersStill()) return;
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setPlay(true), HOVER_PLAY_DELAY_MS);
  };
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  return (
    <button
      type="button"
      data-detail-item={sticker.id}
      aria-pressed={selected}
      title={sticker.description}
      onClick={onSelect}
      onPointerEnter={(e) => {
        if (e.pointerType === 'mouse') start();
      }}
      onPointerLeave={stop}
      onFocus={(e) => {
        if (e.currentTarget.matches(':focus-visible')) start();
      }}
      onBlur={stop}
      className={`w-full h-full p-2 flex flex-col items-center gap-1.5 rounded-[var(--radius-control)] transition-colors duration-150 cursor-pointer ${
        selected ? 'bg-[var(--color-inset)]' : 'hover:bg-[var(--color-layer)]'
      }`}
    >
      <StickerPicture sticker={sticker} play={play} sizePx={80} />
      <span className="w-full min-w-0 text-center">
        <CodeValue className="block truncate text-[12px] leading-[18px] text-[var(--color-graphite)]">
          {sticker.shortCode}
        </CodeValue>
        <span className="text-[12px] leading-[18px] text-[var(--color-ink)] line-clamp-2 break-words">
          {sticker.description}
        </span>
        {sticker.sendable === false && <StatusDot tone="warning" label="发不出去" />}
      </span>
    </button>
  );
}

export function StickerGrid({
  stickers,
  selectedId,
  onSelect,
}: {
  stickers: readonly StickerRow[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  return (
    <ul className="p-2 grid grid-cols-[repeat(auto-fill,minmax(108px,1fr))] gap-1">
      {stickers.map((s) => (
        <li key={s.id} className="min-w-0">
          <StickerCell sticker={s} selected={s.id === selectedId} onSelect={() => onSelect(s.id)} />
        </li>
      ))}
    </ul>
  );
}
