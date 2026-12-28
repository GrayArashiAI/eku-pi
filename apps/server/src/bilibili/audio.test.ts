import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelFallbackStep } from '@eku-pi/shared';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SecretCipher } from '../config/crypto.js';
import { AlertRepository } from '../db/alerts.js';
import { AppSecretRepository } from '../db/app-secrets.js';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { modelGroups, providerModels, providers, usageLedger } from '../db/schema.js';
import { KeyPool } from '../providers/key-pool.js';
import { RoleStepRunner } from '../providers/role-steps.js';
import { ModelGroupTranscribeClient } from '../providers/transcribe/client.js';
import { GoogleTranscribeTransport, TRANSCRIBE_PROMPT } from '../providers/transcribe/google.js';
import { OpenaiTranscribeTransport } from '../providers/transcribe/openai.js';
import type { TranscribeTransport } from '../providers/transcribe/types.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { DEFAULT_SETTINGS, type RuntimeSettings } from '../settings/runtime-settings.js';
import {
  type FakeProcessCall,
  FakeProcessRunner,
  type FakeProcessScript,
  replay,
} from '../test-harness/fake-process.js';
import { FakeVideoTool } from '../test-harness/fake-video-tool.js';
import type { FetchLike } from '../util/fetch.js';
import { ToolDeadlineError, type ToolTimeSlot } from '../util/tool-budget.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { AudioTranscriber } from './audio.js';
import type { VideoInfo } from './service.js';
import { SessdataStore } from './sessdata.js';
import { YtDlpRunner } from './yt-dlp.js';

const VIDEO = 'https://www.bilibili.com/video/BV1FakeVidA1';
const PREFIX = [
  '--ignore-config',
  '--no-cache-dir',
  '--no-progress',
  '--encoding',
  'utf-8',
  '--sleep-requests',
  '0.5',
];
const DOWNLOAD = [
  ...PREFIX,
  '--no-playlist',
  '-f',
  'ba[acodec^=mp4a]/ba',
  '--max-filesize',
  '100000000',
  '-o',
  '%(id)s.%(ext)s',
  '--print',
  'after_move:filepath',
  VIDEO,
];

const INFO: VideoInfo = {
  id: 'BV1FakeVidA1',
  page: null,
  t: null,
  title: '【手工】用纸箱做一只会摆尾巴的猫',
  uploader: '纸箱工坊',
  publishedAt: null,
  durationSec: 754,
  views: null,
  likes: null,
  comments: null,
  description: '',
  cover: null,
  url: VIDEO,
};

// A recorded Gemini reply, trimmed; the model version is made up.
const GEMINI_REPLY = {
  candidates: [
    {
      content: {
        role: 'model',
        parts: [{ text: '大家好，今天做一只纸箱猫。\n' }, { text: '先把纸箱剪成两块。' }],
      },
      finishReason: 'STOP',
    },
  ],
  usageMetadata: {
    promptTokenCount: 600,
    candidatesTokenCount: 30,
    thoughtsTokenCount: 10,
    totalTokenCount: 640,
    promptTokensDetails: [
      { modality: 'TEXT', tokenCount: 50 },
      { modality: 'AUDIO', tokenCount: 550 },
    ],
  },
  modelVersion: 'gemini-test',
};

type Reply = { status: number; body: string; json?: boolean } | 'hang';

