import { ApiError, apiSend, readError } from './client.js';

export interface UploadProgress {
  /** `retrying` waits for a connection that failed; `working` is the server's part, after the last piece. */
  phase: 'sending' | 'retrying' | 'working';
  sent: number;
  total: number;
}

export interface UploadRequest {
  file: File;
  purpose: 'sticker' | 'sticker_pack' | 'workspace_file';
  /** What becomes of the file: this request with the upload's id in its body. */
  url: string;
  fields?: Record<string, unknown>;
  signal: AbortSignal;
  onProgress: (progress: UploadProgress) => void;
}

interface OpenedUpload {
  id: string;
  chunkBytes: number;
  /** Pieces that are there already, when the same file was chosen before. */
  received: number[];
}

interface PieceOptions {
  /** Gives up once nothing has moved for this long. */
  idleMs: number;
  signal: AbortSignal;
  onSent: (bytes: number) => void;
}

/** What a test replaces. */
export interface UploadTransport {
  send(url: string, init: RequestInit): Promise<{ status: number; body: unknown }>;
  putPiece(url: string, piece: Blob, options: PieceOptions): Promise<void>;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  now(): number;
}

const PARALLEL_PIECES = 3;
/** How long one request may stand still; it doubles with every failure in a row, up to the maximum. */
const IDLE_MS = 30_000;
const MAX_IDLE_MS = 120_000;
const FIRST_WAIT_MS = 1000;
const MAX_WAIT_MS = 15_000;
/** A connection that stays away this long ends the upload. */
const GIVE_UP_MS = 10 * 60_000;

/** What a proxy answers when the server is out of reach for a moment; the server never does. */
const PASSING_STATUSES = new Set([408, 429, 502, 503, 504, 520, 521, 522, 523, 524, 530]);

class StandstillError extends Error {}

function isConnectionFailure(err: unknown): boolean {
  if (err instanceof ApiError) return PASSING_STATUSES.has(err.status);
  // fetch reports a lost connection as a TypeError, and its own time limit as a TimeoutError.
  return (
    err instanceof TypeError ||
    err instanceof StandstillError ||
    (err instanceof DOMException && err.name === 'TimeoutError')
  );
}

/** XMLHttpRequest, because fetch does not say how much of a body has gone out. */
function putPiece(url: string, piece: Blob, options: PieceOptions): Promise<void> {
  const { idleMs, signal, onSent } = options;
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const xhr = new XMLHttpRequest();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (act: () => void) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      act();
    };
    const onAbort = () =>
      settle(() => {
        xhr.abort();
        reject(signal.reason);
      });
    const moved = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () =>
          settle(() => {
            xhr.abort();
            reject(new StandstillError());
          }),
        idleMs,
      );
    };
    signal.addEventListener('abort', onAbort);
    xhr.upload.onprogress = (e) => {
      moved();
      onSent(e.loaded);
    };
    xhr.onload = () =>
      settle(() => {
        if (xhr.status >= 200 && xhr.status < 300) resolve();
        else reject(readError(xhr.status, xhr.responseText));
      });
    xhr.onerror = () => settle(() => reject(new TypeError('The connection was lost')));
    xhr.open('PUT', url);
    moved();
    xhr.send(piece);
  });
}

const BROWSER: UploadTransport = {
  send: apiSend,
  putPiece,
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    }),
};

/**
 * Sends a file in small pieces, then makes the request that uses it, and gives its answer. A lost
 * connection is waited out, and what has arrived is not sent again, not even when the same file is
 * chosen once more after a failure or a reload.
 */
export async function uploadFile<T>(
  request: UploadRequest,
  transport: UploadTransport = BROWSER,
): Promise<T> {
  try {
    return (await uploadOnce(request, transport)) as T;
  } catch (err) {
    // The server restarted and has forgotten the pieces.
    if (!(err instanceof ApiError) || err.status !== 410) throw err;
    return (await uploadOnce(request, transport)) as T;
  }
}

