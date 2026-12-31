import path from 'node:path';
import { headOf, SHARED_ROOT, stripMentionDelimiters } from '@eku-pi/shared';
import type { MediaDescriptionService } from '../media/describe/service.js';
import type { OpenedMedia } from '../media/opened-media.js';
import type { PendingMediaRef } from '../media/turn-media.js';
import type { SandboxClient } from '../pi/sandbox-types.js';
import { errorText } from '../util/error-text.js';

/** How much of a text file the check before a send reads. */
const CHECKED_CHARS = 2000;

export interface WorkspaceFile {
  /** Its bytes in the library, which the send uploads. */
  contentId: string;
  /** The file's own name. */
  name: string;
  /** How a text file starts; null for any other file. */
  excerpt: string | null;
}

export type WorkspaceFileResult = { ok: true; file: WorkspaceFile } | { ok: false; reason: string };

function excerptOf(bytes: Buffer): string | null {
  // Cut on bytes first: only the start is shown, and four bytes hold any character.
  const head = bytes.subarray(0, CHECKED_CHARS * 4);
  if (head.includes(0)) return null;
  let text: string;
  try {
    // `stream` leaves out a character the cut split.
    text = new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true });
  } catch {
    return null;
  }
  return text.length > CHECKED_CHARS ? `${headOf(text, CHECKED_CHARS)}…` : text;
}

/** The files the character of an entity reads, for sending them to the chat. */
export class WorkspaceFiles {
  constructor(
    private readonly opts: {
      /** Refuses any path outside the entity's workspace and the shared files. */
      read: Pick<SandboxClient, 'readFile' | 'findShared'>;
      cwd: string;
      library: Pick<OpenedMedia, 'addFile' | 'lineOf'>;
      describer: Pick<MediaDescriptionService, 'noteStored'>;
      /** Has her told the description of an attachment once there is one. */
      awaitDescription: (ref: PendingMediaRef) => void;
    },
  ) {}

  async load(filePath: string): Promise<WorkspaceFileResult> {
    const target = path.posix.resolve(this.opts.cwd, filePath.trim());
    let bytes: Buffer;
    try {
      bytes = await this.opts.read.readFile(target);
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code !== 'ENOENT' && code !== 'EACCES') {
        return { ok: false, reason: `${filePath} 读不了：${errorText(err)}` };
      }
      const shared = await this.opts.read.findShared(target);
      const instead = shared === null ? '' : `，但是有 ${shared}`;
      const place = target.startsWith(`${SHARED_ROOT}/`) ? '共享区域' : '工作区';
      return {
        ok: false,
        reason:
          code === 'ENOENT'
            ? `${place}里没有 ${filePath}${instead}。`
            : `${filePath} 不在工作区和共享区域里${instead}。`,
      };
    }
    if (bytes.byteLength === 0) return { ok: false, reason: `${filePath} 是空文件，不能发。` };
    return {
      ok: true,
      file: {
        contentId: await this.opts.library.addFile(bytes),
        name: stripMentionDelimiters(path.posix.basename(target)),
        excerpt: excerptOf(bytes),
      },
    };
  }

  /** The file went out as an attachment of this message; a picture is described from now on. */
  noteSent(contentId: string, messageId: string): void {
    this.opts.describer.noteStored({ contentId, messageId, created: false });
  }

  /**
   * The picture or video of this message as the chat history shows it. She knows it by its file
   * name only, and what it shows is what the chat talks about next.
   */
  sentAs(contentId: string, messageId: string): string {
    const { line, pending } = this.opts.library.lineOf(contentId);
    if (pending) this.opts.awaitDescription({ messageId, contentId, demand: 'background' });
    return line;
  }
}
