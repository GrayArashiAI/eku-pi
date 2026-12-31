import sharp, { type Metadata, type ResizeOptions, type Sharp } from 'sharp';
import type { RuntimeSettings } from '../settings/runtime-settings.js';
import type { Clock } from '../util/clock.js';
import { errorText } from '../util/error-text.js';
import { dhashFromGrey9x8 } from './dhash.js';
import { pickByFps, pickUniform, playerDelays, roundGifDelays } from './frame-select.js';
import { isAnimatedWebp } from './store.js';
import type { Rgb } from './types.js';

// No picture here is an SVG, and a small one can keep librsvg busy for minutes before its format
// is known.
sharp.block({ operation: ['VipsForeignLoadSvg'] });

export interface ImageLimits {
  /** Multi-frame decodes: width × frame height × 4 × frames must stay within this. */
  decodeBudgetBytes: number;
  /** Single-frame opens: the first page's width × height must stay within this. */
  stillMaxPixels: number;
  timeoutSec: number;
}

export function imageLimits(media: RuntimeSettings['media']): ImageLimits {
  return {
    decodeBudgetBytes: media.decodeBudgetBytes,
    stillMaxPixels: media.stillMaxMegapixels * 1_000_000,
    timeoutSec: media.imageProcessTimeoutSec,
  };
}

export interface PictureProbe {
  format: 'png' | 'jpeg' | 'gif' | 'webp';
  width: number;
  frameHeight: number;
  frames: number;
  delaysMs: number[] | null;
  loop: number | null;
}

/** The frames that must be decoded together would take more memory than decodeBudgetBytes. */
export class DecodeBudgetError extends Error {
  override name = 'DecodeBudgetError';
}

/** The first frame is larger than stillMaxPixels, or too large to be held whole. */
export class PixelLimitError extends Error {
  override name = 'PixelLimitError';
}

/** Corrupt input, an unsupported format, or a sharp timeout. */
export class ImageProcessError extends Error {
  override name = 'ImageProcessError';
}

/** Whether an operation here failed on the picture itself. */
export function isImageError(err: unknown): boolean {
  return (
    err instanceof DecodeBudgetError ||
    err instanceof PixelLimitError ||
    err instanceof ImageProcessError
  );
}

const WHITE = { r: 255, g: 255, b: 255 };

// libvips' message when an input is larger than limitInputPixels.
const PIXEL_LIMIT_MESSAGE = 'exceeds pixel limit';

/**
 * Average colour and greyscale spread are taken from a copy this size: libvips shrinks on load,
 * so a 100-megapixel still never has to be decoded whole (a progressive one does, which
 * assertStillFits limits), and both values barely change with scale.
 */
const SIGNATURE_SAMPLE_LONG_SIDE = 256;

/** Space between the cells of a contact sheet, in pixels. */
const SHEET_SHIM = 4;

const PICTURE_FORMATS: ReadonlySet<string> = new Set(['png', 'jpeg', 'gif', 'webp']);

/** Runs a sharp operation and turns its errors into the classes above. */
async function run<T>(
  op: () => Promise<T>,
  overLimit: (message: string) => DecodeBudgetError | PixelLimitError,
): Promise<T> {
  try {
    return await op();
  } catch (err) {
    if (
      err instanceof DecodeBudgetError ||
      err instanceof PixelLimitError ||
      err instanceof ImageProcessError
    ) {
      throw err;
    }
    const message = errorText(err);
    if (message.includes(PIXEL_LIMIT_MESSAGE)) throw overLimit(message);
    throw new ImageProcessError(message, { cause: err });
  }
}

const toPixelLimit = (message: string) => new PixelLimitError(message);
const toDecodeBudget = (message: string) => new DecodeBudgetError(message);

