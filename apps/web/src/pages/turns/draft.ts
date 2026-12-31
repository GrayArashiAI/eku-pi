import type { OwnerMessage, WorkspaceFileAdded } from '@eku-pi/shared';
import { useSyncExternalStore } from 'react';
import { apiFetch } from '../../api/client.js';
import { type UploadProgress, uploadFile } from '../../api/upload.js';
import {
  nameOf,
  removeFromWorkspace,
  toWorkspace,
  type WorkspaceFile,
} from '../../api/workspace.js';

export interface DraftFile {
  id: number;
  name: string;
  byteLength: number | null;
  /** null for one that was chosen in the workspace. */
  file: File | null;
  /** Where it is in the chat's workspace, once it is there. */
  path: string | null;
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

function attach(
  entityId: string,
  files: ReadonlyArray<Pick<DraftFile, 'name' | 'byteLength' | 'file' | 'path'>>,
): void {
  const draft = draftOf(entityId);
  if (draft.sending) return;
  const added = files.map((file) => {
    lastFileId += 1;
    return { ...file, id: lastFileId, progress: null, failed: false };
  });
  change(entityId, { files: [...draft.files, ...added], error: null });
}

export function attachFiles(entityId: string, files: readonly File[]): void {
  attach(
    entityId,
    files.map((file) => ({ name: file.name, byteLength: file.size, file, path: null })),
  );
}

/** Files that are in the chat's workspace already; one that is attached is not added again. */
export function attachFromWorkspace(entityId: string, files: readonly WorkspaceFile[]): void {
  const attached = new Set(draftOf(entityId).files.map((f) => f.path));
  attach(
    entityId,
    files
      .filter(({ path }) => !attached.has(path))
      .map((file) => ({ ...file, name: nameOf(file.path), file: null })),
  );
}

export function detachFile(entityId: string, id: number): void {
  const { files } = draftOf(entityId);
  const gone = files.find((f) => f.id === id);
  change(entityId, { files: files.filter((f) => f.id !== id), error: null });
  // It went up for a message that then failed, and nothing else names it. What was chosen in the
  // workspace stays there.
  if (gone?.file && gone.path !== null) removeFromWorkspace(entityId, gone.path).catch(() => {});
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
 * Puts the files into the chat's workspace, one after another, then sends the message that names
 * them. true once it is sent; otherwise the draft stays, with the files that are there already.
 */
export async function sendDraft(entityId: string): Promise<boolean> {
  const { text, files, sending } = draftOf(entityId);
  if (sending) return false;
  const controller = new AbortController();
  running.set(entityId, controller);
  change(entityId, { sending: true, error: null });
  try {
    const paths: string[] = [];
    for (const { id, file, path } of files) {
      if (path !== null) paths.push(path);
      else if (file !== null) paths.push(await put(id, file));
    }
    controller.signal.throwIfAborted();
    await postOwnerMessage(entityId, { text: text.trim(), files: paths });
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

  async function put(id: number, file: File): Promise<string> {
    changeFile(entityId, id, { failed: false });
    try {
      const { path } = await uploadFile<WorkspaceFileAdded>({
        ...toWorkspace(entityId, file, { existing: 'number' }),
        signal: controller.signal,
        onProgress: (progress) => changeFile(entityId, id, { progress }),
      });
      changeFile(entityId, id, { path, progress: null });
      return path;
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
