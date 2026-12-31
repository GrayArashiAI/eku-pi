import { type FileAdded, INLINE_UPLOAD_MAX_BYTES } from '@eku-pi/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { ApiError } from '../../api/client.js';
import { type Existing, toPlace } from '../../api/files.js';
import { uploadFile } from '../../api/upload.js';
import { isStillPicture } from '../../components/file-kinds.js';
import { FILES_KEY } from '../../components/files.js';
import type { UploadState } from '../../components/upload.js';
import { formatBytes } from '../format.js';
import type { Notice } from './ActionWindow.js';
import type { Where } from './places.js';

/** The name the server gives an uploaded file. */
export const storedName = (file: File) => file.name.normalize('NFC').trim();

/** Files on their way into one folder. */
export interface Batch {
  files: readonly File[];
  to: Where;
  /** Names of them that are taken there. */
  taken: readonly string[];
}

export type NamesTakenAnswer = Exclude<Existing, 'refuse'> | 'skip';

/** What there is to say about a batch, apart from the files that show in the list. */
export interface Outcome {
  failed: ReadonlyArray<{ name: string; reason: string }>;
  /** How many were not tried after the last of these. */
  left: number;
  /** Names of still pictures that went up and are too large to be sent as one. */
  large: readonly string[];
}

export interface Uploads {
  running: {
    files: readonly File[];
    /** Which of them is on its way, from 1. */
    at: number;
    /** How far it has come. */
    state: UploadState | null;
  } | null;
  /** What waits for an answer; another folder may be open by then. */
  asking: (Batch & { before: Outcome }) | null;
  outcome: Outcome | null;
}

const NOTHING: Outcome = { failed: [], left: 0, large: [] };

/** One batch at a time. It goes on while the owner looks at another page, and is told about after. */
let uploads: Uploads = { running: null, asking: null, outcome: null };
const listeners = new Set<() => void>();
let stopped = false;

function change(patch: Partial<Uploads>): void {
  uploads = { ...uploads, ...patch };
  for (const notify of listeners) notify();
}

export const uploadsNow = () => uploads;

/** A refusal of this one file; the ones after it can still be fine. */
const isAboutFile = (err: unknown) =>
  err instanceof ApiError && [400, 409, 413].includes(err.status);

async function run(
  { files, to, taken }: Batch,
  answer: Existing,
  before: Outcome,
  onAdded: () => void,
): Promise<void> {
  const failed = [...before.failed];
  const large = [...before.large];
  const refused: File[] = [];
  let left = 0;
  stopped = false;
  change({ asking: null, outcome: null });
  for (const [i, file] of files.entries()) {
    if (stopped) break;
    const name = storedName(file);
    const existing = taken.includes(name) ? answer : 'refuse';
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const show = (state: UploadState | null) => change({ running: { files, at: i + 1, state } });
    show(null);
    try {
      await uploadFile<FileAdded>({
        ...toPlace(to.place, file, { folder: to.way.join('/'), existing }),
        signal: controller.signal,
        onProgress: (progress) => show({ progress, cancel }),
      });
    } catch (err) {
      // Cancelled, which leaves the files after it.
      if (controller.signal.aborted) continue;
      // Taken by a file that the list leaves out, or by one that came since.
      if (existing === 'refuse' && err instanceof ApiError && err.status === 409) {
        refused.push(file);
        continue;
      }
      failed.push({ name: file.name, reason: (err as Error).message });
      if (isAboutFile(err)) continue;
      left = files.length - i - 1;
      break;
    }
    onAdded();
    if (isStillPicture(name) && file.size > INLINE_UPLOAD_MAX_BYTES) large.push(name);
  }
  const outcome = { failed, left, large };
  change({
    running: null,
    outcome: failed.length > 0 || large.length > 0 ? outcome : null,
    asking:
      refused.length > 0
        ? { files: refused, to, taken: refused.map(storedName), before: outcome }
        : null,
  });
}

/** Puts files into a folder one after another, and asks once about the names that are taken. */
export async function addFiles(batch: Batch, onAdded: () => void): Promise<void> {
  if (uploads.running !== null) return;
  if (batch.taken.length > 0) change({ asking: { ...batch, before: NOTHING }, outcome: null });
  else await run(batch, 'refuse', NOTHING, onAdded);
}

export async function answerTaken(answer: NamesTakenAnswer, onAdded: () => void): Promise<void> {
  const { asking } = uploads;
  if (asking === null) return;
  const { files, taken, before } = asking;
  if (answer !== 'skip') return run(asking, answer, before, onAdded);
  const rest = files.filter((file) => !taken.includes(storedName(file)));
  if (rest.length > 0) await run({ ...asking, files: rest }, 'refuse', before, onAdded);
  else change({ asking: null });
}

/** Nothing of the batch goes up. */
export const dismissTaken = () => change({ asking: null });
export const forgetOutcome = () => {
  if (uploads.outcome !== null) change({ outcome: null });
};

export function stopUploads(): void {
  stopped = true;
  uploads.running?.state?.cancel();
}

/** What the page says of it. */
export function outcomeNotice({ failed, left, large }: Outcome): Notice {
  const largeText =
    large.length > 0 &&
    `${large.join('、')} 超过 ${formatBytes(INLINE_UPLOAD_MAX_BYTES)}，只能当文件发，不能当图片发`;
  const [first, ...others] = failed;
  if (first === undefined) return { tone: 'warning', title: largeText || '' };
  // Many of the server's sentences begin with the name already.
  const reasons = failed.map(({ name, reason }) =>
    others.length === 0 || reason.startsWith(`「${name}」`) ? reason : `「${name}」：${reason}`,
  );
  return {
    tone: 'destructive',
    title:
      others.length === 0 ? `「${first.name}」没有传上去` : `有 ${failed.length} 个文件没有传上去`,
    detail: [
      reasons.map((reason) => reason.replace(/。$/, '')).join('；'),
      left > 0 && `它后面的 ${left} 个也没有上传`,
      largeText,
    ]
      .filter((part) => part !== false)
      .map((part) => `${part}。`)
      .join(''),
  };
}

function subscribe(notify: () => void): () => void {
  listeners.add(notify);
  return () => listeners.delete(notify);
}

export function useUploads() {
  const qc = useQueryClient();
  const onAdded = () => void qc.invalidateQueries({ queryKey: [FILES_KEY] });
  return {
    ...useSyncExternalStore(subscribe, uploadsNow),
    add: (batch: Batch) => void addFiles(batch, onAdded),
    answer: (answer: NamesTakenAnswer) => void answerTaken(answer, onAdded),
  };
}
