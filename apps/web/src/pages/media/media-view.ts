import type { DescribeDemand, DescribeStatus, MediaListItemDto } from '@eku-pi/shared';
import { formatDuration } from '../format.js';

type Source = NonNullable<MediaListItemDto['description']>['source'];

export const KIND_TEXT: Record<MediaListItemDto['mediaKind'], string> = {
  image: '图片',
  gif: '动图',
  video: '视频',
};

/** An item as a question about it names it. */
export const THIS_ITEM_TEXT: Record<MediaListItemDto['mediaKind'], string> = {
  image: '这张图片',
  gif: '这张动图',
  video: '这个视频',
};

export const SOURCE_TEXT: Record<Source, string> = {
  manual: '描述',
  sticker: '表情包',
  auto: 'AI 描述',
};

export function id8(contentId: string): string {
  return contentId.slice(0, 8);
}

export type KindFilter = 'all' | MediaListItemDto['mediaKind'];
export type StateFilter = 'all' | 'manual' | 'auto' | 'pending' | 'failed';
export type CachedFilter = 'all' | 'yes' | 'no';

export interface MediaFilters {
  kind: KindFilter;
  state: StateFilter;
  cached: CachedFilter;
  search: string;
}

/** The list's filters and the item the detail pane shows; null shows the list's first item. */
export interface MediaView {
  filters: MediaFilters;
  selectedId: string | null;
}

export const INITIAL_MEDIA_VIEW: MediaView = {
  filters: { kind: 'all', state: 'all', cached: 'all', search: '' },
  selectedId: null,
};

export type MediaViewAction =
  { type: 'filter'; filters: Partial<MediaFilters> } | { type: 'select'; contentId: string | null };

/**
 * A selection belongs to the list it was made in: a filter change drops it, so the detail pane
 * shows the new list's first item rather than one that list may not hold. Setting a filter to the
 * value it already has keeps the selection, as the debounced search does when nothing was typed.
 */
export function mediaViewReducer(view: MediaView, action: MediaViewAction): MediaView {
  if (action.type === 'select') return { ...view, selectedId: action.contentId };
  const filters = { ...view.filters, ...action.filters };
  const keys = Object.keys(filters) as Array<keyof MediaFilters>;
  if (keys.every((key) => filters[key] === view.filters[key])) return view;
  return { filters, selectedId: null };
}

/**
 * The 尺寸 / 帧数 / 时长 line. A still picture has one frame, which says nothing, so the count
 * is shown only for an animation.
 */
export function sizeText(
  item: Pick<MediaListItemDto, 'mediaKind' | 'width' | 'height' | 'frameCount' | 'durationMs'>,
): string | null {
  const parts: string[] = [];
  if (item.width !== null && item.height !== null) parts.push(`${item.width}×${item.height}`);
  if (item.mediaKind === 'gif' && item.frameCount !== null) parts.push(`${item.frameCount} 帧`);
  if (item.durationMs !== null) parts.push(formatDuration(item.durationMs));
  return parts.length > 0 ? parts.join(' · ') : null;
}

/**
 * The count after the list's title. The list response carries no total, so while more pages
 * remain it is what has been loaded, and it says so.
 */
export function mediaListCount(loaded: number, hasMore: boolean): string {
  return hasMore ? `已加载 ${loaded}` : String(loaded);
}

export const STATUS_TEXT: Record<DescribeStatus, string> = {
  none: '还没描述',
  ok: '已描述',
  failed: '描述失败',
  unsupported: '描述失败',
};

/** MediaAnalysis['error'] as the owner reads it; an unknown code is shown as is. */
export const ANALYSIS_ERROR_TEXT: Record<string, string> = {
  decode_budget: '动图太大，解码超出了限制',
  pixel_limit: '图片像素太多',
  unreadable: '文件打不开',
  webp_convert_failed: '动态 WebP 转 GIF 失败，不能发送',
  too_long: '视频太长',
  ffmpeg_missing: '没有安装 ffmpeg',
};

export const DEMAND_TEXT: Record<DescribeDemand, string> = {
  reply: '回复时',
  judgment: '判断时',
  background: '后台',
  inspect: '重看',
};
