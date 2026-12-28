import sharp, { type Sharp } from 'sharp';

/** Pictures generated in-test with sharp, so no binary fixture is checked in. */

export type RgbTuple = readonly [number, number, number];

/** A deterministic PRNG (mulberry32), so a seed always gives the same picture. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function solidRaw(width: number, height: number, rgb: RgbTuple): Buffer {
  const buf = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    buf[i * 3] = rgb[0];
    buf[i * 3 + 1] = rgb[1];
    buf[i * 3 + 2] = rgb[2];
  }
  return buf;
}

export function solidPng(width: number, height: number, rgb: RgbTuple): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: { r: rgb[0], g: rgb[1], b: rgb[2] } },
  })
    .png()
    .toBuffer();
}

/** A horizontal gradient from `from` to `to`. */
export function gradientPng(
  width: number,
  height: number,
  from: RgbTuple = [0, 0, 0],
  to: RgbTuple = [255, 255, 255],
  format: 'png' | 'jpeg' = 'png',
): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const t = width === 1 ? 0 : x / (width - 1);
      for (let c = 0; c < 3; c++) {
        raw[(y * width + x) * 3 + c] = Math.round(
          (from[c] ?? 0) + ((to[c] ?? 0) - (from[c] ?? 0)) * t,
        );
      }
    }
  }
  const img = sharp(raw, { raw: { width, height, channels: 3 } });
  return (format === 'png' ? img.png() : img.jpeg({ quality: 95 })).toBuffer();
}

/**
 * Low-frequency noise from a seed: a coarse grid of random colours scaled up smoothly, so its
 * dHash is stable under recompression and resizing while two seeds look unrelated.
 */
export async function noiseRaw(seed: number, width: number, height: number): Promise<Buffer> {
  const rand = prng(seed);
  const gw = 6;
  const gh = 5;
  const grid = Buffer.alloc(gw * gh * 3);
  for (let i = 0; i < grid.length; i++) grid[i] = Math.floor(rand() * 256);
  return sharp(grid, { raw: { width: gw, height: gh, channels: 3 } })
    .resize(width, height, { fit: 'fill', kernel: 'cubic' })
    .raw()
    .toBuffer();
}

export async function noiseImage(
  seed: number,
  opts: { width?: number; height?: number; format?: 'png' | 'jpeg' } = {},
): Promise<Buffer> {
  const width = opts.width ?? 200;
  const height = opts.height ?? 160;
  const img = sharp(await noiseRaw(seed, width, height), { raw: { width, height, channels: 3 } });
  return (opts.format === 'jpeg' ? img.jpeg({ quality: 90 }) : img.png()).toBuffer();
}

/** What a member's repost often is: resized, slightly shifted in colour, saved as JPEG. */
export async function nearCopy(buf: Buffer): Promise<Buffer> {
  const meta = await sharp(buf).metadata();
  const width = Math.round((meta.width ?? 100) * 0.9);
  return sharp(buf)
    .flatten({ background: '#ffffff' })
    .resize({ width })
    .modulate({ brightness: 1.02 })
    .jpeg({ quality: 82 })
    .toBuffer();
}

/**
 * A seeded noise picture on a transparent background (an opaque square in the middle), and the
 * same picture saved on white.
 */
export async function transparentSticker(
  seed: number,
  size = 160,
): Promise<{ transparent: Buffer; onWhite: Buffer }> {
  const inner = Math.round(size * 0.6);
  const noise = await noiseRaw(seed, inner, inner);
  const rgba = Buffer.alloc(size * size * 4);
  const offset = Math.round((size - inner) / 2);
  for (let y = 0; y < inner; y++) {
    for (let x = 0; x < inner; x++) {
      const src = (y * inner + x) * 3;
      const dst = ((y + offset) * size + (x + offset)) * 4;
      rgba[dst] = noise[src] ?? 0;
      rgba[dst + 1] = noise[src + 1] ?? 0;
      rgba[dst + 2] = noise[src + 2] ?? 0;
      rgba[dst + 3] = 255;
    }
  }
  const transparent = await sharp(rgba, { raw: { width: size, height: size, channels: 4 } })
    .png()
    .toBuffer();
  const onWhite = await sharp(transparent)
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 90 })
    .toBuffer();
  return { transparent, onWhite };
}

/** One frame per entry: a solid colour, or a seed for a noise frame. */
export type FrameSpec = RgbTuple | { seed: number } | { alphaSeed: number };