async function uploadOnce(request: UploadRequest, transport: UploadTransport): Promise<unknown> {
  const { file, purpose, url, fields, signal, onProgress } = request;
  const total = file.size;

  /** Makes a request until it gets through. */
  async function persist<R>(run: (idleMs: number) => Promise<R>, onLost: () => void): Promise<R> {
    let lostAt: number | null = null;
    for (let failures = 0; ; failures += 1) {
      signal.throwIfAborted();
      try {
        return await run(Math.min(IDLE_MS * 2 ** failures, MAX_IDLE_MS));
      } catch (err) {
        if (signal.aborted || !isConnectionFailure(err)) throw err;
        lostAt ??= transport.now();
        if (transport.now() - lostAt >= GIVE_UP_MS) {
          throw new Error('一直连不上服务器。网络恢复后重新提交，会从断开的地方继续。');
        }
      }
      onLost();
      await transport.sleep(Math.min(FIRST_WAIT_MS * 2 ** failures, MAX_WAIT_MS), signal);
    }
  }

  const post = (to: string, body: unknown, onLost: () => void) =>
    persist(
      (idleMs) =>
        transport.send(to, {
          method: 'POST',
          body: JSON.stringify(body),
          signal: AbortSignal.any([signal, AbortSignal.timeout(idleMs)]),
        }),
      onLost,
    );

  const opened = await post(
    '/api/uploads',
    { purpose, name: file.name, size: total, lastModified: file.lastModified },
    () => onProgress({ phase: 'retrying', sent: 0, total }),
  );
  const { id, chunkBytes, received } = opened.body as OpenedUpload;

  try {
    await sendPieces();
    const working = (phase: UploadProgress['phase']) => onProgress({ phase, sent: total, total });
    working('working');
    while (true) {
      const answer = await post(url, { ...fields, uploadId: id }, () => working('retrying'));
      // 202 says that the server is still at it.
      if (answer.status !== 202) return answer.body;
      working('working');
    }
  } catch (err) {
    if (signal.aborted) {
      transport.send(`/api/uploads/${id}`, { method: 'DELETE' }).catch(() => {});
    }
    throw err;
  }

  async function sendPieces(): Promise<void> {
    const there = new Set(received);
    const missing: number[] = [];
    for (let index = 0; index * chunkBytes < total; index += 1) {
      if (!there.has(index)) missing.push(index);
    }
    const pieceOf = (index: number) => file.slice(index * chunkBytes, (index + 1) * chunkBytes);

    let done = total - missing.reduce((bytes, index) => bytes + pieceOf(index).size, 0);
    /** Bytes of the pieces under way. */
    const moving = new Map<number, number>();
    const lost = new Set<number>();
    let shown = 0;
    const report = () => {
      // A piece that starts over does not take the bar back.
      shown = Math.max(shown, done + [...moving.values()].reduce((a, b) => a + b, 0));
      onProgress({ phase: lost.size > 0 ? 'retrying' : 'sending', sent: shown, total });
    };
    report();

    // One piece that fails for good ends the others.
    const failed = new AbortController();
    const either = AbortSignal.any([signal, failed.signal]);
    const sendNext = async (): Promise<void> => {
      for (let index = missing.shift(); index !== undefined; index = missing.shift()) {
        const at = index;
        const piece = pieceOf(at);
        await persist(
          (idleMs) => {
            either.throwIfAborted();
            return transport.putPiece(`/api/uploads/${id}/chunks/${at}`, piece, {
              idleMs,
              signal: either,
              onSent: (bytes) => {
                lost.delete(at);
                moving.set(at, Math.min(bytes, piece.size));
                report();
              },
            });
          },
          () => {
            lost.add(at);
            moving.delete(at);
            report();
          },
        );
        lost.delete(at);
        moving.delete(at);
        done += piece.size;
        report();
      }
    };
    try {
      await Promise.all(Array.from({ length: PARALLEL_PIECES }, sendNext));
    } catch (err) {
      failed.abort();
      throw err;
    }
  }
}