/** Opens the first page only, so a still is checked against stillMaxPixels and nothing else. */
function openStill(buf: Buffer, limits: ImageLimits): Sharp {
  return sharp(buf, { limitInputPixels: limits.stillMaxPixels }).timeout({
    seconds: limits.timeoutSec,
  });
}

/**
 * What decoding a still holds at once. A baseline JPEG or a plain PNG is read in strips; a
 * progressive JPEG keeps two bytes for every coefficient and an interlaced PNG every sample,
 * however small the wanted copy.
 */
function assertStillFits(meta: Metadata, limits: ImageLimits): void {
  if (!meta.isProgressive || meta.width === undefined || meta.height === undefined) return;
  // With 4:2:0 the two colour planes have a quarter of the samples each: 1.5 samples a pixel.
  const isWide =
    meta.format === 'jpeg' ? meta.chromaSubsampling !== '4:2:0' : meta.depth !== 'uchar';
  const bytes = meta.width * meta.height * meta.channels * (isWide ? 2 : 1);
  if (bytes > limits.decodeBudgetBytes) {
    throw new PixelLimitError(
      `Decoding the progressive ${meta.width}×${meta.height} picture takes ${bytes} bytes, over ${limits.decodeBudgetBytes}`,
    );
  }
}

function fitLongSide(longSide: number): ResizeOptions {
  return { width: longSide, height: longSide, fit: 'inside', withoutEnlargement: true };
}

/**
 * A view of a stored picture with both sides from `min` to `max` pixels: itself when it has them,
 * otherwise a JPEG scaled to fit, on white where it is too narrow for that.
 */
export async function fitSides(view: Buffer, min: number, max: number): Promise<Buffer> {
  return run(async () => {
    const { width, height } = await sharp(view).metadata();
    const short = Math.min(width, height);
    const long = Math.max(width, height);
    if (short >= min && long <= max) return view;
    const scale = Math.min(max / long, Math.max(1, min / short));
    const side = (length: number) => Math.max(min, Math.round(length * scale));
    return sharp(view)
      .resize({ width: side(width), height: side(height), fit: 'contain', background: WHITE })
      .flatten({ background: WHITE })
      .jpeg({ quality: 90 })
      .toBuffer();
  }, toPixelLimit);
}

/**
 * Reads the header only, opened without `animated`: the first page's size is checked against
 * stillMaxPixels, while pages, delays and loop cover the whole file.
 */
export async function probePicture(buf: Buffer, limits: ImageLimits): Promise<PictureProbe> {
  const meta = await run(() => openStill(buf, limits).metadata(), toPixelLimit);
  if (meta.format === undefined || !PICTURE_FORMATS.has(meta.format)) {
    throw new ImageProcessError(`Not a supported picture format: ${meta.format}`);
  }
  if (meta.width === undefined || meta.height === undefined) {
    throw new ImageProcessError('Picture has no size');
  }
  assertStillFits(meta, limits);
  const frames = meta.pages ?? 1;
  if (meta.delay !== undefined && meta.delay.length !== frames) {
    throw new ImageProcessError(`${frames} frames but ${meta.delay.length} delays`);
  }
  return {
    format: meta.format as PictureProbe['format'],
    width: meta.width,
    // Without `animated`, libvips opens the first page, whose height is the frame height.
    frameHeight: meta.height,
    frames,
    delaysMs: meta.delay ?? null,
    loop: meta.loop ?? null,
  };
}

/** Throws DecodeBudgetError when decoding `frames` frames would exceed the budget. */
export function assertDecodeBudget(p: PictureProbe, frames: number, budgetBytes: number): void {
  const bytes = p.width * p.frameHeight * 4 * frames;
  if (bytes > budgetBytes) {
    throw new DecodeBudgetError(
      `Decoding ${frames} frames of ${p.width}×${p.frameHeight} takes ${bytes} bytes, over ${budgetBytes}`,
    );
  }
}