interface Call {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

const gg = { providerId: 'gg', modelId: 'gemini-test' };
const gp = { providerId: 'gp', modelId: 'gemini-test' };
const oa = { providerId: 'oa', modelId: 'whisper-large-v3' };
const oo = { providerId: 'oo', modelId: 'whisper-1' };

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

/** The multipart fields as name → value, files as their name, type and size. */
async function formFields(form: FormData): Promise<Record<string, unknown>> {
  const fields: Record<string, unknown> = {};
  for (const [name, value] of form.entries()) {
    fields[name] =
      typeof value === 'string'
        ? value
        : {
            name: value.name,
            type: value.type,
            size: value.size,
            head: (await value.text()).slice(0, 4),
          };
  }
  return fields;
}

function setup(steps: ModelFallbackStep[], opts: { scripts?: FakeProcessScript[] } = {}) {
  const handle: DatabaseHandle = openDatabase(':memory:');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-test-audio-root-'));
  cleanups.push(() => {
    handle.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
  const clock = new VirtualClock();
  const env: NodeJS.ProcessEnv = { GOOGLE_KEY: 'goog-test', OPENAI_KEY: 'sk-test' };
  const cipher = new SecretCipher(crypto.randomBytes(32));
  const keyPool = new KeyPool(handle, cipher, clock, env);
  const settings = new AppSettingsService(handle, clock);
  const alerts = new AlertRepository(handle);
  const logger = pino({ level: 'silent' });
  const now = clock.now();
  const rows = [
    { id: 'gg', kind: 'google', baseUrl: null, envVarName: 'GOOGLE_KEY', model: 'gemini-test' },
    {
      id: 'gp',
      kind: 'google',
      baseUrl: 'https://proxy.example/v1beta/',
      envVarName: null,
      model: 'gemini-test',
    },
    {
      id: 'oa',
      kind: 'openai_compat',
      baseUrl: 'https://whisper.example/v1/',
      envVarName: null,
      model: 'whisper-large-v3',
    },
    {
      id: 'oo',
      kind: 'openai_compat',
      baseUrl: null,
      envVarName: 'OPENAI_KEY',
      model: 'whisper-1',
    },
  ];
  for (const row of rows) {
    handle.db
      .insert(providers)
      .values({
        id: row.id,
        name: row.id,
        kind: row.kind,
        baseUrl: row.baseUrl,
        extraHeadersJson: '{}',
        secretSource: row.envVarName ? 'env' : 'none',
        envVarName: row.envVarName,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    handle.db
      .insert(providerModels)
      .values({
        id: `pm_${row.id}`,
        providerId: row.id,
        modelId: row.model,
        displayName: row.model,
        category: 'transcribe',
        contextWindow: 0,
      })
      .run();
  }
  handle.db
    .insert(modelGroups)
    .values({
      id: 'mg1',
      name: 'mg1',
      rolesJson: JSON.stringify({ transcribe: steps }),
      createdAt: now,
      updatedAt: now,
    })
    .run();

  const scripts = new Map<string, Reply[]>();
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const host = new URL(url).hostname;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const body =
      typeof init?.body === 'string'
        ? JSON.parse(init.body)
        : init?.body instanceof FormData
          ? await formFields(init.body)
          : null;
    calls.push({ url, headers, body });
    const reply = scripts.get(host)?.shift();
    if (!reply) throw new Error(`No reply for ${host}`);
    const signal = init?.signal ?? new AbortController().signal;
    if (reply === 'hang') {
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    return new Response(reply.body, {
      status: reply.status,
      headers: { 'content-type': reply.json === false ? 'text/plain' : 'application/json' },
    });
  };
  const sessdata = new SessdataStore({
    secrets: new AppSecretRepository(handle, cipher),
    alerts,
    clock,
    logger,
  });
  const proc = new FakeProcessRunner(clock, opts.scripts ?? []);
  const runner = new YtDlpRunner({
    binary: 'yt-dlp',
    run: proc.run,
    sessdata,
    settings,
    clock,
    logger,
    alerts,
    tmpRoot,
  });
  const video = new FakeVideoTool();
  const audio = new AudioTranscriber({
    runner,
    video,
    transcribe: new ModelGroupTranscribeClient({
      runner: new RoleStepRunner<TranscribeTransport>({
        handle,
        keyPool,
        alerts,
        clock,
        role: 'transcribe',
        transports: [
          new GoogleTranscribeTransport({ fetch, settings }),
          new OpenaiTranscribeTransport({ fetch }),
        ],
      }),
      settings,
    }),
    settings,
    clock,
    logger,
  });
  const scope = { entityId: null, groupId: null, modelGroupId: 'mg1' };
  const slot = (ms = 600_000): ToolTimeSlot & { controller: AbortController } => {
    const controller = new AbortController();
    clock.setTimeout(() => controller.abort(new ToolDeadlineError('budget ran out')), ms);
    return { signal: controller.signal, deadline: clock.now() + ms, controller };
  };
  const setBilibili = (patch: Partial<RuntimeSettings['bilibili']>) =>
    settings.override({
      ...DEFAULT_SETTINGS,
      bilibili: { ...DEFAULT_SETTINGS.bilibili, ...patch },
    });
  const script = (host: string, ...replies: Reply[]) => scripts.set(host, replies);
  const ledger = () => handle.db.select().from(usageLedger).all();
  return { clock, proc, video, audio, calls, scope, slot, setBilibili, script, ledger, alerts };
}

/** The download run: writes the audio file yt-dlp would, in the run's directory. */
const download = (extra: Omit<FakeProcessScript, 'args'> = {}): FakeProcessScript =>
  replay('audio', DOWNLOAD, {
    during: (call: FakeProcessCall) => {
      fs.writeFileSync(path.join(call.opts.cwd, 'BV1FakeVidA1.m4a'), 'fake m4a');
    },
    ...extra,
  });

const gemini = (text: string, o: { finishReason?: string; audioTokens?: number | null } = {}) => ({
  status: 200,
  body: JSON.stringify({
    candidates: [{ content: { parts: [{ text }] }, finishReason: o.finishReason ?? 'STOP' }],
    usageMetadata: {
      promptTokenCount: 600,
      candidatesTokenCount: 10,
      ...(o.audioTokens === null
        ? {}
        : { promptTokensDetails: [{ modality: 'AUDIO', tokenCount: o.audioTokens ?? 550 }] }),
    },
  }),
});

describe('AudioTranscriber', () => {
  it('downloads the audio, compresses it in the run directory and asks Gemini with it inline', async () => {
    const t = setup([gg], { scripts: [download()] });
    t.setBilibili({ audioBitrateKbps: 16, transcribeMaxOutputTokens: 4096 });
    t.script('generativelanguage.googleapis.com', {
      status: 200,
      body: JSON.stringify(GEMINI_REPLY),
    });
    await t.audio.init();
    expect(t.audio.available('mg1')).toBe(true);

    expect(await t.audio.transcribe(INFO, t.scope, t.slot())).toEqual({
      ok: true,
      value: '大家好，今天做一只纸箱猫。\n先把纸箱剪成两块。',
    });

    const [run] = t.proc.calls;
    const [extraction] = t.video.audioExtractions;
    if (!run || !extraction) throw new Error('no download or extraction');
    expect(extraction.input).toBe(path.join(run.opts.cwd, 'BV1FakeVidA1.m4a'));
    expect(extraction.output).toBe(path.join(run.opts.cwd, 'audio.ogg'));
    expect(extraction.opts).toEqual({ bitrateKbps: 16, timeoutSec: 120 });
    expect(run.opts.timeoutMs).toBe(120_000);
    // The run's directory, the audio with it, is gone.
    expect(fs.existsSync(run.opts.cwd)).toBe(false);

    const audio = Buffer.concat([Buffer.from('OggS', 'latin1'), Buffer.alloc(996)]);
    expect(t.calls).toEqual([
      {
        url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': 'goog-test' },
        body: {
          contents: [
            {
              role: 'user',
              parts: [
                { text: TRANSCRIBE_PROMPT },
                { inline_data: { mime_type: 'audio/ogg', data: audio.toString('base64') } },
              ],
            },
          ],
          generationConfig: { maxOutputTokens: 4096 },
        },
      },
    ]);
    expect(TRANSCRIBE_PROMPT).toBe(
      '逐字转写这段音频里说的话。中文用简体字写，其他语言照原文写。每句一行，不加时间、说话人或任何说明。没有人说话就只输出「（没有人声）」。',
    );
    expect(t.ledger()).toMatchObject([
      {
        role: 'transcribe',
        providerId: 'gg',
        modelId: 'gemini-test',
        inputTokens: 600,
        outputTokens: 40,
      },
    ]);
  });

  it('keeps one version segment of a Gemini proxy and sends no key without one', async () => {
    const t = setup([gp], { scripts: [download()] });
    t.script('proxy.example', gemini('一句话'));
    await t.audio.init();
    expect(await t.audio.transcribe(INFO, t.scope, t.slot())).toEqual({
      ok: true,
      value: '一句话',
    });
    expect(t.calls[0]?.url).toBe('https://proxy.example/v1beta/models/gemini-test:generateContent');
    expect(t.calls[0]?.headers).toEqual({ 'content-type': 'application/json' });
  });

  it('sends an OpenAI-compatible server the audio as multipart', async () => {
    const t = setup([oo], { scripts: [download()] });
    t.script('api.openai.com', { status: 200, body: '第一句\n第二句\n', json: false });
    await t.audio.init();
    expect(await t.audio.transcribe(INFO, t.scope, t.slot())).toEqual({
      ok: true,
      value: '第一句\n第二句',
    });
    expect(t.calls).toEqual([
      {
        url: 'https://api.openai.com/v1/audio/transcriptions',
        headers: { authorization: 'Bearer sk-test' },
        body: {
          file: { name: 'audio.ogg', type: 'audio/ogg', size: 1000, head: 'OggS' },
          model: 'whisper-1',
          response_format: 'text',
          prompt: '以下是简体中文的句子。',
        },
      },
    ]);
    expect(t.ledger()).toMatchObject([
      { role: 'transcribe', providerId: 'oo', modelId: 'whisper-1' },
    ]);
  });

  it('drops the credits Whisper writes over silence', async () => {
    const t = setup([oa], { scripts: [download(), download()] });
    t.script(
      'whisper.example',
      { status: 200, body: '字幕by索兰娅\n', json: false },
      {
        status: 200,
        body: '  开始了  \n\n字幕by索兰娅\n请不吝点赞 订阅 转发 打赏支持明镜与点点栏目\n结束了',
        json: false,
      },
    );
    await t.audio.init();
    expect(await t.audio.transcribe(INFO, t.scope, t.slot())).toMatchObject({
      ok: false,
      failure: 'no_speech',
    });
    expect(await t.audio.transcribe(INFO, t.scope, t.slot())).toEqual({
      ok: true,
      value: '开始了\n结束了',
    });
    expect(t.calls[0]?.url).toBe('https://whisper.example/v1/audio/transcriptions');
    expect(t.calls[0]?.headers).toEqual({});
  });

  it('reads the no-speech answer as no speech', async () => {
    const t = setup([gg], { scripts: [download()] });
    t.script('generativelanguage.googleapis.com', gemini('（没有人声）\n'));
    await t.audio.init();
    expect(await t.audio.transcribe(INFO, t.scope, t.slot())).toMatchObject({
      ok: false,
      failure: 'no_speech',
    });
  });

  it('takes no Gemini reply that was cut off, stopped or got no audio, and tries the next step', async () => {
    const t = setup([gg, oa], { scripts: [download(), download(), download(), download()] });
    await t.audio.init();
    t.script(
      'generativelanguage.googleapis.com',
      // Cut off at maxOutputTokens, thinking included: the first half of the talk.
      gemini('大家好，今天做一只纸箱猫。', { finishReason: 'MAX_TOKENS' }),
      gemini('大家好', { finishReason: 'SAFETY' }),
      // A proxy dropped the inline audio, so the model heard nobody.
      gemini('（没有人声）', { audioTokens: 0 }),
      gemini('（没有人声）', { audioTokens: null }),
    );
    t.script(
      'whisper.example',
      ...Array.from({ length: 4 }, () => ({ status: 200, body: '完整的转写', json: false })),
    );
    for (let i = 0; i < 4; i++) {
      expect(await t.audio.transcribe(INFO, t.scope, t.slot()), String(i)).toEqual({
        ok: true,
        value: '完整的转写',
      });
    }
    expect(t.calls.map((c) => new URL(c.url).hostname)).toEqual(
      Array(4).fill(['generativelanguage.googleapis.com', 'whisper.example']).flat(),
    );

    const only = setup([gg], { scripts: [download()] });
    await only.audio.init();
    only.script(
      'generativelanguage.googleapis.com',
      gemini('大家好，今天做一只纸箱猫。', { finishReason: 'MAX_TOKENS' }),
    );
    expect(await only.audio.transcribe(INFO, only.scope, only.slot())).toEqual({
      ok: false,
      failure: 'transcribe_failed',
      message: '服务出错',
    });
  });

  it('stops after a step times out instead of trying the next step', async () => {
    const t = setup([gg, oa], { scripts: [download()] });
    await t.audio.init();
    t.script('generativelanguage.googleapis.com', 'hang');

    const pending = t.audio.transcribe(INFO, t.scope, t.slot());
    await vi.waitFor(() => expect(t.calls).toHaveLength(1));
    await t.clock.advanceBy(120_000);
    expect(await pending).toEqual({ ok: false, failure: 'transcribe_failed', message: '超时' });
    expect(t.calls).toHaveLength(1);
  });

  it('moves on to the next step after a 503', async () => {
    const t = setup([gg, oa], { scripts: [download()] });
    await t.audio.init();
    t.script('generativelanguage.googleapis.com', { status: 503, body: '{"error":{}}' });
    t.script('whisper.example', { status: 200, body: '第二个服务的转写', json: false });
    expect(await t.audio.transcribe(INFO, t.scope, t.slot())).toEqual({
      ok: true,
      value: '第二个服务的转写',
    });
    expect(t.calls.map((c) => new URL(c.url).hostname)).toEqual([
      'generativelanguage.googleapis.com',
      'whisper.example',
    ]);
  });

  it('names the last failure, and says when no model can transcribe', async () => {
    const t = setup([oa], { scripts: [download()] });
    await t.audio.init();
    t.script('whisper.example', { status: 429, body: 'slow down', json: false });
    expect(await t.audio.transcribe(INFO, t.scope, t.slot())).toEqual({
      ok: false,
      failure: 'transcribe_failed',
      message: '请求太频繁',
    });

    const none = setup([], { scripts: [download()] });
    await none.audio.init();
    expect(none.audio.available('mg1')).toBe(false);
    expect(await none.audio.transcribe(INFO, none.scope, none.slot())).toEqual({
      ok: false,
      failure: 'transcribe_failed',
      message: '没有可用的转写模型',
    });
  });

  it('refuses audio above the limit before any request', async () => {
    const t = setup([gg], { scripts: [download()] });
    t.setBilibili({ transcribeAudioMaxBytes: 1_000_000 });
    await t.audio.init();
    t.video.extractAudioResults.push({ bytes: 1_000_001 });
    expect(await t.audio.transcribe(INFO, t.scope, t.slot())).toMatchObject({
      ok: false,
      failure: 'audio_too_large',
    });
    expect(t.calls).toEqual([]);
  });

  it('refuses a video above the length limit, or of unknown length, without a run', async () => {
    const t = setup([gg]);
    t.setBilibili({ transcribeMaxDurationSec: 600 });
    await t.audio.init();
    expect(await t.audio.transcribe({ ...INFO, durationSec: 601 }, t.scope, t.slot())).toEqual({
      ok: false,
      failure: 'too_long',
      message: '视频有 11 分钟，超过了转写上限 10 分钟。',
    });
    expect(await t.audio.transcribe({ ...INFO, durationSec: null }, t.scope, t.slot())).toEqual({
      ok: false,
      failure: 'too_long',
      message: '不知道视频有多长，转写上限是 10 分钟。',
    });
    expect(t.proc.calls).toEqual([]);
  });

  it('gives no_audio without an audio format, for a missing file or a file outside the run', async () => {
    const t = setup([gg], {
      scripts: [
        replay('audio-no-format', DOWNLOAD),
        { args: DOWNLOAD, stdout: 'BV1FakeVidA1.m4a\n' },
        { args: DOWNLOAD, stdout: '../outside.m4a\n' },
      ],
    });
    await t.audio.init();
    for (let i = 0; i < 3; i++) {
      expect(await t.audio.transcribe(INFO, t.scope, t.slot()), String(i)).toMatchObject({
        ok: false,
        failure: 'no_audio',
      });
    }
    expect(t.video.audioExtractions).toEqual([]);
    expect(t.calls).toEqual([]);
  });

  it('reads a run that printed no file as audio larger than --max-filesize', async () => {
    // yt-dlp gives up on such a download quietly and exits 0.
    const t = setup([gg], { scripts: [{ args: DOWNLOAD, stdout: '' }] });
    await t.audio.init();
    expect(await t.audio.transcribe(INFO, t.scope, t.slot())).toEqual({
      ok: false,
      failure: 'audio_too_large',
      message: 'larger than --max-filesize',
    });
    expect(t.video.audioExtractions).toEqual([]);
    expect(t.calls).toEqual([]);
  });

  it('reports an ffmpeg failure, and a timeout of the compression as a timeout', async () => {
    const t = setup([gg], { scripts: [download(), download()] });
    await t.audio.init();
    t.video.extractAudioResults.push(
      { error: new Error('ffmpeg exited with 1: Invalid data found') },
      { error: new Error('ffmpeg timed out after 120000 ms') },
    );
    expect(await t.audio.transcribe(INFO, t.scope, t.slot())).toEqual({
      ok: false,
      failure: 'transcribe_failed',
      message: '音频处理出错',
    });
    expect(await t.audio.transcribe(INFO, t.scope, t.slot())).toEqual({
      ok: false,
      failure: 'transcribe_failed',
      message: '超时',
    });
    expect(t.calls).toEqual([]);
  });

  it('caps every stage by the deadline, and a halted turn rejects with its reason', async () => {
    const t = setup([gg], { scripts: [download(), { args: DOWNLOAD, hang: true }] });
    await t.audio.init();
    t.script('generativelanguage.googleapis.com', gemini('一句话'));
    expect(await t.audio.transcribe(INFO, t.scope, t.slot(45_000))).toEqual({
      ok: true,
      value: '一句话',
    });
    expect(t.proc.calls[0]?.opts.timeoutMs).toBe(45_000);
    expect(t.video.audioExtractions[0]?.opts.timeoutSec).toBe(45);

    const halted = t.slot();
    const pending = t.audio.transcribe(INFO, t.scope, halted);
    await vi.waitFor(() => expect(t.proc.calls).toHaveLength(2));
    const reason = new Error('halt');
    halted.controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(t.proc.calls[1]?.killedBy).toBe('signal');
  });

  it('is unavailable without ffmpeg', async () => {
    const t = setup([gg]);
    t.video.isAvailable = false;
    await t.audio.init();
    expect(t.audio.available('mg1')).toBe(false);
  });
});
