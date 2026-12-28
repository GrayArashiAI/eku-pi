import type { StickerUploadResponse } from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import type { StickerPackRow, StickerRow } from '../../api/responses.js';
import { matchesSearch, nextShortCode, sendNote, uploadNotices } from './sticker-view.js';

function response(send: StickerUploadResponse['send'], convertedFromWebp = false) {
  return { id: 'stk_1', contentId: 'a'.repeat(32), convertedFromWebp, send };
}

function pack(id: string, codes: readonly string[]): StickerPackRow {
  const stickers = codes.map(
    (shortCode, i): StickerRow => ({
      id: `${id}-${shortCode}`,
      packId: id,
      contentId: `${id}${i}`,
      shortCode,
      description: '开心挥手',
      createdAt: i,
      byteSize: 1000,
      mimeType: 'image/gif',
      sendBytes: 1000,
      sendable: true,
      sentCount: 0,
      lastSentAt: null,
    }),
  );
  return { id, name: id, description: '日常', stickers };
}

describe('uploadNotices', () => {
  it('says nothing more for a sticker sent as it is', () => {
    expect(uploadNotices(response({ ok: true, bytes: 5000, compressed: false }))).toEqual([
      { tone: 'success', title: '表情已添加' },
    ]);
  });

  it('names the compressed size and the WebP conversion', () => {
    expect(uploadNotices(response({ ok: true, bytes: 2_500_000, compressed: true }, true))).toEqual(
      [
        { tone: 'success', title: '表情已添加' },
        { tone: 'info', title: '已把动态 WebP 转成 GIF。' },
        { tone: 'info', title: '这个动图超过发送上限，发送时会用压缩版（2.5 MB）。' },
      ],
    );
  });

  it('says compressing did not help only for an animated GIF', () => {
    const refused = { ok: false, reason: 'too_large', bytes: 20_000_000 } as const;
    expect(uploadNotices(response({ ...refused, animated: true }))).toEqual([
      { tone: 'success', title: '表情已添加' },
      {
        tone: 'warning',
        title: '这个表情太大，压缩后也发不出去，但仍会用来识别收到的同款表情。',
      },
    ]);
    // A static WebP or a one-frame GIF is never compressed, whatever its file type.
    expect(uploadNotices(response({ ...refused, bytes: 12_000_000, animated: false }))).toEqual([
      { tone: 'success', title: '表情已添加' },
      {
        tone: 'warning',
        title: '图片 12 MB，超过发送上限 10 MB，发送前请压缩原图',
      },
    ]);
  });
});

describe('nextShortCode', () => {
  it('counts on from the highest number of the prefix added last', () => {
    const p = pack('a', ['cat-12', 'eku-43', 'eku-05']);
    expect(nextShortCode(p, [p])).toBe('eku-44');
  });

  it('skips numbers another pack uses, so one persona can have both', () => {
    const a = pack('a', ['eku-03']);
    expect(nextShortCode(a, [a, pack('b', ['eku-07'])])).toBe('eku-08');
  });

  it('starts a series for a pack without numbered codes', () => {
    const empty = pack('a', []);
    expect(nextShortCode(empty, [empty])).toBe('sticker-01');
    const named = pack('b', ['wave']);
    expect(nextShortCode(named, [named, pack('c', ['sticker-01'])])).toBe('sticker-02');
  });
});

describe('stickers in the list', () => {
  it('finds a sticker by code or description', () => {
    const s = { shortCode: 'Eku-05', description: '开心挥手' };
    expect(matchesSearch(s, ' eku ')).toBe(true);
    expect(matchesSearch(s, '挥手')).toBe(true);
    expect(matchesSearch(s, '')).toBe(true);
    expect(matchesSearch(s, '大哭')).toBe(false);
  });

  it('says what a send uploads', () => {
    expect(sendNote({ byteSize: 1000, sendBytes: 1000, sendable: true })).toBe('原图发送');
    expect(sendNote({ byteSize: 12_000_000, sendBytes: 2_500_000, sendable: true })).toBe(
      '发送压缩版，2.5 MB',
    );
    expect(sendNote({ byteSize: 12_000_000, sendBytes: null, sendable: null })).toBe(
      '超过发送上限，发送时压缩',
    );
    expect(sendNote({ byteSize: 12_000_000, sendBytes: null, sendable: false })).toBe(
      '太大，发不出去',
    );
  });
});