/**
 * The first frame flattened on white: a 64-bit dHash of its 9×8 greyscale (fit 'fill', libvips'
 * default lanczos3), its average colour, and the spread of its greyscale. Flattening makes a
 * transparent sticker look like its copy saved on white.
 */
export async function visualSignature(
  buf: Buffer,
  limits: ImageLimits,
): Promise<{ dhashHex: string; avgRgb: Rgb; greyStdev: number }> {
  assertStillFits(await run(() => openStill(buf, limits).metadata(), toPixelLimit), limits);
  const flat = () => openStill(buf, limits).autoOrient().flatten({ background: WHITE });
  const grey = await run(
    () =>
      flat().greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true }),
    toPixelLimit,
  );
  if (grey.info.channels !== 1 || grey.data.length !== 72) {
    throw new ImageProcessError(`Unexpected dHash input: ${grey.info.channels} channels`);
  }
  const sample = await run(
    () =>
      flat()
        .resize(fitLongSide(SIGNATURE_SAMPLE_LONG_SIDE))
        .toColourspace('srgb')
        .raw()
        .toBuffer({ resolveWithObject: true }),
    toPixelLimit,
  );
  const { width, height, channels } = sample.info;
  if (channels !== 3 || sample.data.length !== width * height * 3) {
    throw new ImageProcessError(`Unexpected colour sample: ${channels} channels`);
  }
  const sampleGrey = await run(
    () =>
      sharp(sample.data, { raw: { width, height, channels: 3 } })
        .greyscale()
        .raw()
        .toBuffer(),
    toPixelLimit,
  );
  return {
    dhashHex: dhashFromGrey9x8(grey.data),
    avgRgb: channelMeans(sample.data),
    greyStdev: stdev(sampleGrey),
  };
}

