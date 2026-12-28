export interface SubtitleTrack {
  language: string;
  source: 'uploader' | 'ai';
  srt: string;
}

/** Subtitle entries as yt-dlp reports them; danmaku and other non-SRT entries carry no data. */
export type SubtitleMap = Readonly<Record<string, ReadonlyArray<{ ext: string; data?: string }>>>;

const PREFERRED_ZH: readonly string[] = ['zh-CN', 'zh-Hans', 'zh'];

function isZh(language: string): boolean {
  return language === 'zh' || language.startsWith('zh-');
}

function srtOf(subtitles: SubtitleMap, language: string): string | null {
  const entry = subtitles[language]?.find((e) => e.ext === 'srt' && typeof e.data === 'string');
  return entry?.data ?? null;
}

/**
 * The track to read: the uploader's Chinese (zh-CN, zh-Hans, zh, then other zh-*), then
 * Bilibili's AI Chinese (ai-zh), then the uploader's other languages, then other AI tracks.
 * Only SRT entries with inline data count; null when there is none.
 */
export function pickSubtitle(subtitles: SubtitleMap): SubtitleTrack | null {
  const languages = Object.keys(subtitles).filter((l) => srtOf(subtitles, l) !== null);
  const uploader = languages.filter((l) => !l.startsWith('ai-'));
  const ai = languages.filter((l) => l.startsWith('ai-'));
  const tracks = (list: readonly string[], source: SubtitleTrack['source']) =>
    list.map((language) => ({ language, source }));
  const order = [
    ...tracks(
      PREFERRED_ZH.filter((l) => uploader.includes(l)),
      'uploader',
    ),
    ...tracks(
      uploader.filter((l) => isZh(l) && !PREFERRED_ZH.includes(l)),
      'uploader',
    ),
    ...tracks(
      ai.filter((l) => l === 'ai-zh'),
      'ai',
    ),
    ...tracks(
      uploader.filter((l) => !isZh(l)),
      'uploader',
    ),
    ...tracks(
      ai.filter((l) => l !== 'ai-zh'),
      'ai',
    ),
  ];
  const first = order[0];
  if (!first) return null;
  const { language, source } = first;
  const srt = srtOf(subtitles, language);
  if (srt === null) throw new Error(`Subtitle ${language} lost its data`);
  return { language, source, srt };
}

const CUE_NUMBER = /^\d+$/;
const TIME_LINE = /-->/;

/**
 * The spoken text of an SRT file: cue numbers, time lines and blank lines dropped, one cue per
 * line (a cue's own lines joined with a space), and a cue identical to the one before it left
 * out, since AI subtitles repeat a line while it stays on screen.
 */
export function srtToText(srt: string): string {
  const cues: string[] = [];
  for (const block of srt.replace(/\r\n?/g, '\n').split(/\n[ \t]*\n/)) {
    const lines = block
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '');
    if (lines.length > 0 && CUE_NUMBER.test(lines[0] ?? '')) lines.shift();
    const text = lines
      .filter((l) => !TIME_LINE.test(l))
      .join(' ')
      .trim();
    if (text === '' || text === cues[cues.length - 1]) continue;
    cues.push(text);
  }
  return cues.join('\n');
}
