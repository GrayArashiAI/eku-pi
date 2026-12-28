import type { MediaListItemDto } from '@eku-pi/shared';
import { Film, ImageOff } from 'lucide-react';
import { useState } from 'react';
import { CodeValue, StatusDot, Tag } from '../../components/ui/status.js';
import { formatShortDateTime } from '../format.js';
import { id8, KIND_TEXT, SOURCE_TEXT, STATUS_TEXT } from './media-view.js';

/** List thumbnails are 56 px; the server is asked for twice that for sharp high-DPI screens. */
const THUMB_REQUEST_PX = 112;

function Thumbnail({ item }: { item: MediaListItemDto }) {
  const [broken, setBroken] = useState(false);
  const cell =
    'w-14 h-14 shrink-0 rounded-[var(--radius-control)] bg-[var(--color-veil)] flex items-center justify-center';
  if (item.mediaKind === 'video') {
    return (
      <div className={cell}>
        <Film
          className={`w-5 h-5 ${item.cached ? 'text-[var(--color-ink)]' : 'text-[var(--color-graphite)]/60'}`}
          strokeWidth={1.5}
          aria-label="视频"
        />
      </div>
    );
  }
  if (!item.cached || broken) {
    return (
      <div className={cell}>
        <ImageOff
          className="w-5 h-5 text-[var(--color-graphite)]/60"
          strokeWidth={1.5}
          aria-label={item.cached ? '缩略图打不开' : '文件已清理'}
        />
      </div>
    );
  }
  return (
    <img
      src={`/api/media/${item.contentId}/thumb?size=${THUMB_REQUEST_PX}`}
      alt=""
      width={56}
      height={56}
      loading="lazy"
      decoding="async"
      onError={() => setBroken(true)}
      className={`${cell} object-contain`}
    />
  );
}

function DescriptionLine({ item }: { item: MediaListItemDto }) {
  const d = item.description;
  if (d === null) {
    return <p className="text-[13px] text-[var(--color-graphite)]">（没有描述）</p>;
  }
  return (
    <p className="text-[13px] leading-[19px] text-[var(--color-ink)] line-clamp-2 break-words">
      <span className="mr-1.5 align-[1px]">
        <Tag>{SOURCE_TEXT[d.source]}</Tag>
      </span>
      {d.text}
      {d.fromContentId !== null && (
        <span className="ml-1.5 text-[12px] text-[var(--color-graphite)]">
          沿用 <span>#{id8(d.fromContentId)}</span> 的描述
        </span>
      )}
    </p>
  );
}

export function ListRow({
  item,
  selected,
  onSelect,
}: {
  item: MediaListItemDto;
  selected: boolean;
  onSelect: () => void;
}) {
  // A row that shows a description (a sticker's, or one reused from a near copy) does not need
  // its own, so a failed attempt is not worth a mark.
  const failed =
    item.description === null &&
    (item.describeStatus === 'failed' || item.describeStatus === 'unsupported');
  return (
    <button
      type="button"
      data-detail-item={item.contentId}
      onClick={onSelect}
      aria-pressed={selected}
      className={`w-full text-left px-4 py-3 flex gap-3 transition-colors duration-150 cursor-pointer ${
        selected ? 'bg-[var(--color-inset)]' : 'hover:bg-[var(--color-layer)]'
      }`}
    >
      <Thumbnail item={item} />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex items-start justify-between gap-2">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 min-w-0 text-[13px] text-[var(--color-graphite)] whitespace-nowrap">
            <CodeValue>{id8(item.contentId)}</CodeValue>
            <span>{KIND_TEXT[item.mediaKind]}</span>
            {failed && <StatusDot tone="destructive" label={STATUS_TEXT[item.describeStatus]} />}
          </span>
          <span className="shrink-0 text-[12px] text-[var(--color-graphite)] tabular-nums">
            {formatShortDateTime(item.lastSeenAt)}
          </span>
        </div>
        <DescriptionLine item={item} />
      </div>
    </button>
  );
}
