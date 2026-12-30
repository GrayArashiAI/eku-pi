import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  childProcessEnv,
  createProcessRunner,
  type ProcessRunner,
  type RunProcessOptions,
} from '../util/child-process.js';
import { RealClock } from '../util/clock.js';
import { VirtualClock } from '../util/virtual-clock.js';
import {
  extractAudioArgs,
  FfmpegVideoTool,
  frameSheetArgs,
  parseProbeOutput,
  transcodeArgs,
  VideoToolMissingError,
} from './video-tool.js';

// A spy around the real spawn, to read the options each child is started with.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const logger = pino({ level: 'silent' });

const FFMPEG = process.env.FFMPEG_PATH ?? 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH ?? 'ffprobe';

// The transcode needs libx264, which some ffmpeg builds leave out.
const encoders =
  spawnSync(FFPROBE, ['-version'], { stdio: 'ignore' }).status === 0
    ? (spawnSync(FFMPEG, ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout ?? '')
    : '';
const hasFfmpeg = encoders.includes('libx264');
// Audio extraction needs libopus as well.
const hasOpus = hasFfmpeg && encoders.includes('libopus');

function probeJson(overrides: { format?: object; streams?: object[] } = {}): string {
  return JSON.stringify({
    streams: overrides.streams ?? [
      {
        index: 0,
        codec_name: 'h264',
        codec_type: 'video',
        width: 640,
        height: 360,
        pix_fmt: 'yuv420p',
        disposition: { default: 1 },
      },
      { index: 1, codec_name: 'aac', codec_type: 'audio', channels: 2 },
    ],
    format: overrides.format ?? {
      filename: 'in.mp4',
      nb_streams: 2,
      format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
      duration: '12.345000',
      size: '1700000',
    },
  });
}

describe('parseProbeOutput', () => {
  it('reads duration, size and codec from ffprobe JSON and ignores other fields', () => {
    expect(parseProbeOutput(probeJson())).toEqual({
      durationMs: 12_345,
      width: 640,
      height: 360,
      videoCodec: 'h264',
    });
  });

  it('takes the first video stream, after other streams, and allows streams without a type', () => {
    const probe = parseProbeOutput(
      probeJson({
        streams: [
          { index: 0, codec_type: 'data' },
          { index: 1 },
          { index: 2, codec_type: 'video', width: 320, height: 180 },
          { index: 3, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 },
        ],
      }),
    );
    expect(probe).toMatchObject({ width: 320, height: 180, videoCodec: null });
  });

  it('throws when the required fields are missing or malformed, or there is no video', () => {
    expect(() => parseProbeOutput('not json')).toThrow();
    expect(() => parseProbeOutput(probeJson({ format: { format_name: 'mp4' } }))).toThrow();
    expect(() => parseProbeOutput(probeJson({ format: { duration: 'N/A' } }))).toThrow();
    expect(() =>
      parseProbeOutput(probeJson({ streams: [{ codec_type: 'audio', codec_name: 'aac' }] })),
    ).toThrow(/no video stream/);
    expect(() =>
      parseProbeOutput(probeJson({ streams: [{ codec_type: 'video', codec_name: 'h264' }] })),
    ).toThrow(/no size/);
    expect(() =>
      parseProbeOutput(probeJson({ streams: [{ codec_type: 'video', width: 0, height: 360 }] })),
    ).toThrow();
  });
});

describe('extractAudioArgs', () => {
  it('writes the first audio stream as mono 16 kHz Opus in Ogg at the bitrate', () => {
    expect(extractAudioArgs('/tmp/r/BV1.m4a', '/tmp/r/audio.ogg', 24)).toEqual([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-loglevel',
      'error',
      '-i',
      '/tmp/r/BV1.m4a',
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'libopus',
      '-b:a',
      '24k',
      '-f',
      'ogg',
      '/tmp/r/audio.ogg',
    ]);
  });
});

describe('transcodeArgs', () => {
  it('maps the first video and optional audio stream to H.264 and mono AAC, capping the short side', () => {
    expect(
      transcodeArgs('/in/a.mov', '/tmp/b.mp4', {
        shortSide: 360,
        crf: 30,
        audioKbps: 48,
        timeoutSec: 300,
      }),
    ).toEqual([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-max_pixels',
      '40000000',
      '-i',
      '/in/a.mov',
      '-map',
      '0:v:0',
      '-map',
      '0:a:0?',
      '-vf',
      "scale='if(gte(iw,ih),-2,trunc(min(360,iw)/2)*2)':'if(gte(iw,ih),trunc(min(360,ih)/2)*2,-2)'",
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '30',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ac',
      '1',
      '-b:a',
      '48k',
      '-movflags',
      '+faststart',
      '/tmp/b.mp4',
    ]);
  });
});

describe('frameSheetArgs', () => {
  it('spreads the frames over the whole video and lays them out on one JPEG on stdout', () => {
    const args = frameSheetArgs('/in/a.mp4', {
      durationMs: 24_000,
      across: 4,
      down: 3,
      cellLongSide: 512,
      timeoutSec: 60,
    });
    expect(args[args.indexOf('-vf') + 1]).toBe(
      'fps=12000/24000,scale=512:512:force_original_aspect_ratio=decrease,tile=4x3:padding=4:color=white',
    );
    expect(args.slice(args.indexOf('-frames:v'))).toEqual([
      '-frames:v',
      '1',
      '-c:v',
      'mjpeg',
      '-q:v',
      '3',
      '-f',
      'image2pipe',
      '-',
    ]);
  });
});

describe('FfmpegVideoTool', () => {
  const missing = path.join(os.tmpdir(), 'eku-no-such-dir', 'ffmpeg-missing');

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is unavailable without the binaries, checks once, and reports them missing', async () => {
    const tool = new FfmpegVideoTool({
      ffmpegPath: missing,
      ffprobePath: missing,
      logger,
      run: createProcessRunner(new RealClock()),
    });
    const first = tool.available();
    expect(tool.available()).toBe(first);
    expect(await first).toBe(false);
    await expect(tool.probe('/x.mp4', 5)).rejects.toBeInstanceOf(VideoToolMissingError);
    await expect(
      tool.transcode('/x.mp4', '/y.mp4', { shortSide: 360, crf: 30, audioKbps: 48, timeoutSec: 5 }),
    ).rejects.toBeInstanceOf(VideoToolMissingError);
  });

  // Node stands in for the binaries: it rejects ffmpeg's options with a non-zero exit.
  const node = process.execPath;
  const opts = { shortSide: 360, crf: 30, audioKbps: 48, timeoutSec: 5 };

  it('reports a non-zero exit with the end of stderr', async () => {
    const tool = new FfmpegVideoTool({
      ffmpegPath: node,
      ffprobePath: node,
      logger,
      run: createProcessRunner(new RealClock()),
    });
    await expect(tool.transcode('/x.mp4', '/y.mp4', opts)).rejects.toThrow(
      /exited with .*-hide_banner/,
    );
  });

  it("starts the binaries with none of the server's other variables", async () => {
    vi.stubEnv('EKU_MASTER_KEY', 'master-key');
    vi.stubEnv('GEMINI_API_KEY', 'gemini-key');
    vi.mocked(spawn).mockClear();
    const tool = new FfmpegVideoTool({
      ffmpegPath: node,
      ffprobePath: node,
      logger,
      run: createProcessRunner(new RealClock()),
    });
    await expect(tool.transcode('/x.mp4', '/y.mp4', opts)).rejects.toThrow(/exited with/);
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
    const env = vi.mocked(spawn).mock.calls[0]?.[2]?.env;
    if (env === undefined) throw new Error('The child was started without an environment');
    const allowed =
      process.platform === 'win32'
        ? ['PATH', 'TZ', 'LANG', 'SYSTEMROOT', 'TEMP', 'TMP']
        : ['PATH', 'TZ', 'LANG'];
    const names = Object.keys(env).map((n) => (process.platform === 'win32' ? n.toUpperCase() : n));
    expect(names.filter((n) => !allowed.includes(n))).toEqual([]);
    expect(names).toContain('PATH');
    expect(Object.values(env)).not.toContain('master-key');
    expect(Object.values(env)).not.toContain('gemini-key');
  });

  it('extracts audio through the process runner with the child environment', async () => {
    vi.stubEnv('EKU_MASTER_KEY', 'master-key');
    const calls: Array<{ file: string; opts: RunProcessOptions }> = [];
    const run: ProcessRunner = async (file, runOpts) => {
      calls.push({ file, opts: runOpts });
      return {
        exitCode: 0,
        signal: null,
        stdout: Buffer.alloc(0),
        stderr: '',
        timedOut: false,
        aborted: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        spawnError: null,
      };
    };
    const tool = new FfmpegVideoTool({
      ffmpegPath: '/opt/ff',
      ffprobePath: '/opt/fp',
      logger,
      run,
    });
    const abort = new AbortController();
    await tool.extractAudio(
      '/r/in.m4a',
      '/r/audio.ogg',
      { bitrateKbps: 32, timeoutSec: 90 },
      abort.signal,
    );
    expect(calls).toEqual([
      {
        file: '/opt/ff',
        opts: {
          args: extractAudioArgs('/r/in.m4a', '/r/audio.ogg', 32),
          cwd: os.tmpdir(),
          env: childProcessEnv(process.env, process.platform),
          timeoutMs: 90_000,
          maxStdoutBytes: 1_048_576,
          maxStderrBytes: 4096,
          signal: abort.signal,
        },
      },
    ]);
    expect(Object.values(calls[0]?.opts.env ?? {})).not.toContain('master-key');
  });

  it('kills the process when the timeout passes or the signal aborts', async () => {
    const clock = new VirtualClock();
    const tool = new FfmpegVideoTool({
      ffmpegPath: node,
      ffprobePath: node,
      logger,
      run: createProcessRunner(clock),
    });
    const timedOut = tool.transcode('/x.mp4', '/y.mp4', opts);
    await clock.advanceBy(5000);
    await expect(timedOut).rejects.toThrow(/timed out after 5000 ms/);

    const abort = new AbortController();
    const stopped = new Error('stopped');
    const aborted = tool.transcode('/x.mp4', '/y.mp4', opts, abort.signal);
    abort.abort(stopped);
    await expect(aborted).rejects.toBe(stopped);
    await expect(tool.transcode('/x.mp4', '/y.mp4', opts, abort.signal)).rejects.toBe(stopped);
  });

  describe.runIf(hasFfmpeg)('with ffmpeg', () => {
    let dir: string;
    const tool = new FfmpegVideoTool({
      ffmpegPath: FFMPEG,
      ffprobePath: FFPROBE,
      logger,
      run: createProcessRunner(new RealClock()),
    });

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-video-'));
    });

    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    /** A 3 s MPEG-4 Part 2 clip with a sine tone: not H.264, so it needs a transcode. */
    function clip(name: string, size: string, rate = 10): string {
      const file = path.join(dir, name);
      const made = spawnSync(
        FFMPEG,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-f',
          'lavfi',
          '-i',
          `testsrc=duration=3:size=${size}:rate=${rate}`,
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=440:duration=3',
          '-c:v',
          'mpeg4',
          '-c:a',
          'aac',
          '-shortest',
          file,
        ],
        { encoding: 'utf8' },
      );
      expect(made.status, made.stderr).toBe(0);
      return file;
    }

    it('is available', async () => {
      expect(await tool.available()).toBe(true);
    });

    it('probes a clip and transcodes it to H.264 and mono AAC within the short side', async () => {
      const input = clip('in.mp4', '320x240');
      expect(await tool.probe(input, 15)).toMatchObject({
        width: 320,
        height: 240,
        videoCodec: 'mpeg4',
      });
      expect(Math.abs((await tool.probe(input, 15)).durationMs - 3000)).toBeLessThan(200);
      const output = path.join(dir, 'out.mp4');
      await tool.transcode(input, output, { ...opts, shortSide: 144, timeoutSec: 60 });
      expect(await tool.probe(output, 15)).toMatchObject({
        width: 192,
        height: 144,
        videoCodec: 'h264',
      });
    });

    it('reads no video whose frames would take too much memory', async () => {
      const input = clip('huge.mp4', '6400x6400', 1);
      await expect(tool.probe(input, 15)).rejects.toThrow(/too big to decode/);
      // The limit holds without the probe too.
      await expect(
        tool.transcode(input, path.join(dir, 'huge-out.mp4'), { ...opts, timeoutSec: 60 }),
      ).rejects.toThrow(/exited with/);
      await expect(
        tool.frameSheet(input, {
          durationMs: 3000,
          across: 2,
          down: 2,
          cellLongSide: 64,
          timeoutSec: 60,
        }),
      ).rejects.toThrow();
    }, 60_000);

    it('rounds an odd source height down to even', async () => {
      const input = clip('odd.mp4', '640x359');
      const output = path.join(dir, 'odd-out.mp4');
      await tool.transcode(input, output, { ...opts, timeoutSec: 60 });
      const probe = await tool.probe(output, 15);
      expect(probe).toMatchObject({ height: 358, videoCodec: 'h264' });
      expect(probe.width % 2).toBe(0);
    });

    it('caps the width of a portrait clip, its short side', async () => {
      const input = clip('portrait.mp4', '360x640');
      const output = path.join(dir, 'portrait-out.mp4');
      await tool.transcode(input, output, { ...opts, shortSide: 144, timeoutSec: 60 });
      expect(await tool.probe(output, 15)).toMatchObject({
        width: 144,
        height: 256,
        videoCodec: 'h264',
      });
    });

    it('puts frames from the whole clip on one JPEG, in order', async () => {
      const input = path.join(dir, 'fade.mp4');
      // Grows from black to white over its six seconds.
      const made = spawnSync(
        FFMPEG,
        [
          ...['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i'],
          'color=c=white:size=160x120:rate=10:duration=6,fade=t=in:st=0:d=6',
          ...['-c:v', 'mpeg4', '-q:v', '2', input],
        ],
        { encoding: 'utf8' },
      );
      expect(made.status, made.stderr).toBe(0);
      const sheet = await tool.frameSheet(input, {
        durationMs: 6000,
        across: 4,
        down: 3,
        cellLongSide: 80,
        timeoutSec: 60,
      });
      const { format, width, height } = await sharp(sheet).metadata();
      expect({ format, width, height }).toEqual({
        format: 'jpeg',
        width: 4 * 80 + 3 * 4,
        height: 3 * 60 + 2 * 4,
      });
      const brightness: number[] = [];
      for (let i = 0; i < 12; i += 1) {
        const cell = { left: (i % 4) * 84 + 20, top: Math.floor(i / 4) * 64 + 20 };
        const pixels = await sharp(sheet)
          .extract({ ...cell, width: 40, height: 20 })
          .greyscale()
          .raw()
          .toBuffer();
        brightness.push(pixels.reduce((sum, v) => sum + v, 0) / pixels.length);
      }
      expect(brightness).toEqual([...brightness].sort((a, b) => a - b));
      expect(new Set(brightness.map(Math.round)).size).toBe(12);
      expect(brightness[0]).toBeLessThan(40);
      expect(brightness[11]).toBeLessThan(254);
    });

    it.runIf(hasOpus)('extracts the audio of a clip as mono Opus in Ogg', async () => {
      const input = clip('speech.mp4', '160x120');
      const output = path.join(dir, 'audio.ogg');
      await tool.extractAudio(input, output, { bitrateKbps: 24, timeoutSec: 60 });
      const bytes = fs.readFileSync(output);
      expect(bytes.subarray(0, 4).toString('latin1')).toBe('OggS');
      const probed = spawnSync(
        FFPROBE,
        ['-v', 'error', '-print_format', 'json', '-show_streams', output],
        { encoding: 'utf8' },
      );
      const streams = (JSON.parse(probed.stdout) as { streams: object[] }).streams;
      expect(streams).toEqual([
        expect.objectContaining({
          codec_type: 'audio',
          codec_name: 'opus',
          channels: 1,
        }),
      ]);
    });
  });
});
