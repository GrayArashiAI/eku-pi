import { type FileAdded, INLINE_UPLOAD_MAX_BYTES } from '@eku-pi/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { ApiError } from '../../api/client.js';
import { type Existing, listFolder, makeFolder, nameOf, toPlace } from '../../api/files.js';
import { uploadFile } from '../../api/upload.js';
import { isStillPicture } from '../../components/file-kinds.js';
import { FILES_KEY } from '../../components/files.js';
import type { UploadState } from '../../components/upload.js';
import { formatBytes } from '../format.js';
import { type Dropped, type Incoming, pathOf, storedName } from './incoming.js';
import type { Where } from './places.js';
import type { Notice } from './transfer.js';

/** Files on their way into one folder. */
export interface Batch extends Dropped {
  to: Where;
}

/** One that waits for an answer. */
export interface TakenBatch extends Batch {
  /** The paths of files that are there already. */
  taken: readonly string[];
  before: Outcome;
}

export type NamesTakenAnswer = Exclude<Existing, 'refuse'> | 'skip';

/** What came of a batch. */
export interface Outcome {
  /** How many files went up. */
  added: number;
  failed: ReadonlyArray<{ name: string; reason: string }>;
  /** How many were not tried after the last of these. */
  left: number;
  /** Still pictures that went up and are too large to be sent as one. */
  large: readonly string[];
}

export interface Uploads {
  running: {
    files: readonly Incoming[];
    /** Which of them is on its way, from 1. */
    at: number;
    /** How far it has come. */
    state: UploadState | null;
  } | null;
  /** What waits for an answer; another folder may be open by then. */
  asking: TakenBatch | null;
  outcome: (Outcome & { to: Where }) | null;
}

const NOTHING: Outcome = { added: 0, failed: [], left: 0, large: [] };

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

/** How often the lists look again while files arrive. */
const SHOWN_EVERY_MS = 1000;

function start(files: readonly Incoming[]): void {
  stopped = false;
  change({ running: { files, at: 1, state: null }, asking: null, outcome: null });
}

async function run(
  { files, folders, to, taken, before }: TakenBatch,
  answer: Existing,
  onAdded: () => void,
): Promise<void> {
  const failed = [...before.failed];
  const large = [...before.large];
  const refused: Incoming[] = [];
  const isTaken = new Set(taken);
  const pathIn = (way: readonly string[]) => [...to.way, ...way].join('/');
  let { added } = before;
  let made = 0;
  let left = 0;
  let shownAt = 0;
  for (const way of folders) {
    if (stopped) break;
    try {
      await makeFolder(to.place, pathIn(way));
      made += 1;
    } catch (err) {
      // One that is there is as good.
      if (err instanceof ApiError && err.status === 409) continue;
      failed.push({ name: way.join('/'), reason: (err as Error).message });
    }
  }
  for (const [i, incoming] of files.entries()) {
    if (stopped) break;
    const { file, way } = incoming;
    const path = pathOf(incoming);
    const existing = isTaken.has(path) ? answer : 'refuse';
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const show = (state: UploadState | null) => change({ running: { files, at: i + 1, state } });
    show(null);
    try {
      await uploadFile<FileAdded>({
        ...toPlace(to.place, file, { folder: pathIn(way), existing }),
        signal: controller.signal,
        onProgress: (progress) => show({ progress, cancel }),
      });
    } catch (err) {
      // Cancelled, which leaves the files after it.
      if (controller.signal.aborted) continue;
      // Taken by a file that the list leaves out, or by one that came since.
      if (existing === 'refuse' && err instanceof ApiError && err.status === 409) {
        refused.push(incoming);
        continue;
      }
      failed.push({ name: path, reason: (err as Error).message });
      if (isAboutFile(err)) continue;
      left = files.length - i - 1;
      break;
    }
    added += 1;
    if (isStillPicture(path) && file.size > INLINE_UPLOAD_MAX_BYTES) large.push(path);
    if (Date.now() - shownAt < SHOWN_EVERY_MS) continue;
    shownAt = Date.now();
    onAdded();
  }
  onAdded();
  const outcome = { added, failed, left, large };
  change({
    running: null,
    outcome: added + made + failed.length > 0 ? { ...outcome, to } : null,
    asking:
      refused.length > 0
        ? { files: refused, folders: [], to, taken: refused.map(pathOf), before: outcome }
        : null,
  });
}

