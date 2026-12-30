import os from 'node:os';
import type { Logger } from 'pino';
import { z } from 'zod';
import { childProcessEnv, type ProcessRunner } from '../util/child-process.js';

/** What the analysis records of a video. */
export interface VideoProbe {
  durationMs: number;
  width: number;
  height: number;
  /** codec_name of the first video stream; null when ffprobe does not name it. */
  videoCodec: string | null;
}

export interface TranscodeOptions {
  /**
   * Output short side (the height of a landscape or square video, the width of a portrait one);
   * a smaller source keeps its own. Rounded down to even either way.
   */
  shortSide: number;
  crf: number;
  audioKbps: number;
  timeoutSec: number;
}

export interface FrameSheetOptions {
  durationMs: number;
  /** Frames per row and rows; their product is how many frames are taken, evenly spread. */
  across: number;
  down: number;
  cellLongSide: number;
  timeoutSec: number;
}

/** The ffmpeg or ffprobe binary cannot be started. */
export class VideoToolMissingError extends Error {
  override name = 'VideoToolMissingError';
}

/** Probing and transcoding of stored videos, and the audio of downloaded ones. */
export interface VideoTool {
  /** Runs `-version` on both binaries once per process; the result is cached. */
  available(): Promise<boolean>;
  /** Throws for a file ffprobe cannot read, that has no video stream or whose frames are too big. */
  probe(absPath: string, timeoutSec: number, signal?: AbortSignal): Promise<VideoProbe>;
  /** Writes an H.264/AAC MP4 to `output`; throws on failure, timeout or abort. */
  transcode(
    input: string,
    output: string,
    opts: TranscodeOptions,
    signal?: AbortSignal,
  ): Promise<void>;
  /**
   * Frames of the whole video on one JPEG, left to right and top to bottom; throws on failure,
   * timeout or abort.
   */
  frameSheet(input: string, opts: FrameSheetOptions, signal?: AbortSignal): Promise<Buffer>;
  /**
   * Writes the first audio stream of `input` as mono 16 kHz Opus in Ogg to `output`; throws on
   * failure, timeout or abort.
   */
  extractAudio(
    input: string,
    output: string,
    opts: { bitrateKbps: number; timeoutSec: number },
    signal?: AbortSignal,
  ): Promise<void>;
}

const VERSION_CHECK_TIMEOUT_MS = 5000;

/**
 * A decoder holds several whole frames, so a file of a few hundred kilobytes with 12000×12000 frames
 * takes gigabytes. An 8K frame has 33 million pixels.
 */
const FRAME_PIXELS_MAX = 40_000_000;
/** Before the input of every command that decodes frames: the header of a file may name less. */
const PIXEL_LIMIT = ['-max_pixels', String(FRAME_PIXELS_MAX)] as const;

// A failure is reported with the end of stderr, where ffmpeg writes the reason.
const STDERR_TAIL_BYTES = 4096;

// ffprobe's JSON for one file is a few kilobytes; more means a file not worth reading.
const STDOUT_MAX_BYTES = 1_048_576;

// Twelve cells of 512 pixels are under a megabyte.
const SHEET_MAX_BYTES = 16_777_216;

const durationSchema = z.string().regex(/^[0-9]+(\.[0-9]+)?$/);

// ffprobe prints many more fields; only these are read.
const probeOutputSchema = z.object({
  format: z.object({ duration: durationSchema }),
  streams: z
    .array(
      z.object({
        codec_type: z.string().optional(),
        codec_name: z.string().min(1).optional(),
        // Some versions report 0 for frames over PIXEL_LIMIT.
        width: z.number().int().nonnegative().optional(),
        height: z.number().int().nonnegative().optional(),
      }),
    )
    .optional(),
});

/** ffprobe's `-print_format json -show_format -show_streams` output; throws when it does not fit. */
export function parseProbeOutput(stdout: string): VideoProbe {
  const parsed = probeOutputSchema.parse(JSON.parse(stdout));
  const video = parsed.streams?.find((s) => s.codec_type === 'video');
  if (video === undefined) throw new Error('ffprobe found no video stream');
  if (!video.width || !video.height) {
    throw new Error('ffprobe reported no size for the frames, or they are too big to decode');
  }
  return {
    durationMs: Math.round(Number(parsed.format.duration) * 1000),
    width: video.width,
    height: video.height,
    videoCodec: video.codec_name ?? null,
  };
}

/**
 * ffmpeg arguments for the describer's copy of a video: the first video stream (and the first
 * audio stream, if any) as H.264 with a short side of at most `shortSide`, mono AAC, moov atom
 * first. The short side is capped, not the height, so a portrait phone video keeps as many
 * pixels as a landscape one and its on-screen text stays legible. ffmpeg has rotated the frames
 * upright before the filter, so iw and ih are as shown. The short side is rounded down to even
 * and the long side scaled to an even size (-2), because libx264 with yuv420p refuses odd sizes
 * (a 640×359 recording); the quotes keep the commas inside if() and min() from splitting the
 * filter graph.
 */
export function transcodeArgs(input: string, output: string, opts: TranscodeOptions): string[] {
  const side = opts.shortSide;
  return [
    '-hide_banner',
    '-nostdin',
    '-y',
    ...PIXEL_LIMIT,
    '-i',
    input,
    '-map',
    '0:v:0',
    '-map',
    '0:a:0?',
    '-vf',
    `scale='if(gte(iw,ih),-2,trunc(min(${side},iw)/2)*2)':'if(gte(iw,ih),trunc(min(${side},ih)/2)*2,-2)'`,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    String(opts.crf),
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-ac',
    '1',
    '-b:a',
    `${opts.audioKbps}k`,
    '-movflags',
    '+faststart',
    output,
  ];
}