function channelMeans(rgb: Buffer): Rgb {
  let r = 0;
  let g = 0;
  let b = 0;
  for (let i = 0; i < rgb.length; i += 3) {
    r += rgb[i] ?? 0;
    g += rgb[i + 1] ?? 0;
    b += rgb[i + 2] ?? 0;
  }
  const n = rgb.length / 3;
  return [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
}

function stdev(values: Buffer): number {
  let sum = 0;
  for (const v of values) sum += v;
  const mean = sum / values.length;
  let sq = 0;
  for (const v of values) sq += (v - mean) ** 2;
  return Math.sqrt(sq / values.length);
}

/**
 * Animated WebP → animated GIF, because QQ refuses animated WebP from a bot and a converted copy
 * must keep one MD5 for recognition. Each frame gets its own palette (reuse false) with
 * Floyd–Steinberg dithering; duplicate frames, the loop count and the delays players show
 * (playerDelays), rounded for GIF, are kept.
 * "Animated" is the container's animation flag, so a one-frame animation becomes a one-frame GIF.
 * The frames are decoded in windows and held as PNGs, which the encoder reads one by one, so an
 * animation of any length is converted. Throws DecodeBudgetError when the PNGs are over the
 * budget, and ImageProcessError when `deadline` passes.
 */
export async function animatedWebpToGif(
  buf: Buffer,
  probe: PictureProbe,
  limits: ImageLimits,
  deadline: number,
  clock: Pick<Clock, 'now'>,
): Promise<Buffer> {
  if (probe.format !== 'webp' || !isAnimatedWebp(buf)) {
    throw new Error(`Not an animated WebP: ${probe.format} with ${probe.frames} frames`);
  }
  const delays = probe.delaysMs;
  if (delays === null) throw new ImageProcessError('Animated WebP without frame delays');
  const held = await holdFrames(
    buf,
    probe,
    Array.from({ length: probe.frames }, (_, index) => index),
    { longSide: Math.max(probe.width, probe.frameHeight), maxBytes: limits.decodeBudgetBytes },
    deadline,
    limits,
    clock,
  );
  const leftMs = deadline - clock.now();
  if (held === null || leftMs <= 0) throw new ImageProcessError('Out of time for the conversion');
  const [first] = held.pngs;
  return run(
    () =>
      // A join takes two pictures or more.
      (held.pngs.length === 1 ? sharp(first) : sharp(held.pngs, { join: { animated: true } }))
        .timeout({ seconds: Math.ceil(leftMs / 1000) })
        .gif({
          reuse: false,
          dither: 1,
          keepDuplicateFrames: true,
          delay: roundGifDelays(playerDelays(delays)),
          // Without a loop count the input's is kept.
          ...(probe.loop !== null ? { loop: probe.loop } : {}),
        })
        .toBuffer(),
    toDecodeBudget,
  );
}

/** Consecutive pages decoded together, from `first` to the last of the wanted `indices`. */
interface FrameWindow {
  first: number;
  indices: number[];
}

/**
 * The wanted frames (ascending) in windows that each stay within the decode budget, so an
 * animation too large to decode whole can still be read. Throws DecodeBudgetError when a single
 * frame is over it.
 */
function frameWindows(
  probe: PictureProbe,
  indices: readonly number[],
  limits: ImageLimits,
): FrameWindow[] {
  assertDecodeBudget(probe, 1, limits.decodeBudgetBytes);
  const most = Math.floor(limits.decodeBudgetBytes / (probe.width * probe.frameHeight * 4));
  const windows: FrameWindow[] = [];
  for (const index of indices) {
    const open = windows.at(-1);
    if (open !== undefined && index - open.first < most) open.indices.push(index);
    else windows.push({ first: index, indices: [index] });
  }
  return windows;
}

/** Decodes a window; the function returned opens one of its frames. */
async function decodeWindow(
  buf: Buffer,
  probe: PictureProbe,
  window: FrameWindow,
  limits: ImageLimits,
): Promise<(index: number) => Sharp> {
  const { first, indices } = window;
  const pages = (indices.at(-1) ?? first) - first + 1;
  const strip = await run(
    () =>
      sharp(buf, {
        page: first,
        pages,
        limitInputPixels: Math.floor(limits.decodeBudgetBytes / 4),
      })
        .timeout({ seconds: limits.timeoutSec })
        .toColourspace('srgb')
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true }),
    toDecodeBudget,
  );
  const { width, height, channels } = strip.info;
  if (width !== probe.width || height !== probe.frameHeight * pages || channels !== 4) {
    throw new ImageProcessError(
      `Decoded ${width}×${height}×${channels}, expected ${pages} frames of ${probe.width}×${probe.frameHeight}×4`,
    );
  }
  return (index) =>
    sharp(strip.data, { raw: { width, height, channels: 4 } })
      .timeout({ seconds: limits.timeoutSec })
      .extract({
        left: 0,
        top: (index - first) * probe.frameHeight,
        width,
        height: probe.frameHeight,
      });
}

/**
 * The frames pickUniform(frames, count) picks, flattened on white, fitted to the long side
 * (never enlarged) and encoded as JPEG each.
 */
export async function sampleFrames(
  buf: Buffer,
  probe: PictureProbe,
  opts: { count: number; longSide: number; jpegQuality: number },
  limits: ImageLimits,
): Promise<{ frames: Buffer[]; width: number; height: number }> {
  const frames: Buffer[] = [];
  let size: { width: number; height: number } | null = null;
  for (const window of frameWindows(probe, pickUniform(probe.frames, opts.count), limits)) {
    const frameAt = await decodeWindow(buf, probe, window, limits);
    for (const index of window.indices) {
      const out = await run(
        () =>
          frameAt(index)
            .flatten({ background: WHITE })
            .resize(fitLongSide(opts.longSide))
            .jpeg({ quality: opts.jpegQuality })
            .toBuffer({ resolveWithObject: true }),
        toDecodeBudget,
      );
      size = { width: out.info.width, height: out.info.height };
      frames.push(out.data);
    }
  }
  if (size === null) throw new ImageProcessError('No frame was sampled');
  return { frames, width: size.width, height: size.height };
}

