import fsp from 'node:fs/promises';
import type {
  FrameSheetOptions,
  TranscodeOptions,
  VideoProbe,
  VideoTool,
} from '../media/video-tool.js';

/** What a fake video file says about itself; FakeVideoTool probes and transcodes by it. */
export interface FakeVideoSpec {
  durationMs: number;
  width: number;
  height: number;
  codec: string | null;
  /** Makes otherwise equal specs different files. */
  tag?: string;
  /** Zero bytes appended, so a test can make the file as large as it needs. */
  padBytes?: number;
}

const MARKER = 'EKU-FAKE-VIDEO ';

/**
 * Bytes the media store takes for an MP4 (an `ftyp` box first) that carry their spec as JSON on
 * one line after a marker.
 */
export function fakeVideoBytes(spec: FakeVideoSpec): Buffer {
  const head = Buffer.alloc(12);
  head.writeUInt32BE(12, 0);
  head.write('ftypisom', 4, 'ascii');
  const { padBytes = 0, ...rest } = spec;
  return Buffer.concat([
    head,
    Buffer.from(`\n${MARKER}${JSON.stringify(rest)}\n`, 'utf8'),
    Buffer.alloc(padBytes),
  ]);
}

/** The spec of a fake video file; throws, as ffprobe does, for anything else. */
export function readFakeVideoSpec(bytes: Buffer): FakeVideoSpec {
  const text = bytes.toString('latin1');
  const start = text.indexOf(MARKER);
  if (start < 0) throw new Error('Invalid data found when processing input');
  const end = text.indexOf('\n', start);
  const json = Buffer.from(text.slice(start + MARKER.length, end), 'latin1').toString('utf8');
  return JSON.parse(json) as FakeVideoSpec;
}

export interface FakeTranscodeCall {
  input: string;
  output: string;
  opts: TranscodeOptions;
}

export interface FakeFrameSheetCall {
  input: string;
  opts: FrameSheetOptions;
}

export interface FakeExtractAudioCall {
  input: string;
  output: string;
  opts: { bitrateKbps: number; timeoutSec: number };
  signal: AbortSignal | undefined;
}

/** What one extractAudio call does: write that many bytes of fake Ogg, or throw. */
export type FakeExtractAudioResult = { bytes: number } | { error: Error };

/**
 * A VideoTool over fake video files: probing reads the spec in the file, and transcoding writes
 * the H.264 copy ffmpeg would make (short side min(opts.shortSide, source's) rounded down to
 * even, long side scaled to match and even). Tests script availability, failures, held
 * transcodes and the size of the output, and the size or failure of each audio extraction.
 */
export class FakeVideoTool implements VideoTool {
  isAvailable = true;
  /** Rejects every transcode while set. */
  transcodeError: Error | null = null;
  /** Bytes appended to each transcoded file. */
  outputPadBytes = 0;
  readonly probes: string[] = [];
  readonly transcodes: FakeTranscodeCall[] = [];
  readonly frameSheets: FakeFrameSheetCall[] = [];
  /** Rejects every frame sheet while set. */
  frameSheetError: Error | null = null;
  readonly audioExtractions: FakeExtractAudioCall[] = [];
  /** Results of the next extractAudio calls, in order; with none left, 1000 bytes are written. */
  readonly extractAudioResults: FakeExtractAudioResult[] = [];
  private held: Array<() => void> | null = null;

  available(): Promise<boolean> {
    return Promise.resolve(this.isAvailable);
  }

  async probe(absPath: string): Promise<VideoProbe> {
    this.probes.push(absPath);
    const spec = readFakeVideoSpec(await fsp.readFile(absPath));
    return {
      durationMs: spec.durationMs,
      width: spec.width,
      height: spec.height,
      videoCodec: spec.codec,
    };
  }

  async transcode(
    input: string,
    output: string,
    opts: TranscodeOptions,
    signal?: AbortSignal,
  ): Promise<void> {
    this.transcodes.push({ input, output, opts });
    if (this.held !== null) {
      const waiting = this.held;
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        waiting.push(resolve);
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    signal?.throwIfAborted();
    if (this.transcodeError !== null) throw this.transcodeError;
    const source = readFakeVideoSpec(await fsp.readFile(input));
    const landscape = source.width >= source.height;
    const sourceShort = landscape ? source.height : source.width;
    const sourceLong = landscape ? source.width : source.height;
    const short = Math.floor(Math.min(opts.shortSide, sourceShort) / 2) * 2;
    const long = Math.round((sourceLong * short) / sourceShort / 2) * 2;
    await fsp.writeFile(
      output,
      fakeVideoBytes({
        durationMs: source.durationMs,
        width: landscape ? long : short,
        height: landscape ? short : long,
        codec: 'h264',
        tag: `${source.tag ?? ''}:${opts.shortSide}p`,
        padBytes: this.outputPadBytes,
      }),
    );
  }

  async frameSheet(input: string, opts: FrameSheetOptions, signal?: AbortSignal): Promise<Buffer> {
    this.frameSheets.push({ input, opts });
    signal?.throwIfAborted();
    if (this.frameSheetError !== null) throw this.frameSheetError;
    const spec = readFakeVideoSpec(await fsp.readFile(input));
    return Buffer.from(`EKU-FAKE-SHEET ${spec.tag ?? ''}`, 'utf8');
  }

  async extractAudio(
    input: string,
    output: string,
    opts: { bitrateKbps: number; timeoutSec: number },
    signal?: AbortSignal,
  ): Promise<void> {
    this.audioExtractions.push({ input, output, opts, signal });
    signal?.throwIfAborted();
    // The input must exist, as ffmpeg would require.
    await fsp.access(input);
    const result = this.extractAudioResults.shift() ?? { bytes: 1000 };
    if ('error' in result) throw result.error;
    const head = Buffer.from('OggS', 'latin1');
    await fsp.writeFile(
      output,
      Buffer.concat([head, Buffer.alloc(Math.max(0, result.bytes - head.length))]),
    );
  }

  /** Transcodes started from now on wait until the returned function is called. */
  hold(): () => void {
    const waiting: Array<() => void> = [];
    this.held = waiting;
    return () => {
      if (this.held === waiting) this.held = null;
      for (const resolve of waiting.splice(0)) resolve();
    };
  }
}
