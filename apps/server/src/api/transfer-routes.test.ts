import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buffer as readAll } from 'node:stream/consumers';
import { createSandboxApp, createUnavailableRunner } from '@eku-pi/sandbox';
import type { PersonaExportDto, StickerPackExportDto, StickerUploadResponse } from '@eku-pi/shared';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yauzl from 'yauzl';
import yazl from 'yazl';
import {
  mediaItems,
  mediaLinks,
  personaStickerPacks,
  personas,
  stickerPacks,
  stickers,
} from '../db/schema.js';
import { MediaItemRepository } from '../media/repository.js';
import {
  animatedGif,
  animatedWebp,
  noiseFrames,
  noiseImage,
  solidPng,
} from '../test-harness/media-fixtures.js';
import {
  createServerHarness,
  type ServerHarness,
  TEST_ADMIN_PASSWORD,
  TEST_SANDBOX_TOKEN,
} from '../test-harness/server-harness.js';
import { VirtualClock } from '../util/virtual-clock.js';

let tmpDir: string;
const harnesses: ServerHarness[] = [];

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-transfer-api-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const h of harnesses.splice(0)) await h.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

interface Served {
  h: ServerHarness;
  /** Posts a raw body with only these headers besides the session cookie. */
  post(url: string, body: Buffer | string, headers?: Record<string, string>): Promise<Response>;
  /** Posts a raw body with its Content-Length, as a browser uploads a file. */
  upload(url: string, body: Buffer | string, headers?: Record<string, string>): Promise<Response>;
}

async function serve(): Promise<Served> {
  const workspacesRoot = path.join(tmpDir, 'workspaces');
  fs.mkdirSync(workspacesRoot, { recursive: true });
  const sandbox = createSandboxApp({
    workspacesRoot,
    authToken: TEST_SANDBOX_TOKEN,
    runner: createUnavailableRunner('no isolation in tests'),
    maxReadBytes: 1_000_000,
  });
  const h = await createServerHarness({
    dataDir: tmpDir,
    sandboxFetch: async (url, init) => sandbox.request(url, init),
    clock: new VirtualClock(Date.parse('2026-12-25T00:00:00Z'), { autoAdvanceSleep: true }),
  });
  harnesses.push(h);
  await h.login();
  // The harness sends JSON only, so raw uploads carry a session of their own.
  const login = await h.app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: TEST_ADMIN_PASSWORD }),
  });
  const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
  const post: Served['post'] = async (url, body, headers = {}) =>
    h.app.request(url, {
      method: 'POST',
      headers: { cookie, ...headers },
      body: Buffer.from(body),
    });
  return {
    h,
    post,
    upload: (url, body, headers = {}) =>
      post(url, body, { 'content-length': String(Buffer.byteLength(body)), ...headers }),
  };
}

function md5Of(bytes: Buffer): string {
  return crypto.createHash('md5').update(bytes).digest('hex');
}

async function errorOf(res: Response): Promise<{ status: number; error: string }> {
  const body = (await res.json()) as { error: string };
  return { status: res.status, error: body.error };
}

// === Zips ===

interface ZipSpec {
  name: string;
  data: Buffer | string;
  /** Deflated unless false. */
  compress?: boolean;
}

async function zipOf(entries: readonly ZipSpec[]): Promise<Buffer> {
  const zip = new yazl.ZipFile();
  for (const e of entries) {
    zip.addBuffer(Buffer.from(e.data), e.name, { compress: e.compress ?? true });
  }
  zip.end();
  return readAll(zip.outputStream);
}

interface UnzippedEntry {
  name: string;
  method: number;
  data: Buffer;
}

async function unzip(bytes: Buffer): Promise<UnzippedEntry[]> {
  const zip = await yauzl.fromBufferPromise(bytes, { lazyEntries: true, strictFileNames: true });
  const out: UnzippedEntry[] = [];
  for await (const entry of zip.eachEntry()) {
    out.push({
      name: entry.fileName,
      method: entry.compressionMethod,
      data: await readAll(await zip.openReadStreamPromise(entry)),
    });
  }
  zip.close();
  return out;
}

interface HeaderStamp {
  name: string;
  header: 'local' | 'central';
  time: number;
  date: number;
  extraLength: number;
}

/** The DOS time and date words and the extra-field length of every entry's two headers. */
function headerStamps(zip: Buffer): HeaderStamp[] {
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  const count = zip.readUInt16LE(end + 10);
  const out: HeaderStamp[] = [];
  let at = zip.readUInt32LE(end + 16);
  for (let i = 0; i < count; i += 1) {
    expect(zip.readUInt32LE(at)).toBe(0x02014b50);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    out.push({
      name,
      header: 'central',
      time: zip.readUInt16LE(at + 12),
      date: zip.readUInt16LE(at + 14),
      extraLength,
    });
    const local = zip.readUInt32LE(at + 42);
    expect(zip.readUInt32LE(local)).toBe(0x04034b50);
    out.push({
      name,
      header: 'local',
      time: zip.readUInt16LE(local + 10),
      date: zip.readUInt16LE(local + 12),
      extraLength: zip.readUInt16LE(local + 28),
    });
    at += 46 + nameLength + extraLength + zip.readUInt16LE(at + 32);
  }
  return out;
}