/** Cells per row of a contact sheet of `frames` frames: as close to square as whole rows allow. */
export function sheetAcross(frames: number): number {
  return Math.ceil(Math.sqrt(frames));
}

/**
 * Frames fitted to cellLongSide (never enlarged), laid out sheetAcross(k) per row, left to right
 * and top to bottom, with a 4-pixel white gap, as one JPEG.
 */
export async function contactSheet(
  frames: readonly Buffer[],
  opts: { cellLongSide: number; jpegQuality: number },
  limits: ImageLimits,
): Promise<Buffer> {
  if (frames.length === 0) throw new Error('A contact sheet needs at least one frame');
  const cells: Buffer[] = [];
  for (const frame of frames) {
    cells.push(
      await run(
        () => openStill(frame, limits).resize(fitLongSide(opts.cellLongSide)).png().toBuffer(),
        toPixelLimit,
      ),
    );
  }
  return run(
    () =>
      sharp(cells, {
        join: { across: sheetAcross(frames.length), shim: SHEET_SHIM, background: WHITE },
      })
        .timeout({ seconds: limits.timeoutSec })
        .flatten({ background: WHITE })
        .jpeg({ quality: opts.jpegQuality })
        .toBuffer(),
    toPixelLimit,
  );
}

export interface GifLadder {
  /** The compressed GIF must be at most this many bytes. */
  maxBytes: number;
  /** Frames are dropped by time so the animation plays at most this rate. */
  maxFps: number;
  /** Long side of the first rung (a smaller source is never enlarged). */
  startLongSide: number;
  /** Long side of the last rung. */
  minLongSide: number;
  /** Each rung's long side is the previous one's times this. */
  stepRatio: number;
  /** Clock time after which no more decoding or encoding starts. */
  deadline: number;
}

/** Long sides of the rungs: startLongSide, then ×stepRatio (rounded down) per rung, ending at minLongSide. */
export function gifLadderSides(
  ladder: Pick<GifLadder, 'startLongSide' | 'minLongSide' | 'stepRatio'>,
): number[] {
  const { startLongSide, minLongSide, stepRatio } = ladder;
  if (!Number.isInteger(startLongSide) || startLongSide < 1) {
    throw new Error(`startLongSide must be a positive integer: ${startLongSide}`);
  }
  if (!Number.isInteger(minLongSide) || minLongSide < 1) {
    throw new Error(`minLongSide must be a positive integer: ${minLongSide}`);
  }
  if (!(stepRatio > 0 && stepRatio < 1))
    throw new Error(`stepRatio must be in (0, 1): ${stepRatio}`);
  const sides = [startLongSide];
  let side = startLongSide;
  // Rounding down keeps every step strictly smaller, so the ladder always ends.
  while (side > minLongSide) {
    side = Math.max(minLongSide, Math.floor(side * stepRatio));
    sides.push(side);
  }
  return sides;
}

