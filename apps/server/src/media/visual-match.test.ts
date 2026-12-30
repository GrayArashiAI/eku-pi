import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { mediaItems, mediaLinks, stickerPacks, stickers } from '../db/schema.js';
import { DEFAULT_SETTINGS } from '../settings/runtime-settings.js';
import { MediaItemRepository } from './repository.js';
import type { Rgb } from './types.js';
import {
  type DescribedCandidate,
  findAutoTwin,
  loadManualCandidates,
  loadStickerCandidates,
  matchSticker,
  nearestDescribed,
  type StickerCandidate,
  type VisualSig,
  visualDistance,
  visualMatchConfig,
} from './visual-match.js';

const CFG = visualMatchConfig(DEFAULT_SETTINGS.media);
const NOW = Date.parse('2026-12-20T10:00:00Z');

/** A 32-digit content id from an 8-digit tag, so `#tag` is what a rendering shows. */
function cid(tag: string): string {
  return tag.padEnd(32, '0');
}

/** The base hash with the lowest `bits` bits flipped. */
function hashOff(bits: number): string {
  const flipped = (BigInt(`0x${BASE_HASH}`) ^ ((1n << BigInt(bits)) - 1n)).toString(16);
  return flipped.padStart(16, '0');
}

const BASE_HASH = '3c7e66c3c3667e3c';
const BASE_RGB: Rgb = [120, 80, 60];

function sig(bits = 0, rgbShift = 0, greyStdev = 30): VisualSig {
  return {
    dhashHex: hashOff(bits),
    avgRgb: [BASE_RGB[0] + rgbShift, BASE_RGB[1], BASE_RGB[2]],
    greyStdev,
  };
}

function sticker(
  stickerId: string,
  contentId: string,
  s: VisualSig,
  o: { createdAt?: number; aliasIds?: string[] } = {},
): StickerCandidate {
  return {
    stickerId,
    contentId,
    description: `说明 ${stickerId}`,
    createdAt: o.createdAt ?? NOW,
    aliasIds: o.aliasIds ?? [],
    ...s,
  };
}

describe('visualDistance', () => {
  it('matches up to the thresholds and no further', () => {
    expect(CFG).toEqual({ maxBits: 4, maxRgbDelta: 16, minStdev: 4 });
    expect(visualDistance(sig(), sig(), CFG)).toEqual({ bits: 0, rgbDelta: 0 });
    expect(visualDistance(sig(), sig(4), CFG)).toEqual({ bits: 4, rgbDelta: 0 });
    expect(visualDistance(sig(), sig(5), CFG)).toBeNull();
    expect(visualDistance(sig(), sig(0, 16), CFG)).toEqual({ bits: 0, rgbDelta: 16 });
    expect(visualDistance(sig(), sig(0, 17), CFG)).toBeNull();
    expect(visualDistance(sig(4), sig(0, -16), CFG)).toEqual({ bits: 4, rgbDelta: 16 });
  });

  it('never matches a flat picture or one without a signature', () => {
    // A blank first frame on white: all-zero hash, white average.
    const blank: VisualSig = {
      dhashHex: '0000000000000000',
      avgRgb: [255, 255, 255],
      greyStdev: 0,
    };
    expect(visualDistance(blank, blank, CFG)).toBeNull();
    expect(visualDistance(sig(0, 0, 3.9), sig(), CFG)).toBeNull();
    expect(visualDistance(sig(), sig(0, 0, 3.9), CFG)).toBeNull();
    expect(visualDistance(sig(0, 0, 4), sig(0, 0, 4), CFG)).not.toBeNull();
    expect(visualDistance(blank, blank, { ...CFG, minStdev: 0 })).toEqual({ bits: 0, rgbDelta: 0 });
    expect(visualDistance({ ...sig(), dhashHex: null }, sig(), CFG)).toBeNull();
    expect(visualDistance(sig(), { ...sig(), avgRgb: null }, CFG)).toBeNull();
    expect(visualDistance(sig(), { ...sig(), greyStdev: null }, CFG)).toBeNull();
  });
});