/**
 * ffmpeg arguments for a contact sheet on stdout. The frame rate that gives across × down frames
 * over the whole video picks them, and the tile filter leaves cells it has no frame for white.
 */
export function frameSheetArgs(input: string, opts: FrameSheetOptions): string[] {
  const { across, down, cellLongSide: side } = opts;
  const filters = [
    `fps=${across * down * 1000}/${opts.durationMs}`,
    `scale=${side}:${side}:force_original_aspect_ratio=decrease`,
    `tile=${across}x${down}:padding=4:color=white`,
  ];
  return [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'error',
    ...PIXEL_LIMIT,
    '-i',
    input,
    '-map',
    '0:v:0',
    '-vf',
    filters.join(','),
    '-frames:v',
    '1',
    '-c:v',
    'mjpeg',
    '-q:v',
    '3',
    '-f',
    'image2pipe',
    '-',
  ];
}

/**
 * ffmpeg arguments for a transcription's audio: the first audio stream as mono 16 kHz Opus in an
 * Ogg file, the format and rate speech models read.
 */
export function extractAudioArgs(input: string, output: string, bitrateKbps: number): string[] {
  return [
    '-hide_banner',
    '-nostdin',
    '-y',
    '-loglevel',
    'error',
    '-i',
    input,
    '-vn',
    '-ac',
    '1',
    '-ar',
    '16000',
    '-c:a',
    'libopus',
    '-b:a',
    `${bitrateKbps}k`,
    '-f',
    'ogg',
    output,
  ];
}

/**
 * Runs ffmpeg and ffprobe through the shared process runner: argument arrays, no shell, and only
 * the variables childProcessEnv keeps.
 */
export class FfmpegVideoTool implements VideoTool {
  private availability: Promise<boolean> | null = null;

  constructor(
    private readonly opts: {
      ffmpegPath: string;
      ffprobePath: string;
      run: ProcessRunner;
      logger: Logger;
    },
  ) {}

  available(): Promise<boolean> {
    this.availability ??= this.checkAvailable();
    return this.availability;
  }

  async probe(absPath: string, timeoutSec: number, signal?: AbortSignal): Promise<VideoProbe> {
    const stdout = await this.run(
      this.opts.ffprobePath,
      [
        '-v',
        'error',
        ...PIXEL_LIMIT,
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        absPath,
      ],
      { timeoutMs: timeoutSec * 1000, ...(signal ? { signal } : {}) },
    );
    const probe = parseProbeOutput(stdout.toString('utf8'));
    if (probe.width * probe.height > FRAME_PIXELS_MAX) {
      throw new Error(`Frames of ${probe.width}×${probe.height} are too big to decode`);
    }
    return probe;
  }

  async transcode(
    input: string,
    output: string,
    opts: TranscodeOptions,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.run(this.opts.ffmpegPath, transcodeArgs(input, output, opts), {
      timeoutMs: opts.timeoutSec * 1000,
      ...(signal ? { signal } : {}),
    });
  }

  async frameSheet(input: string, opts: FrameSheetOptions, signal?: AbortSignal): Promise<Buffer> {
    const sheet = await this.run(this.opts.ffmpegPath, frameSheetArgs(input, opts), {
      timeoutMs: opts.timeoutSec * 1000,
      maxStdoutBytes: SHEET_MAX_BYTES,
      ...(signal ? { signal } : {}),
    });
    if (sheet.byteLength === 0) throw new Error('ffmpeg took no frame of the video');
    return sheet;
  }

  async extractAudio(
    input: string,
    output: string,
    opts: { bitrateKbps: number; timeoutSec: number },
    signal?: AbortSignal,
  ): Promise<void> {
    await this.run(this.opts.ffmpegPath, extractAudioArgs(input, output, opts.bitrateKbps), {
      timeoutMs: opts.timeoutSec * 1000,
      ...(signal ? { signal } : {}),
    });
  }

  private async checkAvailable(): Promise<boolean> {
    for (const file of [this.opts.ffmpegPath, this.opts.ffprobePath]) {
      try {
        await this.run(file, ['-version'], { timeoutMs: VERSION_CHECK_TIMEOUT_MS });
      } catch (err) {
        this.opts.logger.warn({ err, path: file }, 'Video tool is not available');
        return false;
      }
    }
    return true;
  }

  /**
   * Resolves with stdout when the process exits 0. A timeout or an abort ends it; an abort
   * rejects with the signal's reason.
   */
  private async run(
    file: string,
    args: readonly string[],
    opts: { timeoutMs: number; maxStdoutBytes?: number; signal?: AbortSignal },
  ): Promise<Buffer> {
    const { maxStdoutBytes = STDOUT_MAX_BYTES } = opts;
    const res = await this.opts.run(file, {
      args,
      cwd: os.tmpdir(),
      env: childProcessEnv(process.env, process.platform),
      timeoutMs: opts.timeoutMs,
      maxStdoutBytes,
      maxStderrBytes: STDERR_TAIL_BYTES,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (res.spawnError) {
      if (res.spawnError.code === 'ENOENT') {
        throw new VideoToolMissingError(`${file} not found`, { cause: res.spawnError });
      }
      throw res.spawnError;
    }
    if (res.aborted) {
      const reason: unknown = opts.signal?.reason;
      throw reason instanceof Error ? reason : new Error(`${file} was aborted`);
    }
    if (res.timedOut) throw new Error(`${file} timed out after ${opts.timeoutMs} ms`);
    if (res.stdoutTruncated) throw new Error(`${file} wrote more than ${maxStdoutBytes} bytes`);
    if (res.exitCode !== 0) {
      throw new Error(`${file} exited with ${res.exitCode ?? res.signal}: ${res.stderr.trim()}`);
    }
    return res.stdout;
  }
}
