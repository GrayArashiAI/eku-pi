import type { MediaKind } from '@eku-pi/shared';

export interface StoredMedia {
  contentId: string;
  hashType: 'md5' | 'sha256';
  mediaKind: MediaKind;
  mimeType: string;
  /** Relative to the media directory, POSIX separators. */
  relativePath: string;
  byteSize: number;
}

/** A stored object plus a pin on its content; the caller releases the pin after its DB commit. */
export interface PinnedMedia {
  stored: StoredMedia;
  release(): void;
}

export type Rgb = readonly [number, number, number];

/** What analysis found out about a stored file; recorded on its media_items row. */
export interface MediaAnalysis {
  width: number | null;
  height: number | null;
  frameCount: number | null;
  durationMs: number | null;
  dhashHex: string | null;
  avgRgb: Rgb | null;
  /** Standard deviation of the first frame's greyscale (0–255 scale); low means a flat frame. */
  greyStdev: number | null;
  /** ffprobe codec_name of the first video stream. */
  videoCodec: string | null;
  error:
    | 'decode_budget'
    | 'pixel_limit'
    | 'unreadable'
    | 'webp_convert_failed'
    | 'too_long'
    | 'ffmpeg_missing'
    | null;
  /** describe_status becomes 'unsupported'. */
  unsupported: boolean;
  /**
   * analyzed_at stays null, so startup analyses the item again; an item analysed before keeps
   * that analysis.
   */
  retryAtStartup: boolean;
}

/** The bytes are not the media kind the caller expected. */
export class UnsupportedMediaError extends Error {
  override name = 'UnsupportedMediaError';
}

export interface MediaStore {
  /**
   * Hashes (md5 for image/gif, sha256 otherwise), sniffs the mime type from magic bytes and
   * writes atomically to objects/<id[0..2]>/<id><ext>; an existing object is reused.
   * Throws UnsupportedMediaError when the bytes do not match kindHint. Every write returns the
   * object pinned; the caller releases the pin after its DB commit.
   */
  putBuffer(buf: Buffer, opts: { kindHint?: MediaKind }): Promise<PinnedMedia>;
  putStream(
    body: ReadableStream<Uint8Array>,
    opts: { kindHint: MediaKind; maxBytes: number; signal: AbortSignal },
  ): Promise<PinnedMedia>;
  /**
   * Hashes and sniffs a finished file from createTempPath and moves it into objects/ the same
   * way; an existing object is reused and the temp file removed.
   */
  adoptFile(tempPath: string, opts: { kindHint: MediaKind }): Promise<PinnedMedia>;
  /** Absolute path of a new file under tmp/ with this extension (".mp4"); cleared by clearTempFiles. */
  createTempPath(ext: string): Promise<string>;
  readObject(relativePath: string): Promise<Buffer>;
  /** `length` bytes from `start`; throws when the object ends before them. */
  readObjectRange(relativePath: string, start: number, length: number): Promise<Buffer>;
  /** Absolute path of a stored object; rejects paths that escape the media directory. */
  resolvePath(relativePath: string): string;
  /**
   * Deletes the partial files a process that died mid-write left behind. Runs once per store,
   * before its first write; later calls share that run.
   */
  clearTempFiles(): Promise<void>;
  /** In-process refcount pin on a content id; the returned function releases it once. */
  pin(contentId: string): () => void;
  isPinned(contentId: string): boolean;
  /** Every content id pinned now. */
  pinnedIds(): string[];
  /** Called after the last release of a content id. */
  onUnpinned(listener: (contentId: string) => void): void;
  /**
   * Under the object's lock: deletes the file unless the content is pinned or `canDelete()` is
   * false. A missing file is not an error.
   */
  deleteObject(
    contentId: string,
    relativePath: string,
    canDelete: () => boolean,
  ): Promise<'deleted' | 'kept'>;
  /** Relative paths of every object, for the orphan sweep. */
  listObjects(): AsyncIterable<string>;
}

/** Analysis of a downloaded file, run by the download job around its commit. */
export interface IngestPipeline {
  /** Runs inside the download job before the row is marked ok. Never throws for bad media. */
  prepare(stored: StoredMedia): Promise<PreparedMedia>;
  /** Runs synchronously after the commit, before the job's waiters resolve. */
  afterStored(input: {
    /** null when the file came with no message. */
    messageId: string | null;
    contentId: string;
    created: boolean;
    webpSourceId: string | null;
  }): void;
}

export interface PreparedMedia {
  /** The object message_media points at: the GIF for a converted animated WebP. */
  stored: StoredMedia;
  /** Corrected from the bytes: for pictures 'gif' iff the file has two or more frames. */
  mediaKind: MediaKind;
  analysis: MediaAnalysis;
  /** The animated WebP `stored` was converted from; the commit links it to the GIF. */
  webpSourceId: string | null;
  /** Releases the pins prepare took (the GIF). Called by the job after afterStored. */
  release(): void;
}

export interface MediaIngestService {
  enqueueMessage(messageId: string): void;
  /** Resolves when the media of these messages is settled or the timeout passes; never rejects. */
  waitForMessages(messageIds: readonly string[], timeoutMs: number): Promise<void>;
  recoverPending(now: number): Promise<{ requeued: number; expired: number }>;
  stop(): Promise<void>;
}