describe('matchSticker', () => {
  const item = (contentId: string, s: VisualSig = sig()) => ({ contentId, ...s });

  it('prefers an MD5 match over a nearer visual one, aliases included', () => {
    const exactLook = sticker('stk_look', cid('11111111'), sig());
    const sameBytes = sticker('stk_bytes', cid('22222222'), sig(3, 10));
    expect(matchSticker(item(cid('22222222')), [exactLook, sameBytes], CFG)).toEqual({
      stickerId: 'stk_bytes',
      description: '说明 stk_bytes',
      via: 'md5',
    });
    // The compressed variant QQ members received matches the sticker it was sent for.
    const variant = sticker('stk_variant', cid('33333333'), sig(3), {
      aliasIds: [cid('44444444')],
    });
    expect(matchSticker(item(cid('44444444')), [exactLook, variant], CFG)).toMatchObject({
      stickerId: 'stk_variant',
      via: 'md5',
    });
  });

  it('picks the earliest sticker among several with the same bytes', () => {
    const later = sticker('stk_a', cid('55555555'), sig(), { createdAt: NOW + 1 });
    const earlier = sticker('stk_b', cid('55555555'), sig(), { createdAt: NOW });
    expect(matchSticker(item(cid('55555555')), [later, earlier], CFG)?.stickerId).toBe('stk_b');
    const twin = sticker('stk_0', cid('55555555'), sig(), { createdAt: NOW });
    expect(matchSticker(item(cid('55555555')), [later, earlier, twin], CFG)?.stickerId).toBe(
      'stk_0',
    );
  });

  it('takes the nearest visual match: bits, then RGB delta, then age, then id', () => {
    const probe = item(cid('66666666'));
    const far = sticker('stk_far', cid('a0000001'), sig(3));
    const nearer = sticker('stk_near', cid('a0000002'), sig(1, 12));
    expect(matchSticker(probe, [far, nearer], CFG)).toEqual({
      stickerId: 'stk_near',
      description: '说明 stk_near',
      via: 'visual',
    });
    const closerColour = sticker('stk_colour', cid('a0000003'), sig(1, 2), { createdAt: NOW + 5 });
    expect(matchSticker(probe, [far, nearer, closerColour], CFG)?.stickerId).toBe('stk_colour');
    const older = sticker('stk_old', cid('a0000004'), sig(1, 2), { createdAt: NOW });
    expect(matchSticker(probe, [closerColour, older], CFG)?.stickerId).toBe('stk_old');
    const sameAge = sticker('stk_aaa', cid('a0000005'), sig(1, 2), { createdAt: NOW });
    expect(matchSticker(probe, [older, sameAge], CFG)?.stickerId).toBe('stk_aaa');
    expect(matchSticker(probe, [sticker('stk_x', cid('a0000006'), sig(5))], CFG)).toBeNull();
  });

  it('matches flat pictures by MD5 only', () => {
    const flat = (): VisualSig => ({
      dhashHex: '0000000000000000',
      avgRgb: [255, 255, 255],
      greyStdev: 0,
    });
    const blankSticker = sticker('stk_blank', cid('77777777'), flat());
    expect(matchSticker(item(cid('88888888'), flat()), [blankSticker], CFG)).toBeNull();
    expect(matchSticker(item(cid('77777777'), flat()), [blankSticker], CFG)?.via).toBe('md5');
  });
});

describe('nearestDescribed', () => {
  const described = (contentId: string, s: VisualSig, createdAt = NOW): DescribedCandidate => ({
    contentId,
    text: `说明 ${contentId.slice(0, 8)}`,
    createdAt,
    ...s,
  });

  it('skips the item itself and orders by bits, RGB delta, age and id', () => {
    const self = described(cid('b0000001'), sig());
    const a = described(cid('b0000002'), sig(2, 3));
    const b = described(cid('b0000003'), sig(2, 1), NOW + 9);
    const probe = { contentId: self.contentId, ...sig() };
    expect(nearestDescribed(probe, [self, a, b], CFG)).toEqual(b);
    const c = described(cid('b0000004'), sig(2, 1), NOW);
    expect(nearestDescribed(probe, [b, c], CFG)?.contentId).toBe(c.contentId);
    const d = described(cid('b0000000'), sig(2, 1), NOW);
    expect(nearestDescribed(probe, [c, d], CFG)?.contentId).toBe(d.contentId);
    expect(nearestDescribed(probe, [self], CFG)).toBeNull();
  });
});

