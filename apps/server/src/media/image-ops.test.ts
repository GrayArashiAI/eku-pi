import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../settings/runtime-settings.js';
import {
  animatedGif,
  animatedWebp,
  gradientPng,
  nearCopy,
  noiseFrames,
  noiseImage,
  oneFrameAnimatedWebp,
  solidPng,
  transparentSticker,
  withWebpFrameDurations,
} from '../test-harness/media-fixtures.js';
import { hammingHex, maxChannelDelta } from './dhash.js';
import {
  animatedWebpToGif,
  assertDecodeBudget,
  contactSheet,
  DecodeBudgetError,
  type ImageLimits,
  ImageProcessError,
  imageLimits,
  type PictureProbe,
  PixelLimitError,
  probePicture,
  sampleFrames,
  sheetAcross,
  viewImage,
  visualSignature,
} from './image-ops.js';
import { visualDistance, visualMatchConfig } from './visual-match.js';

const LIMITS: ImageLimits = imageLimits(DEFAULT_SETTINGS.media);
const MATCH = visualMatchConfig(DEFAULT_SETTINGS.media);

describe('imageLimits', () => {
  it('turns the settings into byte and pixel limits', () => {
    expect(LIMITS).toEqual({
      decodeBudgetBytes: 83_886_080,
      stillMaxPixels: 100_000_000,
      timeoutSec: 10,
    });
  });
});

describe('probePicture', () => {
  it('reports every page, delay and the loop while checking only the first page', async () => {
    const gif = await animatedGif({ ...noiseFrames(4), delays: [100, 150, 200, 250], loop: 3 });
    // 60×40 = 2400 pixels per frame, 9600 for all four: a limit between the two passes.
    const probe = await probePicture(gif, { ...LIMITS, stillMaxPixels: 3000 });
    expect(probe).toEqual({
      format: 'gif',
      width: 60,
      frameHeight: 40,
      frames: 4,
      delaysMs: [100, 150, 200, 250],
      loop: 3,
    });
    await expect(probePicture(gif, { ...LIMITS, stillMaxPixels: 2000 })).rejects.toBeInstanceOf(
      PixelLimitError,
    );
  });

  it('reports a still picture as one frame without delays', async () => {
    const probe = await probePicture(await solidPng(30, 20, [1, 2, 3]), LIMITS);
    expect(probe).toMatchObject({ format: 'png', width: 30, frameHeight: 20, frames: 1 });
    expect(probe.delaysMs).toBeNull();
  });

  it('refuses a progressive picture that does not fit the decode budget', async () => {
    const raw = { width: 200, height: 100, channels: 3 as const };
    const picture = () => sharp(Buffer.alloc(60_000, 90), { raw });
    const jpeg = (progressive: boolean, chromaSubsampling: string) =>
      picture().jpeg({ progressive, chromaSubsampling }).toBuffer();
    const cases: Array<[Buffer, number]> = [
      [await jpeg(true, '4:2:0'), 60_000],
      [await picture().png({ progressive: true }).toBuffer(), 60_000],
      // Two bytes for each coefficient, and for each sample of a 16-bit PNG.
      [await jpeg(true, '4:4:4'), 120_000],
      [await picture().toColourspace('rgb16').png({ progressive: true }).toBuffer(), 120_000],
    ];
    const view = { longSide: 50, jpegQuality: 80 };
    for (const [buf, bytes] of cases) {
      const small = { ...LIMITS, decodeBudgetBytes: bytes - 1 };
      await expect(probePicture(buf, small)).rejects.toBeInstanceOf(PixelLimitError);
      await expect(viewImage(buf, view, small)).rejects.toBeInstanceOf(PixelLimitError);
      await expect(visualSignature(buf, small)).rejects.toBeInstanceOf(PixelLimitError);
      const enough = { ...LIMITS, decodeBudgetBytes: bytes };
      expect(await probePicture(buf, enough)).toMatchObject({ width: 200 });
      expect((await viewImage(buf, view, enough)).byteLength).toBeGreaterThan(0);
    }
    // An ordinary JPEG is shrunk while it is read.
    const small = { ...LIMITS, decodeBudgetBytes: 1 };
    expect(await probePicture(await jpeg(false, '4:4:4'), small)).toMatchObject({ width: 200 });
  });

  it('turns corrupt bytes into ImageProcessError', async () => {
    const corrupt = Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.alloc(30, 7)]);
    await expect(probePicture(corrupt, LIMITS)).rejects.toBeInstanceOf(ImageProcessError);
  });
});

