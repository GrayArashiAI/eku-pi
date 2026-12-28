const AVIF_HASINDEX = 0x10;
const AVIIF_KEYFRAME = 0x10;

function fourcc(code: string): Buffer {
  if (code.length !== 4) throw new Error(`FOURCC must be 4 characters: ${JSON.stringify(code)}`);
  return Buffer.from(code, 'ascii');
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
}

/** A RIFF chunk: id, little-endian size of the data, the data, a pad byte when the size is odd. */
function chunk(id: string, data: Buffer): Buffer {
  const parts = [fourcc(id), u32(data.length), data];
  if (data.length % 2 === 1) parts.push(Buffer.alloc(1));
  return Buffer.concat(parts);
}

/** A LIST (or the RIFF header itself): the size covers the form type and every child. */
function list(id: 'RIFF' | 'LIST', form: string, children: readonly Buffer[]): Buffer {
  const body = Buffer.concat([fourcc(form), ...children]);
  return Buffer.concat([fourcc(id), u32(body.length), body]);
}

/**
 * RIFF AVI 1.0 with one Motion JPEG video stream: every frame a '00dc' chunk in 'movi', an
 * 'idx1' index with offsets from the 'movi' form type, and AVIF_HASINDEX set. Gemini reads
 * this as a video, which is how an animation reaches it with every sampled frame shown.
 * Frames must be JPEGs that share width×height.
 */
export function buildMjpegAvi(
  frames: readonly Buffer[],
  opts: { width: number; height: number; fps: number },
): Buffer {
  if (frames.length === 0) throw new Error('An AVI needs at least one frame');
  for (const [name, value] of [
    ['width', opts.width],
    ['height', opts.height],
    ['fps', opts.fps],
  ] as const) {
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`AVI ${name} must be a positive integer: ${value}`);
    }
  }
  const maxFrameBytes = Math.max(...frames.map((f) => f.length + (f.length % 2)));

  const avih = Buffer.alloc(56);
  avih.writeUInt32LE(Math.round(1_000_000 / opts.fps), 0); // dwMicroSecPerFrame
  avih.writeUInt32LE(maxFrameBytes * opts.fps, 4); // dwMaxBytesPerSec
  avih.writeUInt32LE(0, 8); // dwPaddingGranularity
  avih.writeUInt32LE(AVIF_HASINDEX, 12); // dwFlags
  avih.writeUInt32LE(frames.length, 16); // dwTotalFrames
  avih.writeUInt32LE(0, 20); // dwInitialFrames
  avih.writeUInt32LE(1, 24); // dwStreams
  avih.writeUInt32LE(maxFrameBytes, 28); // dwSuggestedBufferSize
  avih.writeUInt32LE(opts.width, 32);
  avih.writeUInt32LE(opts.height, 36);
  // dwReserved[4] stay zero.

  const strh = Buffer.alloc(56);
  fourcc('vids').copy(strh, 0); // fccType
  fourcc('MJPG').copy(strh, 4); // fccHandler
  strh.writeUInt32LE(0, 8); // dwFlags
  strh.writeUInt16LE(0, 12); // wPriority
  strh.writeUInt16LE(0, 14); // wLanguage
  strh.writeUInt32LE(0, 16); // dwInitialFrames
  strh.writeUInt32LE(1, 20); // dwScale
  strh.writeUInt32LE(opts.fps, 24); // dwRate: frames per second is dwRate / dwScale
  strh.writeUInt32LE(0, 28); // dwStart
  strh.writeUInt32LE(frames.length, 32); // dwLength
  strh.writeUInt32LE(maxFrameBytes, 36); // dwSuggestedBufferSize
  strh.writeInt32LE(-1, 40); // dwQuality: default
  strh.writeUInt32LE(0, 44); // dwSampleSize: frames vary in size
  strh.writeInt16LE(0, 48); // rcFrame.left
  strh.writeInt16LE(0, 50); // rcFrame.top
  strh.writeInt16LE(opts.width, 52); // rcFrame.right
  strh.writeInt16LE(opts.height, 54); // rcFrame.bottom

  const strf = Buffer.alloc(40); // BITMAPINFOHEADER
  strf.writeUInt32LE(40, 0); // biSize
  strf.writeInt32LE(opts.width, 4);
  strf.writeInt32LE(opts.height, 8);
  strf.writeUInt16LE(1, 12); // biPlanes
  strf.writeUInt16LE(24, 14); // biBitCount
  fourcc('MJPG').copy(strf, 16); // biCompression
  strf.writeUInt32LE(opts.width * opts.height * 3, 20); // biSizeImage
  // biXPelsPerMeter, biYPelsPerMeter, biClrUsed and biClrImportant stay zero.

  const hdrl = list('LIST', 'hdrl', [
    chunk('avih', avih),
    list('LIST', 'strl', [chunk('strh', strh), chunk('strf', strf)]),
  ]);

  const frameChunks: Buffer[] = [];
  const index = Buffer.alloc(16 * frames.length);
  // Offsets count from the 'movi' form type, so the first chunk starts at 4.
  let offset = 4;
  frames.forEach((f, i) => {
    const c = chunk('00dc', f);
    fourcc('00dc').copy(index, i * 16);
    index.writeUInt32LE(AVIIF_KEYFRAME, i * 16 + 4);
    index.writeUInt32LE(offset, i * 16 + 8);
    index.writeUInt32LE(f.length, i * 16 + 12);
    frameChunks.push(c);
    offset += c.length;
  });

  return list('RIFF', 'AVI ', [hdrl, list('LIST', 'movi', frameChunks), chunk('idx1', index)]);
}
