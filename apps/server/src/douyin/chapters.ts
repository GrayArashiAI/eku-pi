import { SANDBOX_MIN_TIMEOUT_MS } from '@eku-pi/shared';
import type { Logger } from 'pino';
import { z } from 'zod';
import { BrowserError, type SandboxBrowser } from '../net/browser.js';
import type { Clock } from '../util/clock.js';
import { errorText } from '../util/error-text.js';
import { oneLine } from '../util/text.js';
import { abortedByDeadline, stageTimeoutMs, type ToolTimeSlot } from '../util/tool-budget.js';

const VIDEO_PAGE_URL = 'https://www.douyin.com/video/';
/** What the video page loads its video from. Only the page itself can make this request. */
const DETAIL_PATH = '/aweme/v1/web/aweme/detail/';
/** The page takes about ten seconds, and over twenty now and then. */
const PAGE_MS = 45_000;

export interface VideoChapter {
  atSec: number | null;
  title: string;
  detail: string;
  points: readonly string[];
}

/** What Douyin shows as 章节要点 under a video. */
export interface VideoChapters {
  abstract: string;
  chapters: readonly VideoChapter[];
}

export type ChaptersResult =
  /** Null when Douyin shows none, as with many short videos, or when there is no browser. */
  { ok: true; chapters: VideoChapters | null } | { ok: false };

const text = z.string().nullish();
const chapterFields = { desc: text, detail: text, timestamp: z.number().nullish() };
const chapterSchema = z.looseObject({
  ...chapterFields,
  points: z.array(z.looseObject({ desc: text, detail: text })).nullish(),
});
const replySchema = z.looseObject({
  aweme_detail: z.looseObject({
    aweme_id: z.string(),
    chapter_abstract: text,
    chapter_list: z.array(chapterSchema).nullish(),
    recommend_chapter_info: z
      .looseObject({
        chapter_abstract: text,
        recommend_chapter_list: z.array(chapterSchema).nullish(),
      })
      .nullish(),
  }),
});

function toChapter(raw: z.infer<typeof chapterSchema>): VideoChapter {
  const line = (value: string | null | undefined) => oneLine(value ?? '');
  return {
    atSec: typeof raw.timestamp === 'number' ? Math.floor(raw.timestamp / 1000) : null,
    title: line(raw.desc),
    detail: line(raw.detail),
    points: (raw.points ?? [])
      .map((p) => [line(p.desc).replace(/^・/, ''), line(p.detail)].filter(Boolean).join('：'))
      .filter(Boolean),
  };
}

/** The chapters in a reply; null when it is about another video or about none. */
function readDetail(id: string, body: string): { chapters: VideoChapters | null } | null {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return null;
  }
  const reply = replySchema.safeParse(json);
  if (!reply.success || reply.data.aweme_detail.aweme_id !== id) return null;
  const { chapter_abstract, chapter_list, recommend_chapter_info: more } = reply.data.aweme_detail;
  const abstract = oneLine(chapter_abstract || more?.chapter_abstract || '');
  // Which of the two a video has differs from video to video.
  const list = chapter_list?.length ? chapter_list : more?.recommend_chapter_list;
  const chapters = (list ?? []).map(toChapter);
  return { chapters: abstract === '' && chapters.length === 0 ? null : { abstract, chapters } };
}

/** Reads what Douyin itself says a video is about, which only its desktop page has. */
export class DouyinChapterReader {
  constructor(
    private readonly opts: {
      browser: Pick<SandboxBrowser, 'available' | 'reply'>;
      clock: Clock;
      logger: Logger;
    },
  ) {}

  /** A halted turn rejects with the signal's reason. */
  async read(id: string, time: ToolTimeSlot): Promise<ChaptersResult> {
    const { browser, clock, logger } = this.opts;
    if (!(await browser.available())) return { ok: true, chapters: null };
    const timeoutMs = stageTimeoutMs(PAGE_MS, time.deadline, clock.now());
    if (timeoutMs < SANDBOX_MIN_TIMEOUT_MS) return { ok: false };
    try {
      const { body } = await browser.reply(
        {
          url: `${VIDEO_PAGE_URL}${id}`,
          path: DETAIL_PATH,
          query: { aweme_id: id },
          timeoutMs,
        },
        time.signal,
      );
      const detail = readDetail(id, body);
      if (!detail) throw new BrowserError('the reply is not about this video');
      return { ok: true, chapters: detail.chapters };
    } catch (err) {
      if (err instanceof BrowserError) {
        logger.warn({ id, error: errorText(err) }, 'Could not read the chapters of a Douyin video');
        return { ok: false };
      }
      if (abortedByDeadline(time.signal)) return { ok: false };
      throw err;
    }
  }
}