/**
 * Looks at the folders the files go to, so that nothing goes up only to be refused: which files
 * are there already, and which folders cannot be because a file has their name.
 */
async function lookAt(
  to: Where,
  files: readonly Incoming[],
): Promise<{ taken: string[]; blocked: string[] }> {
  const taken: string[] = [];
  const blocked: string[] = [];
  const look = async (way: readonly string[], inside: readonly Incoming[]) => {
    const { entries } = await listFolder(to.place, [...to.way, ...way].join('/'));
    const there = new Map(entries.map((entry) => [entry.name, entry.isDirectory]));
    const below = new Map<string, Incoming[]>();
    for (const incoming of inside) {
      const next = incoming.way[way.length];
      if (next === undefined) {
        if (there.has(storedName(incoming.file.name))) taken.push(pathOf(incoming));
      } else if (there.has(next)) {
        const others = below.get(next);
        if (others) others.push(incoming);
        else below.set(next, [incoming]);
      }
    }
    for (const [name, some] of below) {
      if (there.get(name)) await look([...way, name], some);
      else blocked.push([...way, name].join('/'));
    }
  };
  try {
    await look([], files);
  } catch {
    // What is wrong is told by the upload itself.
  }
  return { taken, blocked };
}

/** Puts files into a folder one after another, and asks once about the names that are taken. */
export async function addFiles({ files, folders, to }: Batch, onAdded: () => void): Promise<void> {
  if (uploads.running !== null || files.length + folders.length === 0) return;
  start(files);
  const { taken, blocked } = await lookAt(to, files);
  const isBlocked = ({ way }: Incoming) =>
    way.length > 0 && blocked.some((path) => `${way.join('/')}/`.startsWith(`${path}/`));
  const batch: TakenBatch = {
    files: blocked.length > 0 ? files.filter((file) => !isBlocked(file)) : files,
    folders,
    to,
    taken,
    before: {
      ...NOTHING,
      failed: blocked.map((name) => ({ name, reason: `那里已经有叫「${nameOf(name)}」的文件` })),
    },
  };
  if (taken.length > 0 && !stopped) change({ running: null, asking: batch });
  else await run(batch, 'refuse', onAdded);
}

export async function answerTaken(answer: NamesTakenAnswer, onAdded: () => void): Promise<void> {
  const { asking } = uploads;
  if (asking === null) return;
  const isTaken = new Set(asking.taken);
  const files =
    answer === 'skip' ? asking.files.filter((file) => !isTaken.has(pathOf(file))) : asking.files;
  start(files);
  await run({ ...asking, files }, answer === 'skip' ? 'refuse' : answer, onAdded);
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

/** The banner names no more than these. */
const NAMED = 5;

const firstOf = (texts: readonly string[], between: string, unit: string) =>
  texts.slice(0, NAMED).join(between) +
  (texts.length > NAMED ? `${between}还有 ${texts.length - NAMED} ${unit}` : '');

/**
 * What the page says of it. `elsewhere` is the name of the folder when another one is open;
 * otherwise the files are in sight, and only what went wrong is worth a word.
 */
export function outcomeNotice(
  { added, failed, left, large, to }: NonNullable<Uploads['outcome']>,
  elsewhere: string | null,
): Notice | null {
  const largeText =
    large.length > 0 &&
    `${firstOf(large, '、', '个')} 超过 ${formatBytes(INLINE_UPLOAD_MAX_BYTES)}，只能当文件发，不能当图片发`;
  const [first, ...others] = failed;
  if (first === undefined) {
    if (largeText) return { tone: 'warning', title: largeText };
    const count = added > 0 ? ` ${added} 个文件` : '';
    return elsewhere === null
      ? null
      : { tone: 'success', title: `已上传${count}到「${elsewhere}」`, to };
  }
  // Many of the server's sentences begin with the name already.
  const reasons = failed.map(({ name, reason }) =>
    others.length === 0 || reason.startsWith(`「${name}」`) ? reason : `「${name}」：${reason}`,
  );
  return {
    tone: 'destructive',
    title:
      others.length === 0 ? `「${first.name}」没有传上去` : `有 ${failed.length} 个文件没有传上去`,
    detail: [
      firstOf(
        reasons.map((reason) => reason.replace(/。$/, '')),
        '；',
        '个',
      ),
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