describe('candidate loaders', () => {
  let handle: DatabaseHandle;
  let media: MediaItemRepository;

  beforeEach(() => {
    handle = openDatabase(':memory:');
    media = new MediaItemRepository(handle);
  });

  afterEach(() => {
    handle.close();
  });

  function store(
    contentId: string,
    o: {
      kind?: 'image' | 'gif' | 'video';
      sig?: VisualSig;
      origin?: 'source' | 'rendition';
      manual?: string;
      auto?: string;
      ocr?: string;
      describedFrom?: string;
      createdAt?: number;
    } = {},
  ): void {
    const kind = o.kind ?? 'image';
    const s = o.sig ?? sig();
    media.upsertMediaItem({
      contentId,
      hashType: 'md5',
      mediaKind: kind,
      mimeType: kind === 'video' ? 'video/mp4' : kind === 'gif' ? 'image/gif' : 'image/png',
      relativePath: `objects/${contentId.slice(0, 2)}/${contentId}`,
      byteSize: 100,
      now: o.createdAt ?? NOW,
    });
    handle.db
      .update(mediaItems)
      .set({
        origin: o.origin ?? 'source',
        dhashHex: s.dhashHex,
        avgRgbJson: s.avgRgb === null ? null : JSON.stringify(s.avgRgb),
        greyStdev: s.greyStdev,
        ...(o.auto !== undefined
          ? {
              autoDescription: o.auto,
              autoOcrText: o.ocr ?? '',
              autoKind: 'photo',
              describeStatus: 'ok',
            }
          : {}),
        ...(o.describedFrom !== undefined ? { describedFrom: o.describedFrom } : {}),
      })
      .where(eq(mediaItems.contentId, contentId))
      .run();
    if (o.manual !== undefined) {
      new MediaItemRepository(handle).setManualDescription(contentId, o.manual);
    }
  }

  it('loads every sticker of every pack, disabled ones too, with their send variants', () => {
    store(cid('c0000001'));
    store(cid('c0000002'), { sig: sig(1) });
    store(cid('c0000003'), { origin: 'rendition' });
    handle.db
      .insert(stickerPacks)
      .values([
        { id: 'pack_linked', name: '常用', createdAt: NOW, updatedAt: NOW },
        // Linked to no persona.
        { id: 'pack_loose', name: '收藏', createdAt: NOW, updatedAt: NOW },
      ])
      .run();
    handle.db
      .insert(stickers)
      .values([
        {
          id: 'stk_1',
          packId: 'pack_linked',
          contentId: cid('c0000001'),
          shortCode: 'a',
          description: '开心',
          createdAt: NOW,
          updatedAt: NOW,
        },
        {
          id: 'stk_2',
          packId: 'pack_loose',
          contentId: cid('c0000002'),
          shortCode: 'b',
          description: '难过',
          createdAt: NOW + 1,
          updatedAt: NOW + 1,
        },
      ])
      .run();
    handle.db
      .insert(mediaLinks)
      .values({
        fromContentId: cid('c0000001'),
        relation: 'send_variant',
        toContentId: cid('c0000003'),
        createdAt: NOW,
      })
      .run();
    const candidates = loadStickerCandidates(handle);
    expect(candidates.sort((x, y) => x.stickerId.localeCompare(y.stickerId))).toEqual([
      {
        stickerId: 'stk_1',
        contentId: cid('c0000001'),
        description: '开心',
        createdAt: NOW,
        aliasIds: [cid('c0000003')],
        ...sig(),
      },
      {
        stickerId: 'stk_2',
        contentId: cid('c0000002'),
        description: '难过',
        createdAt: NOW + 1,
        aliasIds: [],
        ...sig(1),
      },
    ]);
    expect(matchSticker({ contentId: cid('c0000009'), ...sig(1) }, candidates, CFG)).toMatchObject({
      stickerId: 'stk_2',
      via: 'visual',
    });
  });

  it('loads manual candidates among source pictures with a signature only', () => {
    store(cid('d0000001'), { manual: '群主的猫' });
    store(cid('d0000002'), { kind: 'gif', manual: '猫猫转圈' });
    store(cid('d0000003'), { kind: 'video', manual: '年会' });
    store(cid('d0000004'), { origin: 'rendition', manual: '拼图' });
    store(cid('d0000005'), {
      manual: '没有签名',
      sig: { dhashHex: null, avgRgb: null, greyStdev: null },
    });
    store(cid('d0000006'));
    expect(
      loadManualCandidates(handle)
        .map((c) => [c.contentId, c.text])
        .sort(),
    ).toEqual([
      [cid('d0000001'), '群主的猫'],
      [cid('d0000002'), '猫猫转圈'],
    ]);
  });

  it('finds an auto twin of the same kind that was not copied itself', () => {
    const items = new MediaItemRepository(handle);
    store(cid('e0000001'), { auto: '原图描述', sig: sig(2) });
    store(cid('e0000002'), { auto: '拷贝的描述', sig: sig(0), describedFrom: cid('e0000001') });
    store(cid('e0000003'), { kind: 'gif', auto: '动图描述', sig: sig(0) });
    store(cid('e0000004'), { origin: 'rendition', auto: '渲染件', sig: sig(0) });
    store(cid('e0000005'), { sig: sig(1) });
    const probe = items.get(cid('e0000005'));
    if (!probe) throw new Error('missing');
    expect(findAutoTwin(handle, probe, CFG)).toBe(cid('e0000001'));
    expect(findAutoTwin(handle, probe, { ...CFG, maxBits: 0 })).toBeNull();
    // The described item is not its own twin.
    const original = items.get(cid('e0000001'));
    if (!original) throw new Error('missing');
    expect(findAutoTwin(handle, original, CFG)).toBeNull();
    store(cid('e0000006'), { kind: 'gif', sig: sig(1) });
    const gif = items.get(cid('e0000006'));
    if (!gif) throw new Error('missing');
    expect(findAutoTwin(handle, gif, CFG)).toBe(cid('e0000003'));
    store(cid('e0000007'), { kind: 'video' });
    const video = items.get(cid('e0000007'));
    if (!video) throw new Error('missing');
    expect(() => findAutoTwin(handle, video, CFG)).toThrow(/Only pictures/);
  });

  it('finds no auto twin when the nearest picture has text', () => {
    store(cid('f0000001'), { auto: '年度报告截图', ocr: '你加入了 174 个群聊', sig: sig(1) });
    store(cid('f0000002'), { auto: '蒲公英', sig: sig(3) });
    store(cid('f0000003'), { sig: sig(0) });
    const probe = new MediaItemRepository(handle).get(cid('f0000003'));
    if (!probe) throw new Error('missing');
    expect(findAutoTwin(handle, probe, CFG)).toBeNull();
  });
});