describe('decode budget', () => {
  it('refuses frames that are over the budget together before decoding them', async () => {
    // 200×100×4 bytes per frame, 10 frames: 800 000 bytes.
    const gif = await animatedGif({ ...noiseFrames(10), width: 200, height: 100 });
    const probe = await probePicture(gif, LIMITS);
    const limits = { ...LIMITS, decodeBudgetBytes: 799_999 };
    expect(() => assertDecodeBudget(probe, probe.frames, limits.decodeBudgetBytes)).toThrow(
      DecodeBudgetError,
    );
    expect(() => assertDecodeBudget(probe, probe.frames, 800_000)).not.toThrow();
    // The message is ours, not libvips' pixel limit: nothing was decoded.
    const underOneFrame = { ...LIMITS, decodeBudgetBytes: 79_999 };
    await expect(
      sampleFrames(gif, probe, { count: 12, longSide: 512, jpegQuality: 85 }, underOneFrame),
    ).rejects.toThrow(/Decoding 1 frames of 200×100/);
  });

  it('signs and views a still larger than the animation budget allows', async () => {
    // 1200×1000 = 1.2 Mpx: over a 4 MB budget (1 Mpx), under a 2 Mpx still limit.
    const still = await gradientPng(1200, 1000, [0, 40, 80], [250, 200, 10]);
    const limits = { decodeBudgetBytes: 4_000_000, stillMaxPixels: 2_000_000, timeoutSec: 10 };
    const probe = await probePicture(still, limits);
    expect(() => assertDecodeBudget(probe, 1, limits.decodeBudgetBytes)).toThrow(DecodeBudgetError);
    const signature = await visualSignature(still, limits);
    expect(signature.dhashHex).toMatch(/^[0-9a-f]{16}$/);
    const view = await viewImage(still, { longSide: 512, jpegQuality: 85 }, limits);
    expect(await sharp(view).metadata()).toMatchObject({ format: 'jpeg', width: 512 });
  });

  it('refuses a still above the pixel limit', async () => {
    const still = await solidPng(200, 100, [9, 9, 9]);
    const limits = { ...LIMITS, stillMaxPixels: 19_999 };
    await expect(probePicture(still, limits)).rejects.toBeInstanceOf(PixelLimitError);
    await expect(visualSignature(still, limits)).rejects.toBeInstanceOf(PixelLimitError);
    await expect(
      viewImage(still, { longSide: 512, jpegQuality: 85 }, limits),
    ).rejects.toBeInstanceOf(PixelLimitError);
  });
});

describe('visualSignature', () => {
  it('keeps a near copy within the thresholds and unrelated pictures outside them', async () => {
    const original = await noiseImage(11);
    const copy = await nearCopy(original);
    const a = await visualSignature(original, LIMITS);
    const b = await visualSignature(copy, LIMITS);
    expect(visualDistance(a, b, MATCH)).not.toBeNull();
    expect(hammingHex(a.dhashHex, b.dhashHex)).toBeLessThanOrEqual(MATCH.maxBits);
    expect(maxChannelDelta(a.avgRgb, b.avgRgb)).toBeLessThanOrEqual(MATCH.maxRgbDelta);
    for (const seed of [12, 13, 14, 15]) {
      const other = await visualSignature(await noiseImage(seed), LIMITS);
      expect(visualDistance(a, other, MATCH)).toBeNull();
    }
  });

  it('flattens transparency on white, so a sticker matches its copy saved on white', async () => {
    const { transparent, onWhite } = await transparentSticker(21);
    const a = await visualSignature(transparent, LIMITS);
    const b = await visualSignature(onWhite, LIMITS);
    expect(visualDistance(a, b, MATCH)).not.toBeNull();
    expect(maxChannelDelta(a.avgRgb, b.avgRgb)).toBeLessThanOrEqual(2);
  });

  it('gives a blank first frame no spread, and signs only the first frame', async () => {
    const blankFirst = await animatedGif({
      frames: [[255, 255, 255], { seed: 3 }, { seed: 4 }],
      delays: [100, 100, 100],
    });
    const signature = await visualSignature(blankFirst, LIMITS);
    expect(signature).toEqual({
      dhashHex: '0000000000000000',
      avgRgb: [255, 255, 255],
      greyStdev: 0,
    });
    expect((await visualSignature(await noiseImage(5), LIMITS)).greyStdev).toBeGreaterThan(
      MATCH.minStdev,
    );
  });
});

