import crypto from 'node:crypto';
import type { Readable } from 'node:stream';
import { buffer as readAll } from 'node:stream/consumers';
import { type StickerPackExportDto, stickerPackManifestSchema } from '@eku-pi/shared';
import { asc, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import yauzl from 'yauzl';
import yazl from 'yazl';
import { z } from 'zod';
import type { DatabaseHandle } from '../db/database.js';
import { newId } from '../db/ids.js';
import { stickerPacks, stickers } from '../db/schema.js';
import { type MediaAnalyzer, UPLOAD_REFUSAL_ERRORS } from '../media/analyzer.js';
import { writePreparedMedia } from '../media/commit.js';
import type { MediaFiles } from '../media/media-files.js';
import { detectMimeFromMagic, isAnimatedWebp } from '../media/store.js';
import type { PreparedMedia } from '../media/types.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { RuntimeSettings } from '../settings/runtime-settings.js';
import type { Clock } from '../util/clock.js';
import { errorText } from '../util/error-text.js';
import { HttpError, requireNoSurroundingSpace } from '../util/http-error.js';
import { jsonFileText } from './persona.js';

/**
 * Every entry's timestamp, so exporting a pack again gives the same bytes in any time zone. yazl
 * writes the DOS date and time from the Date's local fields, so a local midnight built at each
 * export reads 2000-01-01 00:00 wherever the server runs; without the UT extra field no instant,
 * which would differ between zones, goes into the file.
 */
function fixedEntryTime(): { mtime: Date; forceDosTimestamp: true } {
  return { mtime: new Date(2000, 0, 1), forceDosTimestamp: true };
}

const STICKER_PACK_KIND = 'eku-pi.sticker-pack';
const MANIFEST_ENTRY = 'pack.json';
const STICKER_DIR_ENTRY = 'stickers/';
/** A picture entry's name: its MD5 and an extension of MIME_OF_EXTENSION. */
const IMAGE_ENTRY = /^stickers\/([0-9a-f]{32})\.([a-z]+)$/;

const MIME_OF_EXTENSION = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
} as const;
type ImageExtension = keyof typeof MIME_OF_EXTENSION;

const EXTENSION_OF_MIME: Readonly<Record<string, ImageExtension>> = Object.fromEntries(
  Object.entries(MIME_OF_EXTENSION).map(([ext, mime]) => [mime, ext as ImageExtension]),
);

function isImageExtension(ext: string): ext is ImageExtension {
  return Object.hasOwn(MIME_OF_EXTENSION, ext);
}

interface ImageEntry {
  entry: yauzl.Entry;
  md5: string;
  ext: ImageExtension;
}

/** The MD5 and extension a picture entry's name gives; null for any other name. */
function parseImageName(name: string): Omit<ImageEntry, 'entry'> | null {
  const match = IMAGE_ENTRY.exec(name);
  const md5 = match?.[1];
  const ext = match?.[2];
  if (md5 === undefined || ext === undefined || !isImageExtension(ext)) return null;
  return { md5, ext };
}

/** Read before the strict parse, so another program's file or a later version gets a plain answer. */
const manifestHeaderSchema = z.looseObject({
  schemaVersion: z.literal(1),
  kind: z.literal(STICKER_PACK_KIND),
});

type ImportLimits = RuntimeSettings['importExport'];

function md5Of(bytes: Buffer): string {
  return crypto.createHash('md5').update(bytes).digest('hex');
}

export interface StickerPackExportDeps {
  handle: DatabaseHandle;
  files: Pick<MediaFiles, 'item' | 'locate' | 'read'>;
  analyzer: Pick<MediaAnalyzer, 'uploadProbeError'>;
}

const PROBE_EXPORT_ERRORS = {
  pixel_limit: '超过像素上限',
  unreadable: '无法读取',
} as const;

/**
 * The picture of a sticker as it goes into the zip: named by its MD5, which must still be the
 * MD5 of the bytes on disk. null when the row, the file or the bytes do not hold.
 */
async function readStickerPicture(
  files: StickerPackExportDeps['files'],
  contentId: string,
): Promise<{ file: string; bytes: Buffer } | null> {
  const item = files.item(contentId);
  if (item?.hashType !== 'md5') return null;
  const ext = EXTENSION_OF_MIME[item.mimeType];
  if (ext === undefined) return null;
  const located = files.locate(contentId, 'original');
  if (located === null) return null;
  const bytes = await files.read(located);
  if (bytes === null || md5Of(bytes) !== contentId) return null;
  return { file: `stickers/${contentId}.${ext}`, bytes };
}

