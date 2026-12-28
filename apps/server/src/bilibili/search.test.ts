import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SEARCH_MAX_RESULTS, searchArgs, YTDLP_PLUGIN_DIR } from './search.js';

describe('searchArgs', () => {
  it('uses the prefix and the page size the yt-dlp plugin declares', () => {
    const plugin = fs.readFileSync(
      path.join(YTDLP_PLUGIN_DIR, 'bilibili/yt_dlp_plugins/extractor/bili_wbi_search.py'),
      'utf8',
    );
    const prefix = /_SEARCH_KEY = '(\w+)'/.exec(plugin)?.[1];
    expect(plugin).toContain(`_MAX_RESULTS = ${SEARCH_MAX_RESULTS}\n`);
    expect(searchArgs('纸箱猫', 5)).toEqual([
      '--plugin-dirs',
      YTDLP_PLUGIN_DIR,
      '-J',
      '--flat-playlist',
      `${prefix}5:纸箱猫`,
    ]);
  });
});