/** 2000-01-01 as a DOS date word: years from 1980, month, day. */
const DOS_DATE_2000_01_01 = ((2000 - 1980) << 9) | (1 << 5) | 1;

/** Runs `fn` with the process in `zone`, then puts the zone back. */
async function inTimeZone<T>(zone: string, fn: () => Promise<T>): Promise<T> {
  const before = process.env.TZ;
  const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
  process.env.TZ = zone;
  try {
    return await fn();
  } finally {
    // Node takes up a new zone when TZ is assigned, not when it is deleted.
    process.env.TZ = resolved;
    if (before === undefined) delete process.env.TZ;
  }
}

const CENTRAL_RECORD = Buffer.from([0x50, 0x4b, 0x01, 0x02]);

/** Offset of the central directory record of `name`. */
function centralRecord(zip: Buffer, name: string): number {
  for (let at = zip.indexOf(CENTRAL_RECORD); at !== -1; at = zip.indexOf(CENTRAL_RECORD, at + 4)) {
    const nameLength = zip.readUInt16LE(at + 28);
    if (zip.toString('utf8', at + 46, at + 46 + nameLength) === name) return at;
  }
  throw new Error(`No central record for ${name}`);
}

/** Every occurrence of `from` (the local and the central name) becomes `to`, of the same length. */
function renameInPlace(zip: Buffer, from: string, to: string): Buffer {
  const a = Buffer.from(from);
  const b = Buffer.from(to);
  if (a.length !== b.length) throw new Error('Names must have the same length');
  const out = Buffer.from(zip);
  let replaced = 0;
  for (let at = out.indexOf(a); at !== -1; at = out.indexOf(a, at + a.length)) {
    b.copy(out, at);
    replaced += 1;
  }
  if (replaced !== 2) throw new Error(`Expected two copies of ${from}, found ${replaced}`);
  return out;
}

interface ManifestSticker {
  shortCode: string;
  picture: Buffer;
  ext: 'png' | 'jpg' | 'gif' | 'webp';
  description?: string;
  /** The manifest's md5, when it should differ from the picture's. */
  md5?: string;
}

function fileOf(picture: Buffer, ext: string): string {
  return `stickers/${md5Of(picture)}.${ext}`;
}

function manifestOf(
  list: readonly ManifestSticker[],
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: 'eku-pi.sticker-pack',
    name: '导入的表情',
    description: '',
    stickers: list.map((s) => ({
      shortCode: s.shortCode,
      file: fileOf(s.picture, s.ext),
      md5: s.md5 ?? md5Of(s.picture),
      description: s.description ?? '表情',
    })),
    ...over,
  };
}

/** pack.json and each distinct picture once. */
function packZip(
  list: readonly ManifestSticker[],
  extra: readonly ZipSpec[] = [],
): Promise<Buffer> {
  const files = new Map<string, Buffer>();
  for (const s of list) files.set(fileOf(s.picture, s.ext), s.picture);
  return zipOf([
    { name: 'pack.json', data: JSON.stringify(manifestOf(list)) },
    ...[...files].map(([name, data]) => ({ name, data, compress: false })),
    ...extra,
  ]);
}

async function importPack(h: ServerHarness, zip: Buffer): Promise<Response> {
  const uploadId = await h.uploadFile('sticker_pack', zip);
  return h.request('/api/sticker-packs/import', 'POST', { uploadId });
}

function packCount(h: ServerHarness): number {
  return h.handle.db.select().from(stickerPacks).all().length;
}

async function uploadSticker(
  h: ServerHarness,
  packId: string,
  shortCode: string,
  body: { uploadId: string } | { contentId: string },
  extra: { description?: string } = {},
): Promise<string> {
  const res = await h.json<StickerUploadResponse>(`/api/sticker-packs/${packId}/stickers`, 'POST', {
    shortCode,
    description: extra.description ?? `表情 ${shortCode}`,
    ...body,
  });
  expect(res.status).toBe(201);
  return res.body.contentId;
}

function objectPath(h: ServerHarness, contentId: string, ext: string): string {
  return path.join(h.config.mediaDir, 'objects', contentId.slice(0, 2), `${contentId}.${ext}`);
}

