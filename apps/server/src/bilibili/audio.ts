import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from 'pino';
import type { VideoTool } from '../media/video-tool.js';
import type { ProviderErrorCategory } from '../providers/key-pool.js';
import {
  type RoleScope,
  RoleStepsFailedError,
  RoleUnavailableError,
} from '../providers/role-steps.js';
import type { TranscribeClient } from '../providers/transcribe/client.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock } from '../util/clock.js';
import { abortedByDeadline, stageTimeoutMs, type ToolTimeSlot } from '../util/tool-budget.js';
import { canonicalVideoUrl } from './ids.js';
import type { BiliResult, VideoInfo } from './service.js';
import type { YtDlpExit, YtDlpRunner } from './yt-dlp.js';

/** What the transcription prompt asks for when nobody speaks. */
const NO_SPEECH = '（没有人声）';
const AUDIO_FILE = 'audio.ogg';
const FORMAT_MISSING = /Requested format is not available/;

/** Why a transcription failed, as the agent is told. */
function reasonOf(category: ProviderErrorCategory | undefined): string {
  switch (category) {
    case 'rate_limit':
      return '请求太频繁';
    case 'auth':
    case 'billing':
      return '密钥或额度有问题';
    case 'timeout':
      return '超时';
    default:
      return '服务出错';
  }
}

function failed(reason: string): BiliResult<never> {
  return { ok: false, failure: 'transcribe_failed', message: reason };
}

/**
 * The fallback for videos without subtitles: yt-dlp downloads the audio only, ffmpeg compresses
 * it, and the model group's transcribe role writes it down. Each stage gets its own timeout,
 * capped by the turn's tool budget.
 */
export class AudioTranscriber {
  private ffmpegAvailable = false;

  constructor(
    private readonly opts: {
      runner: Pick<YtDlpRunner, 'run'>;
      video: VideoTool;
      transcribe: TranscribeClient;
      settings: AppSettingsService;
      clock: Clock;
      logger: Logger;
    },
  ) {}

  /** Reads ffmpeg's cached availability once; without ffmpeg there is no transcription. */
  async init(): Promise<void> {
    this.ffmpegAvailable = await this.opts.video.available();
  }

  available(modelGroupId: string): boolean {
    return this.ffmpegAvailable && this.opts.transcribe.isAvailable(modelGroupId);
  }

  async transcribe(
    video: VideoInfo,
    scope: RoleScope,
    time: ToolTimeSlot,
  ): Promise<BiliResult<string>> {
    const { clock } = this.opts;
    const s = this.opts.settings.get().bilibili;
    const maxMinutes = Math.floor(s.transcribeMaxDurationSec / 60);
    if (video.durationSec === null) {
      return {
        ok: false,
        failure: 'too_long',
        message: `不知道视频有多长，转写上限是 ${maxMinutes} 分钟。`,
      };
    }
    if (video.durationSec > s.transcribeMaxDurationSec) {
      return {
        ok: false,
        failure: 'too_long',
        message: `视频有 ${Math.ceil(video.durationSec / 60)} 分钟，超过了转写上限 ${maxMinutes} 分钟。`,
      };
    }
    const timeoutMs = stageTimeoutMs(s.audioTimeoutSec * 1000, time.deadline, clock.now());
    const url = canonicalVideoUrl({
      kind: 'video',
      bvid: video.id,
      aid: null,
      page: video.page,
      t: null,
    });
    const res = await this.opts.runner.run(
      {
        args: [
          '--no-playlist',
          '-f',
          // An AAC track when there is one: the FLAC and Dolby tracks a VIP login unlocks rank
          // first for `ba`, are many times larger and gain nothing once compressed for speech.
          'ba[acodec^=mp4a]/ba',
          '--max-filesize',
          String(s.audioMaxBytes),
          '-o',
          '%(id)s.%(ext)s',
          '--print',
          'after_move:filepath',
          url,
        ],
        mode: 'video',
        useLogin: true,
        timeoutMs,
        signal: time.signal,
      },
      (exit) => this.fromDownload(exit, scope, time),
    );
    if (res.ok) return res.value;
    if (res.failure === 'aborted' && time.signal.aborted) {
      if (abortedByDeadline(time.signal)) {
        return { ok: false, failure: 'timeout', message: 'the tool budget ran out' };
      }
      throw time.signal.reason;
    }
    if (res.failure === 'failed' && FORMAT_MISSING.test(res.message)) {
      return { ok: false, failure: 'no_audio', message: res.message };
    }
    return res;
  }

  /** Runs while the run's directory still exists; the cookie file is already gone. */
  private async fromDownload(
    exit: YtDlpExit,
    scope: RoleScope,
    time: ToolTimeSlot,
  ): Promise<BiliResult<string>> {
    const { clock, logger } = this.opts;
    const s = this.opts.settings.get().bilibili;
    const printed = exit.stdout
      .toString('utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== '');
    const last = printed[printed.length - 1];
    // yt-dlp gives up on audio larger than --max-filesize without an error, prints no file and
    // exits 0.
    if (last === undefined) {
      logger.info(
        { maxBytes: s.audioMaxBytes },
        'yt-dlp downloaded no audio: larger than --max-filesize',
      );
      return { ok: false, failure: 'audio_too_large', message: 'larger than --max-filesize' };
    }
    const file = path.resolve(exit.dir, last);
    const relative = path.relative(exit.dir, file);
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
      logger.warn('yt-dlp named an audio file outside its run directory');
      return { ok: false, failure: 'no_audio', message: 'file outside the run directory' };
    }
    try {
      await fsp.access(file);
    } catch {
      return { ok: false, failure: 'no_audio', message: 'the printed file does not exist' };
    }

    const output = path.join(exit.dir, AUDIO_FILE);
    const ffmpegMs = stageTimeoutMs(s.audioTimeoutSec * 1000, time.deadline, clock.now());
    if (ffmpegMs <= 0) return failed('超时');
    try {
      await this.opts.video.extractAudio(
        file,
        output,
        { bitrateKbps: s.audioBitrateKbps, timeoutSec: ffmpegMs / 1000 },
        time.signal,
      );
    } catch (err) {
      if (time.signal.aborted) {
        if (abortedByDeadline(time.signal)) return failed('超时');
        throw time.signal.reason;
      }
      logger.warn({ err }, 'Audio compression for a transcription failed');
      return failed(/timed out/.test(String(err)) ? '超时' : '音频处理出错');
    }
    const { size } = await fsp.stat(output);
    if (size > s.transcribeAudioMaxBytes) {
      return { ok: false, failure: 'audio_too_large', message: `${size} bytes of audio` };
    }
    const audio = await fsp.readFile(output);

    let reply: string;
    try {
      reply = await this.opts.transcribe.transcribe(scope, { audio, mimeType: 'audio/ogg' }, time);
    } catch (err) {
      if (err instanceof RoleUnavailableError) return failed('没有可用的转写模型');
      if (err instanceof RoleStepsFailedError) {
        logger.warn({ attempts: err.attempts }, 'Transcription failed on every step');
        return failed(reasonOf(err.attempts[err.attempts.length - 1]?.category));
      }
      throw err;
    }
    if (reply.trim() === NO_SPEECH) return { ok: false, failure: 'no_speech', message: NO_SPEECH };
    // Whisper writes such credits over silence; a line with one is no speech.
    const lines = reply
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== '' && !s.transcribeDropLines.some((drop) => l.includes(drop)));
    if (lines.length === 0) return { ok: false, failure: 'no_speech', message: 'nothing left' };
    return { ok: true, value: lines.join('\n') };
  }
}