/** Size of a width × height picture fitted inside `longSide` without enlarging. */
function fittedSize(width: number, height: number, longSide: number) {
  const scale = Math.min(1, longSide / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * The frames at `indices`, each fitted to `longSide` and held as PNG. null once the deadline
 * passes. Throws DecodeBudgetError when the PNGs take more than `maxBytes`.
 */
async function holdFrames(
  buf: Buffer,
  probe: PictureProbe,
  indices: readonly number[],
  { longSide, maxBytes }: { longSide: number; maxBytes?: number },
  deadline: number,
  limits: ImageLimits,
  clock: Pick<Clock, 'now'>,
): Promise<{ pngs: Buffer[]; width: number; height: number } | null> {
  const pngs: Buffer[] = [];
  let heldBytes = 0;
  let size: { width: number; height: number } | null = null;
  for (const window of frameWindows(probe, indices, limits)) {
    if (clock.now() >= deadline) return null;
    const frameAt = await decodeWindow(buf, probe, window, limits);
    for (const index of window.indices) {
      const out = await run(
        () =>
          frameAt(index).resize(fitLongSide(longSide)).png().toBuffer({ resolveWithObject: true }),
        toDecodeBudget,
      );
      size = { width: out.info.width, height: out.info.height };
      pngs.push(out.data);
      heldBytes += out.data.byteLength;
      if (maxBytes !== undefined && heldBytes > maxBytes) {
        throw new DecodeBudgetError(`${pngs.length} frames held take ${heldBytes} bytes`);
      }
    }
  }
  if (size === null) throw new ImageProcessError('No frame was kept');
  return { pngs, ...size };
}

/**
 * Compresses an animated GIF to fit maxBytes, for a send over QQ's inline upload limit. Frames
 * are first reduced to maxFps by the delays players show (playerDelays), so the variant plays at
 * the original's speed, and held as PNGs at startLongSide; then each rung fits
 * them to its long side and encodes a GIF, and the first rung within maxBytes wins. Each frame
 * is resized before the join, because a joined animation would be resized as one tall image.
 * A rung whose frames would take more than decodeBudgetBytes is skipped. null when no rung
 * fits or the deadline passes first.
 */
export async function compressGif(
  buf: Buffer,
  probe: PictureProbe,
  ladder: GifLadder,
  limits: ImageLimits,
  clock: Pick<Clock, 'now'>,
): Promise<Buffer | null> {
  if (probe.format !== 'gif' || probe.frames < 2) {
    throw new Error(`Not an animated GIF: ${probe.format} with ${probe.frames} frames`);
  }
  if (probe.delaysMs === null) throw new ImageProcessError('Animated GIF without frame delays');
  const sides = gifLadderSides(ladder);
  const kept = pickByFps(roundGifDelays(playerDelays(probe.delaysMs)), ladder.maxFps);
  const held = await holdFrames(
    buf,
    probe,
    kept.map((k) => k.index),
    { longSide: ladder.startLongSide },
    ladder.deadline,
    limits,
    clock,
  );
  if (held === null) return null;
  const delays = roundGifDelays(kept.map((k) => k.delayMs));
  for (const side of sides) {
    if (clock.now() >= ladder.deadline) return null;
    const size = fittedSize(held.width, held.height, side);
    if (held.pngs.length * size.width * size.height * 4 > limits.decodeBudgetBytes) continue;
    const frames: Buffer[] = [];
    for (const png of held.pngs) {
      frames.push(
        await run(
          () =>
            sharp(png)
              .timeout({ seconds: limits.timeoutSec })
              .resize(fitLongSide(side))
              .png()
              .toBuffer(),
          toDecodeBudget,
        ),
      );
    }
    const gif = await run(
      () =>
        sharp(frames, { join: { animated: true } })
          .timeout({ seconds: limits.timeoutSec })
          .gif({ delay: delays, ...(probe.loop !== null ? { loop: probe.loop } : {}) })
          .toBuffer(),
      toDecodeBudget,
    );
    if (gif.byteLength <= ladder.maxBytes) return gif;
  }
  return null;
}

/**
 * The first frame flattened on white, shrunk on load to a long side of at most `longSide` (never
 * enlarged), as JPEG: what a model sees of a still picture.
 */
export async function viewImage(
  buf: Buffer,
  opts: { longSide: number; jpegQuality: number },
  limits: ImageLimits,
): Promise<Buffer> {
  assertStillFits(await run(() => openStill(buf, limits).metadata(), toPixelLimit), limits);
  return run(
    () =>
      openStill(buf, limits)
        .autoOrient()
        .flatten({ background: WHITE })
        .resize(fitLongSide(opts.longSide))
        .jpeg({ quality: opts.jpegQuality })
        .toBuffer(),
    toPixelLimit,
  );
}