/**
 * The pack as a zip: pack.json (deflated) first, then each picture once, stored as it is, in the
 * order of the stickers' codes. null when the pack does not exist. The cache never evicts a
 * sticker's picture, so a missing or changed file is reported, not skipped. A picture the import
 * would refuse under this instance's limits is reported too, so the owner learns it here rather
 * than when importing: a sticker chosen from the library keeps a picture the probe fails.
 */
export async function exportStickerPack(
  deps: StickerPackExportDeps,
  packId: string,
): Promise<{ name: string; zip: Buffer } | null> {
  const pack = deps.handle.db.select().from(stickerPacks).where(eq(stickerPacks.id, packId)).get();
  if (!pack) return null;
  const rows = deps.handle.db
    .select()
    .from(stickers)
    .where(eq(stickers.packId, packId))
    .orderBy(asc(stickers.shortCode))
    .all();
  const pictures = new Map<string, Buffer>();
  const entries: StickerPackExportDto['stickers'] = [];
  for (const row of rows) {
    const picture = await readStickerPicture(deps.files, row.contentId);
    if (picture === null) {
      throw new HttpError(409, `表情 ${row.shortCode} 的图片文件缺失或已损坏，无法导出`);
    }
    if (!pictures.has(picture.file)) {
      const probeError = await deps.analyzer.uploadProbeError(picture.bytes);
      if (probeError !== null) {
        throw new HttpError(
          409,
          `表情 ${row.shortCode} 的图片${PROBE_EXPORT_ERRORS[probeError]}，导入时会被拒绝，无法导出`,
        );
      }
      pictures.set(picture.file, picture.bytes);
    }
    entries.push({
      shortCode: row.shortCode,
      file: picture.file,
      md5: row.contentId,
      description: row.description,
    });
  }
  const manifest = stickerPackManifestSchema.safeParse({
    schemaVersion: 1,
    kind: STICKER_PACK_KIND,
    name: pack.name,
    description: pack.description,
    stickers: entries,
  });
  if (!manifest.success) {
    throw new Error(
      `Sticker pack ${packId} holds values its export refuses: ${manifest.error.message}`,
    );
  }

  const zip = new yazl.ZipFile();
  zip.addBuffer(Buffer.from(jsonFileText(manifest.data)), MANIFEST_ENTRY, fixedEntryTime());
  for (const [file, bytes] of pictures) {
    // Pictures are compressed already.
    zip.addBuffer(bytes, file, { ...fixedEntryTime(), compress: false });
  }
  zip.end();
  const failed = new Promise<never>((_, reject) => zip.once('error', reject));
  return { name: pack.name, zip: await Promise.race([readAll(zip.outputStream), failed]) };
}

export interface StickerPackImportDeps {
  handle: DatabaseHandle;
  files: Pick<MediaFiles, 'animationRenditions' | 'deleteIfUnreferenced'>;
  analyzer: Pick<MediaAnalyzer, 'prepareUpload'>;
  settings: AppSettingsService;
  logger: Logger;
  clock: Clock;
}

interface ZipDirectory {
  manifest: yauzl.Entry;
  /** Picture entries by name, in the archive's order. */
  images: Map<string, ImageEntry>;
}

/** yauzl's reasons for refusing an entry's name; the name follows the colon. */
const UNSAFE_NAME =
  /^(?:invalid characters in fileName|absolute path|invalid relative path): (.*)$/s;

/** yauzl's reasons are English, so the owner gets a Chinese text and the reason is logged. */
function unreadable(err: unknown, logger: Logger): HttpError {
  const name = UNSAFE_NAME.exec(errorText(err))?.[1];
  if (name !== undefined) return new HttpError(400, `压缩包里有不允许的文件名：${name}`);
  logger.warn({ err }, 'An uploaded sticker pack could not be read as a zip archive');
  return new HttpError(400, '压缩包无法读取，可能不是 zip 文件，或者已经损坏');
}

