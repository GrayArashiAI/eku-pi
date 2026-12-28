import { INLINE_UPLOAD_MAX_BYTES, type StickerUploadResponse } from '@eku-pi/shared';
import type { StickerPackRow, StickerRow } from '../../api/responses.js';
import { formatBytes } from '../format.js';

export interface Notice {
  tone: 'success' | 'info' | 'warning';
  title: string;
}

/**
 * What an upload's response means for sending the new sticker. Only an animated GIF is
 * compressed for a send, so only its refusal says that compressing did not help; any other
 * picture is sent as it is, and its own size is what the owner can change.
 */
export function uploadNotices(res: StickerUploadResponse): Notice[] {
  const notices: Notice[] = [{ tone: 'success', title: '表情已添加' }];
  if (res.convertedFromWebp) notices.push({ tone: 'info', title: '已把动态 WebP 转成 GIF。' });
  if (res.send.ok) {
    if (res.send.compressed) {
      notices.push({
        tone: 'info',
        title: `这个动图超过发送上限，发送时会用压缩版（${formatBytes(res.send.bytes)}）。`,
      });
    }
  } else if (res.send.animated) {
    notices.push({
      tone: 'warning',
      title: '这个表情太大，压缩后也发不出去，但仍会用来识别收到的同款表情。',
    });
  } else {
    notices.push({
      tone: 'warning',
      title: `图片 ${formatBytes(res.send.bytes)}，超过发送上限 ${formatBytes(INLINE_UPLOAD_MAX_BYTES)}，发送前请压缩原图`,
    });
  }
  return notices;
}

export function matchesSearch(
  sticker: Pick<StickerRow, 'shortCode' | 'description'>,
  text: string,
): boolean {
  const wanted = text.trim().toLowerCase();
  return (
    sticker.shortCode.toLowerCase().includes(wanted) ||
    sticker.description.toLowerCase().includes(wanted)
  );
}

const NUMBERED_CODE = /^(.*?)(\d+)$/;

/**
 * The code a new sticker of the pack starts with: the pack's newest numbered code counted on,
 * past every pack's codes with that prefix, since a persona's packs may not share a code.
 */
export function nextShortCode(pack: StickerPackRow, packs: readonly StickerPackRow[]): string {
  let newest: { createdAt: number; prefix: string; width: number } | null = null;
  for (const s of pack.stickers) {
    const [, prefix, digits] = NUMBERED_CODE.exec(s.shortCode) ?? [];
    if (prefix === undefined || digits === undefined) continue;
    if (newest === null || s.createdAt >= newest.createdAt) {
      newest = { createdAt: s.createdAt, prefix, width: digits.length };
    }
  }
  const { prefix, width } = newest ?? { prefix: 'sticker-', width: 2 };
  let highest = 0;
  for (const s of packs.flatMap((p) => p.stickers)) {
    const match = NUMBERED_CODE.exec(s.shortCode);
    if (match?.[1] === prefix) highest = Math.max(highest, Number(match[2]));
  }
  return `${prefix}${String(highest + 1).padStart(width, '0')}`;
}

/** What a send uploads, when that is not simply the picture itself. */
export function sendNote(sticker: Pick<StickerRow, 'byteSize' | 'sendBytes' | 'sendable'>): string {
  if (sticker.sendable === false) return '太大，发不出去';
  if (sticker.sendable === null) return '超过发送上限，发送时压缩';
  // A variant is always smaller than its source, which is over the limit.
  if (sticker.sendBytes !== null && sticker.sendBytes !== sticker.byteSize) {
    return `发送压缩版，${formatBytes(sticker.sendBytes)}`;
  }
  return '原图发送';
}
