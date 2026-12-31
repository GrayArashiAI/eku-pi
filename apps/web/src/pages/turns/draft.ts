import { characterPath, type FileAdded, type OwnerMessage, SHARED_PLACE } from '@eku-pi/shared';
import { useSyncExternalStore } from 'react';
import { apiFetch } from '../../api/client.js';
import { nameOf, type PlacedFile, toPlace } from '../../api/files.js';
import { type UploadProgress, uploadFile } from '../../api/upload.js';

type Stored = Pick<PlacedFile, 'place' | 'path'>;

export interface DraftFile {
  id: number;
  name: string;
  byteLength: number | null;
  /** null for one that was chosen among those that are there already. */
  file: File | null;
  /** Where it is, once it is there. */
  stored: Stored | null;
  /** Of one that was chosen, when that is known. */
  modifiedAt: number | null;
  /** While it is on its way. */
  progress: UploadProgress | null;
  failed: boolean;
}

/** What is typed and attached but not sent. */
export interface Draft {
  text: string;
  files: readonly DraftFile[];
  sending: boolean;
  error: string | null;
}

const EMPTY: Draft = { text: '', files: [], sending: false, error: null };

/** By entity; a draft outlives a look at another chat or page, and so does its sending. */
const drafts = new Map<string, Draft>();
const running = new Map<string, AbortController>();
const listeners = new Set<() => void>();
let lastFileId = 0;

export function draftOf(entityId: string): Draft {
  return drafts.get(entityId) ?? EMPTY;
}

function change(entityId: string, patch: Partial<Draft>): void {
  drafts.set(entityId, { ...draftOf(entityId), ...patch });
  for (const notify of listeners) notify();
}

function changeFile(entityId: string, id: number, patch: Partial<DraftFile>): void {
  change(entityId, {
    files: draftOf(entityId).files.map((f) => (f.id === id ? { ...f, ...patch } : f)),
  });
}

function subscribe(notify: () => void): () => void {
  listeners.add(notify);
  return () => listeners.delete(notify);
}

export function useDraft(entityId: string): Draft {
  return useSyncExternalStore(subscribe, () => draftOf(entityId));
}

export function writeDraft(entityId: string, text: string): void {
  change(entityId, { text });
}

/** As the character names it, which tells the files of all places in one chat apart. */
const namedBy = ({ place, path }: Stored) => characterPath(place, path);

const isAttached = (named: string, { files }: Draft) =>
  files.some(({ stored }) => stored !== null && namedBy(stored) === named);

/** false while the message is being sent, when nothing more goes along. */
function attach(
  entityId: string,
  files: ReadonlyArray<Omit<DraftFile, 'id' | 'progress' | 'failed'>>,
): boolean {
  const draft = draftOf(entityId);
  if (draft.sending) return false;
  const added = files.map((file) => {
    lastFileId += 1;
    return { ...file, id: lastFileId, progress: null, failed: false };
  });
  change(entityId, { files: [...draft.files, ...added], error: null });
  return true;
}

export function attachFiles(entityId: string, files: readonly File[]): void {
  attach(
    entityId,
    files.map((file) => ({
      name: file.name,
      byteLength: file.size,
      file,
      stored: null,
      modifiedAt: null,
    })),
  );
}

/**
 * Files of the shared area or of the chat's workspace; one that is attached is not added again.
 * false when the message is being sent and takes none.
 */
export function attachExisting(entityId: string, files: readonly PlacedFile[]): boolean {
  const draft = draftOf(entityId);
  return attach(
    entityId,
    files
      .filter((file) => !isAttached(namedBy(file), draft))
      .map(({ place, path, byteLength, modifiedAt }) => ({
        name: nameOf(path),
        byteLength,
        file: null,
        stored: { place, path },
        modifiedAt,
      })),
  );
}

/** Takes a file off the message. Where it is stored, it stays. */
export function detachFile(entityId: string, id: number): void {
  const { files } = draftOf(entityId);
  change(entityId, { files: files.filter((f) => f.id !== id), error: null });
}

export function postOwnerMessage(
  entityId: string,
  body: { text: string; files?: string[] },
): Promise<OwnerMessage> {
  return apiFetch(`/api/entities/${entityId}/owner-messages`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

/**
 * Puts the files into the shared area, one after another, then sends the message that names them.
 * true once it is sent; otherwise the draft stays, with the files that are there already.
 */
export async function sendDraft(entityId: string): Promise<boolean> {
  const { text, files, sending } = draftOf(entityId);
  if (sending) return false;
  const controller = new AbortController();
  running.set(entityId, controller);
  change(entityId, { sending: true, error: null });
  try {
    // The same file attached twice is stored once.
    const named = new Set<string>();
    for (const { id, file, stored } of files) {
      if (stored !== null) named.add(namedBy(stored));
      else if (file !== null) named.add(namedBy(await put(id, file)));
    }
    controller.signal.throwIfAborted();
    await postOwnerMessage(entityId, { text: text.trim(), files: [...named] });
    drafts.delete(entityId);
    change(entityId, {});
    return true;
  } catch (err) {
    change(entityId, {
      sending: false,
      error: controller.signal.aborted ? null : (err as Error).message,
    });
    return false;
  } finally {
    running.delete(entityId);
  }

  async function put(id: number, file: File): Promise<Stored> {
    changeFile(entityId, id, { failed: false });
    try {
      const { path } = await uploadFile<FileAdded>({
        ...toPlace(SHARED_PLACE, file, { existing: 'number' }),
        signal: controller.signal,
        onProgress: (progress) => changeFile(entityId, id, { progress }),
      });
      const stored = { place: SHARED_PLACE, path };
      changeFile(entityId, id, { stored, progress: null });
      return stored;
    } catch (err) {
      const stopped = controller.signal.aborted;
      changeFile(entityId, id, { progress: null, failed: !stopped });
      throw stopped ? err : new Error(`「${file.name}」没有传上去：${(err as Error).message}`);
    }
  }
}

export function stopSending(entityId: string): void {
  running.get(entityId)?.abort();
}