async function openZip(bytes: Buffer, logger: Logger): Promise<yauzl.ZipFile> {
  try {
    return await yauzl.fromBufferPromise(bytes, {
      lazyEntries: true,
      autoClose: false,
      validateEntrySizes: true,
      strictFileNames: true,
      decodeStrings: true,
    });
  } catch (err) {
    throw unreadable(err, logger);
  }
}

/**
 * Every entry record, read before any entry is inflated. The declared sizes bound what is ever
 * inflated, since validateEntrySizes fails a stream that inflates to any other size, so a
 * high-ratio archive is refused here.
 */
async function readDirectory(
  zip: yauzl.ZipFile,
  limits: ImportLimits,
  logger: Logger,
): Promise<ZipDirectory> {
  if (zip.entryCount > limits.maxZipEntries) {
    throw new HttpError(400, `压缩包里的文件超过 ${limits.maxZipEntries} 个`);
  }
  const names = new Set<string>();
  const images = new Map<string, ImageEntry>();
  let manifest: yauzl.Entry | null = null;
  let unpacked = 0;
  try {
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      if (names.has(name)) throw new HttpError(400, `压缩包里有重名的文件：${name}`);
      names.add(name);
      const image = parseImageName(name);
      let maxBytes: number;
      if (name === MANIFEST_ENTRY) {
        manifest = entry;
        maxBytes = limits.maxJsonBytes;
      } else if (name === STICKER_DIR_ENTRY) {
        maxBytes = 0;
      } else if (image !== null) {
        images.set(name, { entry, ...image });
        maxBytes = limits.maxStickerBytes;
      } else {
        throw new HttpError(400, `压缩包里有不认识的文件：${name}`);
      }
      if (entry.isEncrypted()) throw new HttpError(400, `压缩包里的 ${name} 是加密的`);
      if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
        throw new HttpError(400, `压缩包里的 ${name} 用了不支持的压缩方式`);
      }
      if (entry.uncompressedSize > maxBytes) {
        throw new HttpError(
          400,
          name === STICKER_DIR_ENTRY
            ? `${name} 是目录，不能有内容`
            : `${name} 解压后超过 ${maxBytes} 字节`,
        );
      }
      unpacked += entry.uncompressedSize;
      if (unpacked > limits.maxUnpackedBytes) {
        throw new HttpError(400, `压缩包解压后超过 ${limits.maxUnpackedBytes} 字节`);
      }
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw unreadable(err, logger);
  }
  if (manifest === null) throw new HttpError(400, `压缩包里没有 ${MANIFEST_ENTRY}`);
  return { manifest, images };
}

/** One entry's bytes: at most its declared size, which the directory pass checked. */
async function inflate(zip: yauzl.ZipFile, entry: yauzl.Entry, logger: Logger): Promise<Buffer> {
  let stream: Readable | null = null;
  try {
    stream = await zip.openReadStreamPromise(entry);
    return await readAll(stream);
  } catch (err) {
    logger.warn(
      { err, entry: entry.fileName },
      'An entry of an uploaded sticker pack failed to inflate',
    );
    throw new HttpError(400, `${entry.fileName} 解压失败，压缩包可能已经损坏`);
  } finally {
    stream?.destroy();
  }
}

async function readManifest(
  zip: yauzl.ZipFile,
  dir: ZipDirectory,
  logger: Logger,
): Promise<StickerPackExportDto> {
  const bytes = await inflate(zip, dir.manifest, logger);
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    throw new HttpError(400, `${MANIFEST_ENTRY} 不是 UTF-8 编码的 JSON`);
  }
  if (!manifestHeaderSchema.safeParse(raw).success) {
    throw new HttpError(400, '文件不是 Eku π 表情包导出文件，或版本不受支持');
  }
  const manifest = stickerPackManifestSchema.parse(raw);
  requireNoSurroundingSpace(manifest.name, '表情包名称');
  requireNoSurroundingSpace(manifest.description, '表情包备注');
  const codes = new Set<string>();
  const used = new Set<string>();
  for (const sticker of manifest.stickers) {
    requireNoSurroundingSpace(sticker.shortCode, '表情编号');
    requireNoSurroundingSpace(sticker.description, '表情说明');
    if (codes.has(sticker.shortCode)) {
      throw new HttpError(400, `表情编号 ${sticker.shortCode} 重复`);
    }
    codes.add(sticker.shortCode);
    if (parseImageName(sticker.file)?.md5 !== sticker.md5) {
      throw new HttpError(400, `表情 ${sticker.shortCode} 的 file 和 md5 不一致`);
    }
    if (!dir.images.has(sticker.file)) {
      throw new HttpError(400, `表情 ${sticker.shortCode} 的图片 ${sticker.file} 不在压缩包里`);
    }
    used.add(sticker.file);
  }
  for (const name of dir.images.keys()) {
    if (!used.has(name)) throw new HttpError(400, `压缩包里的 ${name} 没有表情用到`);
  }
  return manifest;
}