describe('animatedWebpToGif', () => {
  const toGif = (webp: Buffer, probe: PictureProbe, limits = LIMITS) =>
    animatedWebpToGif(webp, probe, limits, Date.now() + 30_000, Date);

  it('keeps the frame count, the rounded delays and the loop', async () => {
    const webp = await animatedWebp({
      frames: [{ seed: 1 }, { seed: 2 }, { seed: 4 }, { alphaSeed: 3 }],
      delays: [100, 155, 203, 14],
      loop: 2,
    });
    const probe = await probePicture(webp, LIMITS);
    expect(probe).toMatchObject({ format: 'webp', frames: 4 });
    const gif = await toGif(webp, probe);
    const out = await probePicture(gif, LIMITS);
    expect(out).toMatchObject({
      format: 'gif',
      width: 60,
      frameHeight: 40,
      frames: 4,
      delaysMs: [100, 160, 200, 20],
      loop: 2,
    });
  });

  it('gives frames of 10 ms or less the 100 ms players show them for', async () => {
    const webp = withWebpFrameDurations(await animatedWebp(noiseFrames(4)), 0);
    const probe = await probePicture(webp, LIMITS);
    expect(probe.delaysMs).toEqual([0, 0, 0, 0]);
    const gif = await toGif(webp, probe);
    expect((await probePicture(gif, LIMITS)).delaysMs).toEqual([100, 100, 100, 100]);
  });

  it('converts an animation of one frame to a one-frame GIF', async () => {
    const webp = await oneFrameAnimatedWebp({ seed: 5 });
    const probe = await probePicture(webp, LIMITS);
    expect(probe).toMatchObject({ format: 'webp', frames: 1, delaysMs: [100] });
    const gif = await toGif(webp, probe);
    expect(await probePicture(gif, LIMITS)).toMatchObject({
      format: 'gif',
      width: 60,
      frameHeight: 40,
      frames: 1,
    });
  });

  it('refuses a picture that is not an animated WebP', async () => {
    const gif = await animatedGif(noiseFrames(3));
    await expect(toGif(gif, await probePicture(gif, LIMITS))).rejects.toThrow(
      /Not an animated WebP/,
    );
    const still = await sharp(await noiseImage(6))
      .webp()
      .toBuffer();
    await expect(toGif(still, await probePicture(still, LIMITS))).rejects.toThrow(
      /Not an animated WebP/,
    );
  });

  it('converts an animation over the decode budget in windows, into the same GIF', async () => {
    const webp = await animatedWebp({
      frames: [
        { seed: 1 },
        { alphaSeed: 2 },
        [200, 30, 30],
        { alphaSeed: 3 },
        { seed: 4 },
        [30, 30, 200],
      ],
      delays: Array.from({ length: 6 }, () => 100),
      width: 200,
      height: 100,
    });
    const probe = await probePicture(webp, LIMITS);
    expect(probe.frames).toBe(6);
    const whole = await toGif(webp, probe);
    // 200×100×4 bytes per frame: four frames at a time.
    const windowed = await toGif(webp, probe, { ...LIMITS, decodeBudgetBytes: 4 * 80_000 });
    expect(windowed.equals(whole)).toBe(true);
    // What sharp makes of the whole file at once, so nothing is lost by holding the frames apart.
    const direct = await sharp(webp, { animated: true })
      .gif({ reuse: false, dither: 1, keepDuplicateFrames: true })
      .toBuffer();
    expect(windowed.equals(direct)).toBe(true);
  });

  it('gives up when the frames held are over the budget, or the time is over', async () => {
    const webp = await animatedWebp({ ...noiseFrames(10), width: 200, height: 100 });
    const probe = await probePicture(webp, LIMITS);
    await expect(
      toGif(webp, probe, { ...LIMITS, decodeBudgetBytes: 80_000 }),
    ).rejects.toBeInstanceOf(DecodeBudgetError);
    await expect(
      animatedWebpToGif(webp, probe, LIMITS, 1_000, { now: () => 1_000 }),
    ).rejects.toBeInstanceOf(ImageProcessError);
  });
});