async function frameRaw(spec: FrameSpec, width: number, height: number): Promise<Buffer> {
  const rgba = Buffer.alloc(width * height * 4);
  if ('alphaSeed' in spec) {
    // The left half is noise, the right half transparent.
    const noise = await noiseRaw(spec.alphaSeed, width, height);
    for (let i = 0; i < width * height; i++) {
      const transparent = i % width >= width / 2;
      rgba[i * 4] = noise[i * 3] ?? 0;
      rgba[i * 4 + 1] = noise[i * 3 + 1] ?? 0;
      rgba[i * 4 + 2] = noise[i * 3 + 2] ?? 0;
      rgba[i * 4 + 3] = transparent ? 0 : 255;
    }
    return rgba;
  }
  const rgb =
    'seed' in spec ? await noiseRaw(spec.seed, width, height) : solidRaw(width, height, spec);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = rgb[i * 3] ?? 0;
    rgba[i * 4 + 1] = rgb[i * 3 + 1] ?? 0;
    rgba[i * 4 + 2] = rgb[i * 3 + 2] ?? 0;
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

export interface AnimationSpec {
  frames: readonly FrameSpec[];
  /** One delay per frame, in milliseconds. */
  delays: readonly number[];
  loop?: number;
  width?: number;
  height?: number;
}

async function animationStrip(spec: AnimationSpec): Promise<Sharp> {
  const width = spec.width ?? 60;
  const height = spec.height ?? 40;
  if (spec.delays.length !== spec.frames.length) throw new Error('One delay per frame');
  const frames = await Promise.all(spec.frames.map((f) => frameRaw(f, width, height)));
  return sharp(Buffer.concat(frames), {
    raw: { width, height: height * frames.length, channels: 4, pageHeight: height },
  });
}

export async function animatedGif(spec: AnimationSpec): Promise<Buffer> {
  return (await animationStrip(spec))
    .gif({ delay: [...spec.delays], loop: spec.loop ?? 0, keepDuplicateFrames: true })
    .toBuffer();
}

export async function animatedWebp(spec: AnimationSpec): Promise<Buffer> {
  return (await animationStrip(spec))
    .webp({ delay: [...spec.delays], loop: spec.loop ?? 0, lossless: true })
    .toBuffer();
}

/**
 * An animated WebP container (VP8X with the animation flag) holding a single ANMF frame, which
 * sharp reads as one page. Some encoders write such files; sharp writes a one-page image as a
 * still, so the second frame of a two-frame animation is cut out.
 */
export async function oneFrameAnimatedWebp(frame: FrameSpec): Promise<Buffer> {
  // The encoder merges identical frames, so the frame cut out is a different, solid one.
  const webp = await animatedWebp({ frames: [frame, [255, 0, 255]], delays: [100, 100] });
  const frames: Array<{ offset: number; end: number }> = [];
  for (let offset = 12; offset + 8 <= webp.length; ) {
    const size = webp.readUInt32LE(offset + 4);
    const end = offset + 8 + size + (size % 2);
    if (webp.subarray(offset, offset + 4).toString('ascii') === 'ANMF') {
      frames.push({ offset, end });
    }
    offset = end;
  }
  const last = frames[1];
  if (frames.length !== 2 || last === undefined) throw new Error('Expected two ANMF chunks');
  const cut = Buffer.concat([webp.subarray(0, last.offset), webp.subarray(last.end)]);
  cut.writeUInt32LE(cut.length - 8, 4);
  return cut;
}

/**
 * The animated WebP with every ANMF frame's duration set to `durationMs`. sharp's encoder writes
 * durations of 10 ms or less as 100 ms, while other encoders write them as given.
 */
export function withWebpFrameDurations(webp: Buffer, durationMs: number): Buffer {
  const out = Buffer.from(webp);
  let patched = 0;
  for (let offset = 12; offset + 8 <= out.length; ) {
    const size = out.readUInt32LE(offset + 4);
    if (out.subarray(offset, offset + 4).toString('ascii') === 'ANMF') {
      // ANMF payload: X, Y, width − 1 and height − 1 (3 bytes each), then the 3-byte duration.
      out.writeUIntLE(durationMs, offset + 8 + 12, 3);
      patched += 1;
    }
    offset += 8 + size + (size % 2);
  }
  if (patched === 0) throw new Error('No ANMF chunk');
  return out;
}

/** `count` distinct noise frames, 100 ms each. */
export function noiseFrames(count: number, firstSeed = 1): AnimationSpec {
  return {
    frames: Array.from({ length: count }, (_, i) => ({ seed: firstSeed + i })),
    delays: Array.from({ length: count }, () => 100),
  };
}