/**
 * One picture entry, checked against its name and stored with its analysis. The caller keeps the
 * returned pin and drops the bytes, so memory holds the zip and one picture at a time.
 */
async function preparePicture(
  analyzer: StickerPackImportDeps['analyzer'],
  zip: yauzl.ZipFile,
  name: string,
  image: ImageEntry,
  logger: Logger,
): Promise<PreparedMedia> {
  const bytes = await inflate(zip, image.entry, logger);
  if (md5Of(bytes) !== image.md5) {
    throw new HttpError(400, `${name} 的内容和文件名里的 MD5 不一致`);
  }
  if (detectMimeFromMagic(bytes) !== MIME_OF_EXTENSION[image.ext]) {
    throw new HttpError(400, `${name} 的内容和扩展名不一致`);
  }
  // An uploaded animated WebP is stored as its GIF, so no sticker's picture is one, and its
  // GIF's id could never equal the MD5 in the name.
  if (isAnimatedWebp(bytes)) {
    throw new HttpError(400, `${name} 是动态 WebP，Eku π 导出的表情包里不会有它`);
  }
  const result = await analyzer.prepareUpload(bytes);
  if (!result.ok) throw new HttpError(400, `${name}：${UPLOAD_REFUSAL_ERRORS[result.error]}`);
  return result.prepared;
}

/**
 * A sticker-pack zip as a new pack, unassigned: a code its stickers share with another pack
 * surfaces when the owner assigns it. Nothing is written to the database unless every check
 * passes, and the pictures stored before a failure are deleted again.
 */
export async function importStickerPack(
  deps: StickerPackImportDeps,
  bytes: Buffer,
): Promise<{ id: string; stickerCount: number }> {
  const zip = await openZip(bytes, deps.logger);
  try {
    const dir = await readDirectory(zip, deps.settings.get().importExport, deps.logger);
    const manifest = await readManifest(zip, dir, deps.logger);
    const prepared: PreparedMedia[] = [];
    try {
      for (const [name, image] of dir.images) {
        const picture = await preparePicture(deps.analyzer, zip, name, image, deps.logger);
        prepared.push(picture);
        if (picture.stored.contentId !== image.md5) {
          throw new HttpError(400, `${name} 存入后的 MD5 和文件名不一致`);
        }
      }
      const now = deps.clock.now();
      const packId = newId('spk');
      deps.handle.db.transaction(
        () => {
          for (const picture of prepared) writePreparedMedia(deps.handle, picture, now);
          deps.handle.db
            .insert(stickerPacks)
            .values({
              id: packId,
              name: manifest.name,
              description: manifest.description,
              createdAt: now,
              updatedAt: now,
            })
            .run();
          for (const sticker of manifest.stickers) {
            deps.handle.db
              .insert(stickers)
              .values({
                id: newId('stk'),
                packId,
                contentId: sticker.md5,
                shortCode: sticker.shortCode,
                description: sticker.description,
                createdAt: now,
                updatedAt: now,
              })
              .run();
          }
        },
        { behavior: 'immediate' },
      );
      // Built now, as for an uploaded sticker, so the stickers are matched and shown from their
      // frames at once; one that fails is built when first needed.
      for (const picture of prepared) {
        const contentId = picture.stored.contentId;
        try {
          await deps.files.animationRenditions(contentId, { create: true });
        } catch (err) {
          deps.logger.warn(
            { err, contentId },
            'Failed to build the renditions of an imported sticker',
          );
        }
      }
      return { id: packId, stickerCount: manifest.stickers.length };
    } finally {
      for (const picture of prepared) picture.release();
      // Nothing happens to a picture whose row was committed, now or by something else before.
      for (const { stored } of prepared) {
        await deps.files.deleteIfUnreferenced(stored.contentId, stored.relativePath);
      }
    }
  } finally {
    zip.close();
  }
}
