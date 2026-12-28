import { describe, expect, it } from 'vitest';
import {
  bvidOfYtDlpId,
  canonicalVideoUrl,
  isBilibiliHost,
  isShortLinkHost,
  parseVideoRef,
  shortRefVideo,
  videoRefFromUrl,
} from './ids.js';

describe('Bilibili hosts', () => {
  it('knows the Bilibili domains and their subdomains', () => {
    for (const host of [
      'bilibili.com',
      'www.bilibili.com',
      'm.bilibili.com',
      'space.bilibili.com',
      'b23.tv',
      'bili2233.cn',
      'i0.hdslb.com',
      'upos-sz-mirrorcos.bilivideo.com',
      'cn-gotcha.bilivideo.cn',
      'api.biliapi.net',
      'x.biliapi.com',
      'www.bilibili.com.',
      'bilibili.cn',
      'www.bilibili.tv',
      'article.biliimg.com',
      'upos-hz-mirrorks3.acgvideo.com',
      'wiki.biligame.com',
      'www.bilibilicomics.com',
    ]) {
      expect(isBilibiliHost(host), host).toBe(true);
    }
    for (const host of [
      'notbilibili.com',
      'bilibili.com.evil.example',
      'b23.tv.example',
      'xb23.tv',
      'bilibili.tv.example',
      'notbiliimg.com',
      'example.com',
    ]) {
      expect(isBilibiliHost(host), host).toBe(false);
    }
  });

  it('takes only b23.tv and bili2233.cn themselves as short link hosts', () => {
    expect(isShortLinkHost('b23.tv')).toBe(true);
    expect(isShortLinkHost('b23.tv.')).toBe(true);
    expect(isShortLinkHost('bili2233.cn')).toBe(true);
    expect(isShortLinkHost('www.b23.tv')).toBe(false);
    expect(isShortLinkHost('www.bilibili.com')).toBe(false);
    expect(isShortLinkHost('b23.tv.example')).toBe(false);
  });
});

describe('parseVideoRef', () => {
  const video = (
    bvid: string | null,
    aid: string | null,
    page: number | null,
    t: number | null,
  ) => ({
    kind: 'video',
    bvid,
    aid,
    page,
    t,
  });

  it('reads BV ids, av ids, video URLs and short links', () => {
    expect(parseVideoRef('BV1FakeVidA1')).toEqual(video('BV1FakeVidA1', null, null, null));
    expect(parseVideoRef('av170001')).toEqual(video(null, '170001', null, null));
    expect(parseVideoRef('https://www.bilibili.com/video/BV1FakeVidA1/')).toEqual(
      video('BV1FakeVidA1', null, null, null),
    );
    expect(parseVideoRef('http://m.bilibili.com/video/av170001?p=3')).toEqual(
      video(null, '170001', 3, null),
    );
    expect(
      parseVideoRef(
        'https://bilibili.com/video/BV1FakeVidA1?spm_id_from=333.1007&vd_source=0123abcd&p=2&t=95.9',
      ),
    ).toEqual(video('BV1FakeVidA1', null, 2, 95));
    expect(parseVideoRef('b23.tv/AbC123x')).toEqual({
      kind: 'short',
      host: 'b23.tv',
      code: 'AbC123x',
    });
    expect(parseVideoRef('https://bili2233.cn/Zz9/')).toEqual({
      kind: 'short',
      host: 'bili2233.cn',
      code: 'Zz9',
    });
  });

  it('refuses anything around the reference and malformed parts', () => {
    for (const input of [
      '',
      ' BV1FakeVidA1',
      'BV1FakeVidA1\n',
      'BV1FakeVidA1。',
      '看 BV1FakeVidA1',
      'BV0FakeVidA1',
      'BV1FakeVidA',
      'av0',
      'av012',
      'https://www.bilibili.com/video/BV1FakeVidA1?p=0',
      'https://www.bilibili.com/video/BV1FakeVidA1?p=1.5',
      'https://www.bilibili.com/video/BV1FakeVidA1?t=abc',
      'https://www.bilibili.com/video/BV1FakeVidA1?t=-1',
      'https://www.bilibili.com/video/BV1FakeVidA1?t=1&t=2',
      'https://www.bilibili.com/video/BV1FakeVidA1/extra',
      'https://space.bilibili.com/video/BV1FakeVidA1',
      'https://user:pw@www.bilibili.com/video/BV1FakeVidA1',
      'https://www.bilibili.com:8443/video/BV1FakeVidA1',
      'ftp://www.bilibili.com/video/BV1FakeVidA1',
      'www.bilibili.com/video/BV1FakeVidA1',
      'b23.tv/',
      'b23.tv/a/b',
      'https://www.b23.tv/AbC',
      'https://b23.tv./AbC',
      // A short link is its code alone: what follows would be lost, a part or time point too.
      'https://b23.tv/BV1FakeVidA1?p=2&t=30',
      'b23.tv/BV1FakeVidA1?t=30',
      'https://b23.tv/AbC123x?share_source=qq',
      'https://bili2233.cn/Zz9#t=30',
      'b23.tv/AbC123x?',
      'b23.tv/AbC123x#',
    ]) {
      expect(parseVideoRef(input), input).toBeNull();
    }
  });
});

describe('video references', () => {
  it('takes b23.tv/BV… as the video and leaves other codes to the redirect', () => {
    expect(shortRefVideo({ kind: 'short', host: 'b23.tv', code: 'BV1FakeVidA1' })).toEqual({
      kind: 'video',
      bvid: 'BV1FakeVidA1',
      aid: null,
      page: null,
      t: null,
    });
    expect(shortRefVideo({ kind: 'short', host: 'b23.tv', code: 'AbC123x' })).toBeNull();
    expect(shortRefVideo({ kind: 'short', host: 'bili2233.cn', code: 'BV1FakeVidA1' })).toBeNull();
  });

  it('writes the canonical page URL with the part and the time point', () => {
    const ref = { kind: 'video' as const, bvid: 'BV1FakeVidA1', aid: null, page: null, t: null };
    expect(canonicalVideoUrl(ref)).toBe('https://www.bilibili.com/video/BV1FakeVidA1');
    expect(canonicalVideoUrl({ ...ref, page: 2, t: 95 })).toBe(
      'https://www.bilibili.com/video/BV1FakeVidA1?p=2&t=95',
    );
    expect(canonicalVideoUrl({ ...ref, t: 5 })).toBe(
      'https://www.bilibili.com/video/BV1FakeVidA1?t=5',
    );
    expect(canonicalVideoUrl({ ...ref, bvid: null, aid: '170001', page: 3 })).toBe(
      'https://www.bilibili.com/video/av170001?p=3',
    );
  });

  it('reads the BV id of an id yt-dlp reported, with or without a part', () => {
    expect(bvidOfYtDlpId('BV1FakeVidA1_p12')).toBe('BV1FakeVidA1');
    expect(bvidOfYtDlpId('BV1FakeVidA1')).toBe('BV1FakeVidA1');
    for (const id of ['BV1FakeVidA1_p0', 'BV1FakeVidA1_p', 'av170001']) {
      expect(() => bvidOfYtDlpId(id), id).toThrow('Not a BV id');
    }
  });

  it('reads a redirect target by the same rules', () => {
    expect(
      videoRefFromUrl(new URL('https://www.bilibili.com/video/BV1FakeVidA1?share_source=copy&t=7')),
    ).toEqual({ kind: 'video', bvid: 'BV1FakeVidA1', aid: null, page: null, t: 7 });
    expect(videoRefFromUrl(new URL('https://www.bilibili.com/read/cv123'))).toBeNull();
  });
});
