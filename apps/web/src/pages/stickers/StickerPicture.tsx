import { ImageOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { StickerRow } from '../../api/responses.js';

/**
 * A sticker's first frame, and its animation in the same place while `play` is on. Stickers are
 * full-size 50 fps GIFs of several MB, far too much to play a whole pack at once.
 */
export function StickerPicture({
  sticker,
  play,
  sizePx,
}: {
  sticker: Pick<StickerRow, 'contentId' | 'mimeType'>;
  play: boolean;
  /** The longer side as shown; the server is asked for twice that for high-DPI screens. */
  sizePx: number;
}) {
  const [loaded, setLoaded] = useState(false);
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    if (!play) setLoaded(false);
  }, [play]);
  const url = `/api/media/${sticker.contentId}`;
  const picture = 'absolute inset-0 w-full h-full object-contain';

  return (
    <span
      className="relative block rounded-[var(--radius-control)] bg-[var(--color-paper)] overflow-hidden"
      style={{ width: sizePx, height: sizePx }}
    >
      {broken ? (
        <ImageOff
          className="absolute inset-0 m-auto w-5 h-5 text-[var(--color-graphite)]/60"
          strokeWidth={1.5}
          aria-label="图片打不开"
        />
      ) : (
        <img
          src={`${url}/thumb?size=${sizePx * 2}`}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setBroken(true)}
          // Stickers are transparent, so the still would show through the animation.
          className={`${picture} ${loaded ? 'invisible' : ''}`}
        />
      )}
      {play && !broken && sticker.mimeType === 'image/gif' && (
        <img
          src={`${url}/file`}
          alt=""
          onLoad={() => setLoaded(true)}
          className={`${picture} ${loaded ? '' : 'invisible'}`}
        />
      )}
    </span>
  );
}