describe('sampleFrames and contactSheet', () => {
  it('samples frames evenly, flattened on white and fitted to the long side', async () => {
    const gif = await animatedGif({ ...noiseFrames(20), width: 300, height: 200 });
    const probe = await probePicture(gif, LIMITS);
    const sampled = await sampleFrames(
      gif,
      probe,
      { count: 12, longSide: 150, jpegQuality: 85 },
      LIMITS,
    );
    expect(sampled.frames).toHaveLength(12);
    expect(sampled).toMatchObject({ width: 150, height: 100 });
    const meta = await sharp(sampled.frames[0]).metadata();
    expect(meta).toMatchObject({ format: 'jpeg', width: 150, height: 100, hasAlpha: false });

    // Never enlarged.
    const small = await sampleFrames(
      gif,
      probe,
      { count: 3, longSide: 1024, jpegQuality: 85 },
      LIMITS,
    );
    expect(small.frames).toHaveLength(3);
    expect(small).toMatchObject({ width: 300, height: 200 });
  });

  it('samples an animation over the decode budget in windows, with the same frames', async () => {
    const gif = await animatedGif({ ...noiseFrames(20), width: 200, height: 100 });
    const probe = await probePicture(gif, LIMITS);
    const sample = (decodeBudgetBytes: number) =>
      sampleFrames(
        gif,
        probe,
        { count: 6, longSide: 150, jpegQuality: 85 },
        { ...LIMITS, decodeBudgetBytes },
      );
    const whole = await sample(20 * 80_000);
    expect(whole.frames).toHaveLength(6);
    // The six are different pictures, so a frame read from the wrong page would show.
    expect(new Set(whole.frames.map((f) => f.toString('base64'))).size).toBe(6);
    // Seven frames at a time, then one.
    expect(await sample(7 * 80_000)).toEqual(whole);
    expect(await sample(80_000)).toEqual(whole);
  });

  it('lays out a contact sheet sheetAcross(k) per row with a 4-pixel gap', async () => {
    const gif = await animatedGif({ ...noiseFrames(12), width: 120, height: 80 });
    const probe = await probePicture(gif, LIMITS);
    const { frames } = await sampleFrames(
      gif,
      probe,
      { count: 12, longSide: 1024, jpegQuality: 85 },
      LIMITS,
    );
    expect(sheetAcross(12)).toBe(4);
    const sheet = await contactSheet(frames, { cellLongSide: 60, jpegQuality: 85 }, LIMITS);
    // 4 across × 3 rows of 60×40 cells.
    expect(await sharp(sheet).metadata()).toMatchObject({
      format: 'jpeg',
      width: 4 * 60 + 3 * 4,
      height: 3 * 40 + 2 * 4,
    });
    expect([1, 2, 3, 4, 5, 9, 10].map(sheetAcross)).toEqual([1, 2, 2, 2, 3, 3, 4]);
  });
});

describe('an SVG', () => {
  it('is refused before anything of it is drawn', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>');
    await expect(sharp(svg).metadata()).rejects.toThrow('unsupported image format');
    await expect(probePicture(svg, LIMITS)).rejects.toThrow(ImageProcessError);
  });
});

describe('viewImage', () => {
  it('shrinks to the long side and never enlarges', async () => {
    const tall = await gradientPng(300, 900);
    const shrunk = await viewImage(tall, { longSide: 600, jpegQuality: 85 }, LIMITS);
    expect(await sharp(shrunk).metadata()).toMatchObject({
      format: 'jpeg',
      width: 200,
      height: 600,
    });
    const small = await viewImage(tall, { longSide: 2048, jpegQuality: 85 }, LIMITS);
    expect(await sharp(small).metadata()).toMatchObject({ width: 300, height: 900 });
  });

  it('shows the first frame of an animation, flattened on white', async () => {
    const gif = await animatedGif({ frames: [{ alphaSeed: 1 }, { seed: 2 }], delays: [100, 100] });
    const view = await viewImage(gif, { longSide: 1536, jpegQuality: 85 }, LIMITS);
    const meta = await sharp(view).metadata();
    expect(meta).toMatchObject({ format: 'jpeg', width: 60, height: 40, hasAlpha: false });
    // The transparent right half reads as white.
    const { data } = await sharp(view)
      .extract({ left: 50, top: 10, width: 4, height: 4 })
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(Math.min(...data)).toBeGreaterThan(240);
  });
});
