import path from 'node:path';

/** Where `--plugin-dirs` finds the plugin that adds the search prefix below. */
export const YTDLP_PLUGIN_DIR = path.resolve(import.meta.dirname, '../../yt-dlp-plugins');

/** The most videos one search lists: Bilibili's first page. */
export const SEARCH_MAX_RESULTS = 20;

/**
 * yt-dlp's arguments for a video search. It lists the results as the search gives them and opens
 * none of their pages, so asking for more costs no further request. No login is needed.
 */
export function searchArgs(query: string, count: number): string[] {
  return [
    '--plugin-dirs',
    YTDLP_PLUGIN_DIR,
    '-J',
    '--flat-playlist',
    `biliwbisearch${count}:${query}`,
  ];
}