describe('persona export and import', () => {
  it('exports the stored overrides, and an export of the import is byte-identical', async () => {
    const { h, upload } = await serve();
    const pack = await h.json<{ id: string }>('/api/sticker-packs', 'POST', {
      name: '常用',
      description: '测试用',
    });
    const created = await h.json<{ id: string }>('/api/personas', 'POST', {
      name: "Eku's (测试)",
      aliases: ['小艾', 'Eku'],
      systemPrompt: '你是艾可。\n说话简短。',
      background: '来自名古屋。',
      judgmentRules: '“艾可”也是游戏名。',
      capabilities: { webSearchEnabled: false, habitRepeats: 0 },
      judgmentConfig: { waitMinSec: 3, wakeThreshold: 0.6 },
      memoryConfig: { forgetAfterDays: { news: 3 }, maxEntriesPerNotebook: 50 },
      stickerPackIds: [pack.body.id],
    });
    expect(created.status).toBe(201);
    // A merge writes the stored keys in another order; the export reads them in schema order.
    await h.request(`/api/personas/${created.body.id}`, 'PATCH', {
      capabilities: { workspace: 'commands', allowReplyQuote: true },
    });

    const res = await h.request(`/api/personas/${created.body.id}/export`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('content-disposition')).toBe(
      `attachment; filename="persona.json"; filename*=UTF-8''Eku%27s%20%28%E6%B5%8B%E8%AF%95%29.json`,
    );
    const text = await res.text();
    const exported = JSON.parse(text) as PersonaExportDto;
    expect(text).toBe(`${JSON.stringify(exported, null, 2)}\n`);
    expect(Object.keys(exported)).toEqual([
      'schemaVersion',
      'kind',
      'name',
      'aliases',
      'systemPrompt',
      'background',
      'judgmentRules',
      'capabilities',
      'judgmentConfig',
      'memoryConfig',
    ]);
    expect(exported).toEqual({
      schemaVersion: 1,
      kind: 'eku-pi.persona',
      name: "Eku's (测试)",
      aliases: ['小艾', 'Eku'],
      systemPrompt: '你是艾可。\n说话简短。',
      background: '来自名古屋。',
      judgmentRules: '“艾可”也是游戏名。',
      capabilities: {
        workspace: 'commands',
        webSearchEnabled: false,
        allowReplyQuote: true,
        habitRepeats: 0,
      },
      judgmentConfig: { wakeThreshold: 0.6, waitMinSec: 3 },
      memoryConfig: { maxEntriesPerNotebook: 50, forgetAfterDays: { news: 3 } },
    });
    expect(Object.keys(exported.capabilities)).toEqual([
      'workspace',
      'webSearchEnabled',
      'allowReplyQuote',
      'habitRepeats',
    ]);

    const imported = await upload('/api/personas/import', text, {
      'content-type': 'application/json',
    });
    expect(imported.status).toBe(201);
    const { id, ...granted } = (await imported.json()) as { id: string };
    expect(id).not.toBe(created.body.id);
    expect(granted).toEqual({ workspace: 'commands', preSendInjectionCheck: true });
    const again = await h.request(`/api/personas/${id}/export`);
    expect(await again.text()).toBe(text);
    // Pack ids are local, so an imported persona uses no pack.
    expect(
      h.handle.db
        .select()
        .from(personaStickerPacks)
        .where(eq(personaStickerPacks.personaId, id))
        .all(),
    ).toEqual([]);

    expect((await h.request('/api/personas/per_missing/export')).status).toBe(404);
  });

  it('refuses files that are not strict persona exports', async () => {
    const { h, post, upload } = await serve();
    const created = await h.json<{ id: string }>('/api/personas', 'POST', { name: '小助手' });
    const file = JSON.parse(
      await (await h.request(`/api/personas/${created.body.id}/export`)).text(),
    ) as Record<string, unknown>;
    const importFile = (body: unknown) => upload('/api/personas/import', JSON.stringify(body));

    expect((await importFile({ ...file, extra: 1 })).status).toBe(400);
    for (const header of [{ schemaVersion: 2 }, { kind: 'eku-pi.sticker-pack' }, { kind: 1 }]) {
      expect(await errorOf(await importFile({ ...file, ...header }))).toEqual({
        status: 400,
        error: '文件不是 Eku π 角色导出文件，或版本不受支持',
      });
    }
    expect(await errorOf(await importFile([file]))).toEqual({
      status: 400,
      error: '文件不是 Eku π 角色导出文件，或版本不受支持',
    });
    // Valid on its own, but over the default waitMaxSec of 20 once merged.
    expect((await importFile({ ...file, judgmentConfig: { waitMinSec: 30 } })).status).toBe(400);
    expect((await importFile({ ...file, capabilities: { unknown: true } })).status).toBe(400);
    expect(await errorOf(await importFile({ ...file, aliases: ['小艾 '] }))).toEqual({
      status: 400,
      error: '别名首尾不能有空白',
    });
    expect(await errorOf(await importFile({ ...file, name: ' 小助手' }))).toEqual({
      status: 400,
      error: '角色名称首尾不能有空白',
    });
    expect(await errorOf(await upload('/api/personas/import', '{"name":'))).toEqual({
      status: 400,
      error: '请求体必须是 JSON',
    });
    expect(
      await errorOf(
        await upload(
          '/api/personas/import',
          Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(file))]),
        ),
      ),
    ).toEqual({ status: 400, error: '请求体必须是 JSON' });

    const max = h.services.settings.get().importExport.maxJsonBytes;
    expect(
      await errorOf(
        await upload('/api/personas/import', JSON.stringify(file), {
          'content-length': String(max + 1),
        }),
      ),
    ).toEqual({ status: 413, error: `文件超过 ${max} 字节` });
    expect(await errorOf(await post('/api/personas/import', JSON.stringify(file)))).toEqual({
      status: 411,
      error: '请求缺少 Content-Length',
    });
    expect(
      await errorOf(
        await upload('/api/personas/import', JSON.stringify(file), { 'content-length': '5' }),
      ),
    ).toEqual({ status: 400, error: '收到的字节数和 Content-Length 不一致' });
    expect(
      await errorOf(
        await upload('/api/personas/import', JSON.stringify(file), { 'content-length': '+12' }),
      ),
    ).toEqual({ status: 400, error: 'Content-Length 无效' });

    expect(h.handle.db.select().from(personas).all()).toHaveLength(1);
  });
});

