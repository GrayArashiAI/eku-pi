import { describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { ToolDeadlineError } from '../util/tool-budget.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { DouyinPostReader, parseDouyinRef } from './posts.js';

const ID = '7000000000000000001';
const post = { kind: 'post', id: ID };

describe('parseDouyinRef', () => {
  it('reads the id of a link to a video or picture post', () => {
    for (const link of [
      `https://www.douyin.com/video/${ID}`,
      `https://www.douyin.com/note/${ID}?previous_page=app_code_link`,
      `https://www.douyin.com/user/MS4wLjAB?modal_id=${ID}`,
      `https://www.douyin.com/jingxuan?modal_id=${ID}&type=general`,
      `https://www.iesdouyin.com/share/video/${ID}/?region=CN`,
      `https://www.iesdouyin.com/share/note/${ID}/`,
      `https://www.iesdouyin.com/share/slides/${ID}/`,
      `https://m.douyin.com/share/video/${ID}`,
      `https://jingxuan.douyin.com/m/video/${ID}`,
      `http://douyin.com/video/${ID}`,
      `www.douyin.com/video/${ID}`,
    ]) {
      expect(parseDouyinRef(link), link).toEqual(post);
    }
  });

  it('finds the short link in what the share button copies', () => {
    const short = { kind: 'short', code: 'iAbC_-12' };
    for (const text of [
      'https://v.douyin.com/iAbC_-12/',
      'v.douyin.com/iAbC_-12',
      '3.07 复制打开抖音，看看【甲的作品】猫 # 猫 https://v.douyin.com/iAbC_-12/ rRX:/ 12/25 s@E.uf ',
      '看这个https://v.douyin.com/iAbC_-12/看',
      '看这个https://v.douyin.com/iAbC_-12看',
      '先看 https://a.example/ 再看 https://v.douyin.com/iAbC_-12/',
    ]) {
      expect(parseDouyinRef(text), text).toEqual(short);
    }
  });

  it('ends the id at Chinese text or punctuation, not at another word character', () => {
    for (const tail of ['看这个', '。', ' 看这个', '/', '?a=1']) {
      expect(parseDouyinRef(`https://www.douyin.com/video/${ID}${tail}`), tail).toEqual(post);
    }
    expect(parseDouyinRef(`https://www.douyin.com/video/${ID}a`)).toBeNull();
  });

  it('refuses other pages, look-alike hosts and links inside another address', () => {
    for (const link of [
      'https://www.douyin.com/',
      'https://www.douyin.com/user/MS4wLjAB',
      'https://live.douyin.com/123456',
      'https://v.douyin.com/',
      `https://notdouyin.com/video/${ID}`,
      `https://www.douyin.com.example.org/video/${ID}`,
      `https://www.douyin.com:8443/video/${ID}`,
      `https://example.org/?u=https://www.douyin.com/video/${ID}`,
      `ftp://www.douyin.com/video/${ID}`,
      '抖音',
      '',
    ]) {
      expect(parseDouyinRef(link), link).toBeNull();
    }
  });
});

describe('DouyinPostReader', () => {
  it('ends with the time of the turn, and with the turn itself', async () => {
    const handle = openDatabase(':memory:');
    const clock = new VirtualClock();
    let fetches = 0;
    const reader = new DouyinPostReader({
      fetcher: {
        fetch: async ({ signal }) => {
          fetches += 1;
          throw signal?.reason;
        },
      },
      settings: new AppSettingsService(handle, clock),
      clock,
    });
    const read = (signal: AbortSignal, leftMs: number) =>
      reader.read({ kind: 'post', id: ID }, { signal, deadline: clock.now() + leftMs });
    const timeout = { ok: false, reason: 'timeout' };
    expect(await read(new AbortController().signal, 0)).toEqual(timeout);
    expect(fetches).toBe(0);
    expect(await read(AbortSignal.abort(new ToolDeadlineError('late')), 1000)).toEqual(timeout);
    await expect(read(AbortSignal.abort(new Error('halted')), 1000)).rejects.toThrow('halted');
    handle.close();
  });
});
