import { cutText, stripMentionDelimiters } from '@eku-pi/shared';
import type { OutboundCard } from '../adapters/platform.js';
import type { CardResolution } from '../bilibili/cards.js';
import { parseVideoRef } from '../bilibili/ids.js';
import type { BilibiliService } from '../bilibili/service.js';
import type { NewMessageMedia } from '../db/messages.js';
import type { PageReader } from '../net/page-reader.js';
import type { Clock } from '../util/clock.js';
import { formatCount } from '../util/text.js';
import {
  beginSpan,
  TOOL_BUDGET_TEXT,
  type ToolTime,
  type ToolTimeSlot,
} from '../util/tool-budget.js';
import { bilibiliFailureText } from './bilibili.js';
import { pageFailureText } from './fetch-url.js';

/** What a chat's cards can share; at least one of the two. */
export interface CardSources {
  videos: boolean;
  pages: boolean;
}

export interface PreparedCard {
  payload: OutboundCard;
  /** The sent message's attachment, by which the chat history shows what was shared. */
  row: NewMessageMedia;
}

/** `reason` tells the model why there is no card. */
export type CardResult = { ok: true; card: PreparedCard } | { ok: false; reason: string };

// QQ's limits, in the characters JavaScript counts: never more than QQ counts.
const TITLE_MAX_CHARS = 50;
const DESCRIPTION_MAX_CHARS = 200;
const URL_MAX_CHARS = 1024;

/** Bilibili's image hosts scale a picture by the suffix; the card shows a small square of it. */
const BILIBILI_IMAGE_HOST = '.hdslb.com';
const BILIBILI_COVER_SUFFIX = '@480w_270h_1c.jpg';

const WORD_CHARACTER = /[\p{L}\p{N}]/u;

function oneLine(text: string): string {
  return stripMentionDelimiters(text)
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim();
}

/** The first text that says something: uploaders often leave a description of "-" or a line of dots. */
function firstTelling(texts: readonly (string | null)[]): string | null {
  for (const text of texts) {
    if (text === null) continue;
    const line = oneLine(text);
    if (WORD_CHARACTER.test(line)) return line;
  }
  return null;
}

/** The https form of a cover's URL, or null when QQ could not take it. */
function coverUrl(raw: string | null, base?: string): string | null {
  if (raw === null || !URL.canParse(raw, base)) return null;
  const url = new URL(raw, base);
  // Pages often still write http for pictures their host serves over https.
  if (url.protocol === 'http:') url.protocol = 'https:';
  if (url.protocol !== 'https:') return null;
  const scaled = url.hostname.endsWith(BILIBILI_IMAGE_HOST) && !url.pathname.includes('@');
  const href = scaled ? `${url.origin}${url.pathname}${BILIBILI_COVER_SUFFIX}` : url.href;
  return href.length <= URL_MAX_CHARS ? href : null;
}

function refuse(reason: string): CardResult {
  return { ok: false, reason };
}

/**
 * Makes the card of a shared link: a Bilibili video's from its info, any other page's from what
 * its markup says for sharing. The lookups count against the turn's external-tool budget.
 */
export class LinkCards {
  constructor(
    private readonly opts: {
      bilibili: Pick<BilibiliService, 'videoInfo'>;
      pages: Pick<PageReader, 'preview'>;
      time: ToolTime;
      clock: Clock;
    },
  ) {}

  async prepare(
    link: string,
    sources: CardSources,
    signal: AbortSignal | undefined,
  ): Promise<CardResult> {
    const target = link.trim();
    const isVideo = parseVideoRef(target) !== null;
    if (isVideo && !sources.videos) return refuse('这里不能分享 B 站视频的卡片。');
    if (!isVideo && !sources.pages) return refuse('只有 B 站视频能做成卡片。');
    const span = beginSpan(this.opts.time, signal);
    if (!span) return refuse(TOOL_BUDGET_TEXT);
    try {
      return isVideo ? await this.videoCard(target, span) : await this.pageCard(target, span);
    } finally {
      span.end();
    }
  }

  private async videoCard(target: string, time: ToolTimeSlot): Promise<CardResult> {
    const res = await this.opts.bilibili.videoInfo(target, time);
    if (!res.ok) return refuse(bilibiliFailureText(res, this.opts.clock.now()));
    const info = res.value;
    const title = oneLine(info.title) || info.id;
    const cover = coverUrl(info.cover);
    if (cover === null) return refuse('没有取到这个视频的封面。');
    const facts = [
      ...(info.uploader !== null ? [`UP主 ${info.uploader}`] : []),
      ...(info.views !== null ? [`播放 ${formatCount(info.views)}`] : []),
    ].join(' · ');
    const resolution: CardResolution = {
      status: 'resolved',
      bvid: info.id,
      title,
      uploader: info.uploader,
      url: info.url,
      via: 'sent',
      distances: {},
    };
    return {
      ok: true,
      card: {
        payload: {
          title: cutText(title, TITLE_MAX_CHARS),
          description: cutText(
            firstTelling([info.description, facts]) ?? title,
            DESCRIPTION_MAX_CHARS,
          ),
          url: info.url,
          coverUrl: cover,
        },
        row: {
          ordinal: 0,
          kind: 'card',
          status: 'skipped',
          label: title,
          cardApp: 'bilibili',
          cardStatus: 'resolved',
          cardResultJson: JSON.stringify(resolution),
          updatedAt: this.opts.clock.now(),
        },
      },
    };
  }

  private async pageCard(target: string, time: ToolTimeSlot): Promise<CardResult> {
    const res = await this.opts.pages.preview(target, time);
    if (!res.ok) {
      return refuse(
        res.reason === 'bilibili_host'
          ? 'B 站的网页里只有视频能做成卡片。'
          : pageFailureText(res, false),
      );
    }
    const { finalUrl, title: pageTitle, description, siteName, image } = res.preview;
    const { protocol, hostname } = new URL(finalUrl);
    if (protocol !== 'https:') return refuse('只有 https 网址能做成卡片。');
    if (finalUrl.length > URL_MAX_CHARS) return refuse('网址太长，做不成卡片。');
    const title = oneLine(pageTitle ?? '');
    if (title === '') return refuse('这个网页没有标题。');
    const cover = coverUrl(image, finalUrl);
    if (cover === null) return refuse('这个网页没有封面图。');
    return {
      ok: true,
      card: {
        payload: {
          title: cutText(title, TITLE_MAX_CHARS),
          description: cutText(
            firstTelling([description, siteName]) ?? hostname,
            DESCRIPTION_MAX_CHARS,
          ),
          url: finalUrl,
          coverUrl: cover,
        },
        row: {
          ordinal: 0,
          kind: 'card',
          status: 'skipped',
          label: `${title}｜${finalUrl}`,
          updatedAt: this.opts.clock.now(),
        },
      },
    };
  }
}