describe('sticker-pack export and import', () => {
  it('exports a deterministic zip, and an export of the import is byte-identical', async () => {
    const { h } = await serve();
    const pack = await h.json<{ id: string }>('/api/sticker-packs', 'POST', {
      name: '常用 (A)',
      description: '日常聊天用',
    });
    const packId = pack.body.id;
    const still = await noiseImage(1, { width: 32, height: 24 });
    const gif = await animatedGif(noiseFrames(4));
    const stillId = await uploadSticker(h, packId, 'happy', {
      uploadId: await h.uploadFile('sticker', still),
    });
    // Two stickers share one picture, which only an import can bring about.
    h.handle.db
      .insert(stickers)
      .values({
        id: 'stk_glad',
        packId,
        contentId: stillId,
        shortCode: 'glad',
        description: '表情 glad',
        createdAt: 0,
        updatedAt: 0,
      })
      .run();
    const gifId = await uploadSticker(h, packId, 'wave', {
      uploadId: await h.uploadFile('sticker', gif),
    });

    const res = await h.request(`/api/sticker-packs/${packId}/export`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    expect(res.headers.get('content-disposition')).toBe(
      `attachment; filename="sticker-pack.zip"; filename*=UTF-8''%E5%B8%B8%E7%94%A8%20%28A%29.zip`,
    );
    const zip = Buffer.from(await res.arrayBuffer());
    const entries = await unzip(zip);
    expect(entries.map((e) => [e.name, e.method])).toEqual([
      ['pack.json', 8],
      [`stickers/${stillId}.png`, 0],
      [`stickers/${gifId}.gif`, 0],
    ]);
    const stamps = headerStamps(zip);
    expect(stamps).toHaveLength(6);
    expect(
      stamps.every((s) => s.time === 0 && s.date === DOS_DATE_2000_01_01 && s.extraLength === 0),
    ).toBe(true);
    expect(entries[1]?.data.equals(still)).toBe(true);
    expect(entries[2]?.data.equals(gif)).toBe(true);
    const manifestText = entries[0]?.data.toString('utf8') ?? '';
    const manifest = JSON.parse(manifestText) as StickerPackExportDto;
    expect(manifestText).toBe(`${JSON.stringify(manifest, null, 2)}\n`);
    expect(manifest).toEqual({
      schemaVersion: 1,
      kind: 'eku-pi.sticker-pack',
      name: '常用 (A)',
      description: '日常聊天用',
      stickers: [
        {
          shortCode: 'glad',
          file: `stickers/${stillId}.png`,
          md5: stillId,
          description: '表情 glad',
        },
        {
          shortCode: 'happy',
          file: `stickers/${stillId}.png`,
          md5: stillId,
          description: '表情 happy',
        },
        {
          shortCode: 'wave',
          file: `stickers/${gifId}.gif`,
          md5: gifId,
          description: '表情 wave',
        },
      ],
    });
    const exportAgain = async () =>
      Buffer.from(await (await h.request(`/api/sticker-packs/${packId}/export`)).arrayBuffer());
    // Zones on both sides of UTC, where 2000-01-01 00:00 UTC falls on another day or hour.
    for (const zone of ['UTC', 'America/Los_Angeles', 'Asia/Tokyo']) {
      expect((await inTimeZone(zone, exportAgain)).equals(zip)).toBe(true);
    }

    const imported = await importPack(h, zip);
    expect(imported.status).toBe(201);
    const body = (await imported.json()) as { id: string; stickerCount: number };
    expect(body.stickerCount).toBe(3);
    expect(body.id).not.toBe(packId);
    const copy = h.handle.db.select().from(stickers).where(eq(stickers.packId, body.id)).all();
    expect(copy.map((s) => [s.shortCode, s.contentId]).sort()).toEqual([
      ['glad', stillId],
      ['happy', stillId],
      ['wave', gifId],
    ]);
    // Imported packs are not assigned to any persona.
    expect(
      h.handle.db
        .select()
        .from(personaStickerPacks)
        .where(eq(personaStickerPacks.packId, body.id))
        .all(),
    ).toEqual([]);
    const again = Buffer.from(
      await (await h.request(`/api/sticker-packs/${body.id}/export`)).arrayBuffer(),
    );
    expect(again.equals(zip)).toBe(true);

    expect((await h.request('/api/sticker-packs/spk_missing/export')).status).toBe(404);
  });

  it('refuses a pack whose picture file is missing or changed', async () => {
    const { h } = await serve();
    const pack = await h.json<{ id: string }>('/api/sticker-packs', 'POST', {
      name: '缺图',
      description: '测试用',
    });
    const png = await noiseImage(2, { width: 32, height: 24 });
    const contentId = await uploadSticker(h, pack.body.id, 'gone', {
      uploadId: await h.uploadFile('sticker', png),
    });
    const file = objectPath(h, contentId, 'png');
    const exportOf = () => h.request(`/api/sticker-packs/${pack.body.id}/export`);

    fs.writeFileSync(file, await noiseImage(3, { width: 32, height: 24 }));
    expect(await errorOf(await exportOf())).toEqual({
      status: 409,
      error: '表情 gone 的图片文件缺失或已损坏，无法导出',
    });
    fs.rmSync(file);
    expect(await errorOf(await exportOf())).toEqual({
      status: 409,
      error: '表情 gone 的图片文件缺失或已损坏，无法导出',
    });
  });

  it('refuses to export a sticker whose picture its import would refuse', async () => {
    const { h } = await serve();
    const pack = await h.json<{ id: string }>('/api/sticker-packs', 'POST', {
      name: '大图',
      description: '测试用',
    });
    const huge = await solidPng(3200, 3200, [10, 20, 30]);
    await uploadSticker(h, pack.body.id, 'big', { uploadId: await h.uploadFile('sticker', huge) });
    const exportOf = (packId: string) => h.request(`/api/sticker-packs/${packId}/export`);
    const exported = await exportOf(pack.body.id);
    expect(exported.status).toBe(200);
    const zip = Buffer.from(await exported.arrayBuffer());

    // Lowered after the upload: an import here would now refuse the picture.
    const settings = h.services.settings.get();
    h.services.settings.override({
      ...settings,
      media: { ...settings.media, stillMaxMegapixels: 10 },
    });
    expect((await importPack(h, zip)).status).toBe(400);
    expect(await errorOf(await exportOf(pack.body.id))).toEqual({
      status: 409,
      error: '表情 big 的图片超过像素上限，导入时会被拒绝，无法导出',
    });

    // A picture from a chat that only its header claims to be a PNG; choosing it keeps it.
    const broken = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(56, 1),
    ]);
    const { stored, release } = await h.services.mediaStore.putBuffer(broken, {
      kindHint: 'image',
    });
    new MediaItemRepository(h.handle).upsertMediaItem({ ...stored, now: h.clock.now() });
    release();
    const other = await h.json<{ id: string }>('/api/sticker-packs', 'POST', {
      name: '坏图',
      description: '测试用',
    });
    await uploadSticker(h, other.body.id, 'broken', { contentId: stored.contentId });
    expect(
      h.handle.db.select().from(mediaItems).where(eq(mediaItems.contentId, stored.contentId)).get(),
    ).toMatchObject({ analysisError: 'unreadable' });
    expect(await errorOf(await exportOf(other.body.id))).toEqual({
      status: 409,
      error: '表情 broken 的图片无法读取，导入时会被拒绝，无法导出',
    });
  });

  it('refuses archives and manifests that break a rule, writing nothing', async () => {
    const { h } = await serve();
    const a = await noiseImage(11, { width: 32, height: 24 });
    const b = await noiseImage(12, { width: 32, height: 24 });
    const one: ManifestSticker[] = [{ shortCode: 'a', picture: a, ext: 'png' }];
    const fileA = fileOf(a, 'png');
    const importZip = async (zip: Buffer) => errorOf(await importPack(h, zip));
    const refused = (error: string) => ({ status: 400, error });

    expect(await importZip(await packZip(one, [{ name: 'notes.txt', data: 'hi' }]))).toEqual(
      refused('压缩包里有不认识的文件：notes.txt'),
    );
    expect(
      await importZip(await packZip(one, [{ name: fileOf(b, 'png'), data: b, compress: false }])),
    ).toEqual(refused(`压缩包里的 ${fileOf(b, 'png')} 没有表情用到`));
    expect(
      await importZip(await zipOf([{ name: 'pack.json', data: JSON.stringify(manifestOf(one)) }])),
    ).toEqual(refused(`表情 a 的图片 ${fileA} 不在压缩包里`));
    expect(await importZip(await zipOf([{ name: fileA, data: a, compress: false }]))).toEqual(
      refused('压缩包里没有 pack.json'),
    );

    // The name claims b's MD5, and so does the manifest, but the bytes are a's.
    const fileB = fileOf(b, 'png');
    const misnamed = await zipOf([
      {
        name: 'pack.json',
        data: JSON.stringify(manifestOf([{ shortCode: 'a', picture: b, ext: 'png' }])),
      },
      { name: fileB, data: a, compress: false },
    ]);
    expect(await importZip(misnamed)).toEqual(refused(`${fileB} 的内容和文件名里的 MD5 不一致`));

    expect(
      await importZip(await packZip([{ shortCode: 'a', picture: a, ext: 'png', md5: md5Of(b) }])),
    ).toEqual(refused('表情 a 的 file 和 md5 不一致'));

    // A PNG under a .jpg name.
    expect(await importZip(await packZip([{ shortCode: 'a', picture: a, ext: 'jpg' }]))).toEqual(
      refused(`${fileOf(a, 'jpg')} 的内容和扩展名不一致`),
    );

    const webp = await animatedWebp(noiseFrames(3));
    expect(
      await importZip(await packZip([{ shortCode: 'w', picture: webp, ext: 'webp' }])),
    ).toEqual(refused(`${fileOf(webp, 'webp')} 是动态 WebP，Eku π 导出的表情包里不会有它`));

    expect(
      await importZip(
        await packZip([
          { shortCode: 'a', picture: a, ext: 'png' },
          { shortCode: 'a', picture: b, ext: 'png' },
        ]),
      ),
    ).toEqual(refused('表情编号 a 重复'));
    expect(
      await importZip(
        await packZip([{ shortCode: 'a', picture: a, ext: 'png', description: '开心 ' }]),
      ),
    ).toEqual(refused('表情说明首尾不能有空白'));
    expect(
      await importZip(
        await zipOf([
          { name: 'pack.json', data: JSON.stringify(manifestOf(one, { kind: 'eku-pi.persona' })) },
          { name: fileA, data: a, compress: false },
        ]),
      ),
    ).toEqual(refused('文件不是 Eku π 表情包导出文件，或版本不受支持'));
    expect(
      (
        await importPack(
          h,
          await zipOf([
            { name: 'pack.json', data: JSON.stringify(manifestOf(one, { extra: true })) },
            { name: fileA, data: a, compress: false },
          ]),
        )
      ).status,
    ).toBe(400);
    expect(
      await importZip(
        await zipOf([
          { name: 'pack.json', data: `\ufeff${JSON.stringify(manifestOf(one))}` },
          { name: fileA, data: a, compress: false },
        ]),
      ),
    ).toEqual(refused('pack.json 不是 UTF-8 编码的 JSON'));

    const notZip = await importZip(Buffer.from('not a zip archive'));
    expect(notZip.status).toBe(400);
    expect(notZip.error).toBe('压缩包无法读取，可能不是 zip 文件，或者已经损坏');

    // Names yauzl's strictFileNames refuses, written over placeholders of the same length.
    const placeholders: Array<[string, string]> = [
      ['QQ/x', '../x'],
      ['Qabs', '/abs'],
      ['aQb', 'a\\b'],
    ];
    for (const [placeholder, name] of placeholders) {
      const zip = renameInPlace(
        await packZip(one, [{ name: placeholder, data: 'x' }]),
        placeholder,
        name,
      );
      const res = await importZip(zip);
      expect(res.status).toBe(400);
      expect(res.error).toBe(`压缩包里有不允许的文件名：${name}`);
    }

    expect(
      await importZip(
        await zipOf([
          { name: 'pack.json', data: JSON.stringify(manifestOf(one)) },
          { name: fileA, data: a, compress: false },
          { name: fileA, data: a, compress: false },
        ]),
      ),
    ).toEqual(refused(`压缩包里有重名的文件：${fileA}`));

    // The picture is deflated, and its record claims fewer bytes than it inflates to.
    const lying = await zipOf([
      { name: 'pack.json', data: JSON.stringify(manifestOf(one)) },
      { name: fileA, data: a, compress: true },
    ]);
    const record = centralRecord(lying, fileA);
    lying.writeUInt32LE(a.length - 10, record + 24);
    const lied = await importZip(lying);
    expect(lied.status).toBe(400);
    expect(lied.error).toBe(`${fileA} 解压失败，压缩包可能已经损坏`);

    const encrypted = await packZip(one);
    const manifestRecord = centralRecord(encrypted, 'pack.json');
    encrypted.writeUInt16LE(encrypted.readUInt16LE(manifestRecord + 8) | 1, manifestRecord + 8);
    expect(await importZip(encrypted)).toEqual(refused('压缩包里的 pack.json 是加密的'));

    // Refused from the entry records alone, before any entry is inflated.
    const opened = vi.spyOn(yauzl.ZipFile.prototype, 'openReadStream');
    const imploded = await packZip(one);
    imploded.writeUInt16LE(12, centralRecord(imploded, fileA) + 10);
    expect(await importZip(imploded)).toEqual(refused(`压缩包里的 ${fileA} 用了不支持的压缩方式`));
    const directory = renameInPlace(
      await packZip(one, [{ name: 'stickersQ', data: 'x' }]),
      'stickersQ',
      'stickers/',
    );
    expect(await importZip(directory)).toEqual(refused('stickers/ 是目录，不能有内容'));

    // The two limits differ, so each entry is checked against its own.
    const limits = h.services.settings.get();
    h.services.settings.override({
      ...limits,
      importExport: { ...limits.importExport, maxJsonBytes: 10_000, maxStickerBytes: 20_000 },
    });
    expect(
      await importZip(
        await zipOf([
          { name: 'pack.json', data: JSON.stringify(manifestOf(one)).padEnd(10_001, ' ') },
          { name: fileA, data: a, compress: false },
        ]),
      ),
    ).toEqual(refused('pack.json 解压后超过 10000 字节'));
    const large = Buffer.alloc(20_001, 7);
    expect(
      await importZip(await packZip([{ shortCode: 'large', picture: large, ext: 'png' }])),
    ).toEqual(refused(`${fileOf(large, 'png')} 解压后超过 20000 字节`));
    expect(opened).not.toHaveBeenCalled();
    opened.mockRestore();

    const settings = h.services.settings.get();
    h.services.settings.override({
      ...settings,
      importExport: { ...settings.importExport, maxZipEntries: 2 },
    });
    expect(
      await importZip(
        await packZip([
          { shortCode: 'a', picture: a, ext: 'png' },
          { shortCode: 'b', picture: b, ext: 'png' },
        ]),
      ),
    ).toEqual(refused('压缩包里的文件超过 2 个'));

    const maxZip = settings.importExport.maxZipBytes;
    expect(
      await errorOf(
        await h.request('/api/uploads', 'POST', {
          purpose: 'sticker_pack',
          name: 'pack.zip',
          size: maxZip + 1,
          lastModified: 0,
        }),
      ),
    ).toEqual({ status: 413, error: `文件不能超过 ${maxZip / 1_000_000} MB` });

    expect(packCount(h)).toBe(0);
    expect(h.handle.db.select().from(stickers).all()).toEqual([]);
    expect(h.services.mediaStore.pinnedIds()).toEqual([]);
  });

  it('refuses a high-ratio archive from its records, before inflating any entry', async () => {
    const { h } = await serve();
    const settings = h.services.settings.get();
    h.services.settings.override({
      ...settings,
      importExport: { ...settings.importExport, maxUnpackedBytes: 1_000_000 },
    });
    const zeros = Buffer.alloc(400_000);
    const zip = await zipOf([
      { name: 'pack.json', data: '{}' },
      ...[1, 2, 3].map((i) => ({
        name: `stickers/${md5Of(Buffer.from([i]))}.png`,
        data: zeros,
      })),
    ]);
    expect(zip.length).toBeLessThan(10_000);
    const opened = vi.spyOn(yauzl.ZipFile.prototype, 'openReadStream');
    expect(await errorOf(await importPack(h, zip))).toEqual({
      status: 400,
      error: '压缩包解压后超过 1000000 字节',
    });
    expect(opened).not.toHaveBeenCalled();
  });

  it('refuses a picture over the pixel limit with the upload text', async () => {
    const { h } = await serve();
    const settings = h.services.settings.get();
    h.services.settings.override({
      ...settings,
      media: { ...settings.media, stillMaxMegapixels: 10 },
    });
    const huge = await solidPng(3200, 3200, [10, 20, 30]);
    const zip = await packZip([{ shortCode: 'big', picture: huge, ext: 'png' }]);
    expect(await errorOf(await importPack(h, zip))).toEqual({
      status: 400,
      error: `${fileOf(huge, 'png')}：图片太大，超过像素上限`,
    });
    expect(packCount(h)).toBe(0);
  });

  it('inflates and stores one picture at a time, builds renditions and releases every pin', async () => {
    const { h } = await serve();
    const a = await noiseImage(21, { width: 32, height: 24 });
    const gif = await animatedGif(noiseFrames(4, 30));
    const events: string[] = [];
    const open = yauzl.ZipFile.prototype.openReadStream;
    vi.spyOn(yauzl.ZipFile.prototype, 'openReadStream').mockImplementation(function (
      this: yauzl.ZipFile,
      entry: yauzl.Entry,
      ...rest: unknown[]
    ) {
      events.push(`open ${entry.fileName}`);
      return Reflect.apply(open, this, [entry, ...rest]);
    } as typeof open);
    const analyzer = h.services.mediaAnalyzer;
    const prepareUpload = analyzer.prepareUpload.bind(analyzer);
    vi.spyOn(analyzer, 'prepareUpload').mockImplementation(async (bytes) => {
      events.push(`prepare ${md5Of(bytes)}`);
      const result = await prepareUpload(bytes);
      events.push('prepared');
      return result;
    });

    const zip = await packZip([
      { shortCode: 'a', picture: a, ext: 'png' },
      { shortCode: 'wave', picture: gif, ext: 'gif' },
    ]);
    const res = await importPack(h, zip);
    expect(res.status).toBe(201);
    expect(events).toEqual([
      'open pack.json',
      `open ${fileOf(a, 'png')}`,
      `prepare ${md5Of(a)}`,
      'prepared',
      `open ${fileOf(gif, 'gif')}`,
      `prepare ${md5Of(gif)}`,
      'prepared',
    ]);
    const link = (relation: string) =>
      h.handle.db
        .select()
        .from(mediaLinks)
        .where(and(eq(mediaLinks.fromContentId, md5Of(gif)), eq(mediaLinks.relation, relation)))
        .get();
    expect(link('anim_video')).toBeDefined();
    expect(link('frame_sheet')).toBeDefined();
    expect(
      h.handle.db
        .select()
        .from(mediaItems)
        .where(eq(mediaItems.contentId, md5Of(gif)))
        .get(),
    ).toMatchObject({ mediaKind: 'gif', frameCount: 4 });
    expect(h.services.mediaStore.pinnedIds()).toEqual([]);

    // A refusal after the first picture was stored releases its pin too.
    const b = await noiseImage(22, { width: 32, height: 24 });
    const failing = await packZip([
      { shortCode: 'b', picture: b, ext: 'png' },
      { shortCode: 'c', picture: a, ext: 'jpg' },
    ]);
    expect((await importPack(h, failing)).status).toBe(400);
    expect(h.services.mediaStore.pinnedIds()).toEqual([]);
  });

  it('deletes the pictures it stored when the rows fail', async () => {
    const { h } = await serve();
    const pack = await h.json<{ id: string }>('/api/sticker-packs', 'POST', {
      name: '已有',
      description: '测试用',
    });
    const known = await noiseImage(31, { width: 32, height: 24 });
    const knownId = await uploadSticker(h, pack.body.id, 'known', {
      uploadId: await h.uploadFile('sticker', known),
    });
    const a = await noiseImage(32, { width: 32, height: 24 });
    const b = await noiseImage(33, { width: 32, height: 24 });
    const zip = await packZip([
      { shortCode: 'a', picture: a, ext: 'png' },
      { shortCode: 'b', picture: b, ext: 'png' },
      { shortCode: 'known', picture: known, ext: 'png' },
    ]);
    h.handle.sqlite.exec(
      "CREATE TRIGGER refuse_pack BEFORE INSERT ON sticker_packs BEGIN SELECT RAISE(ABORT, 'pack refused by the test'); END",
    );
    const res = await importPack(h, zip);
    expect(res.status).toBe(500);
    h.handle.sqlite.exec('DROP TRIGGER refuse_pack');

    const item = (contentId: string) =>
      h.handle.db.select().from(mediaItems).where(eq(mediaItems.contentId, contentId)).get();
    expect(item(md5Of(a))).toBeUndefined();
    expect(item(md5Of(b))).toBeUndefined();
    expect(item(knownId)).toBeDefined();
    expect(fs.existsSync(objectPath(h, md5Of(a), 'png'))).toBe(false);
    expect(fs.existsSync(objectPath(h, md5Of(b), 'png'))).toBe(false);
    expect(packCount(h)).toBe(1);
    expect(h.services.mediaStore.pinnedIds()).toEqual([]);
    expect(fs.existsSync(objectPath(h, knownId, 'png'))).toBe(true);
  });
});
