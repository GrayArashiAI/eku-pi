import { describe, expect, it } from 'vitest';
import { parsePostId } from './posts.js';

const ID = '2054190317';

describe('parsePostId', () => {
  it('accepts the www. and mobile. forms, the preview mirrors and any letter case', () => {
    for (const link of [
      `https://www.x.com/user/status/${ID}`,
      `https://mobile.x.com/user/status/${ID}`,
      `https://www.twitter.com/user/status/${ID}`,
      `https://vxtwitter.com/user/status/${ID}`,
      `https://fixupx.com/user/status/${ID}`,
      `https://fixvx.com/user/status/${ID}`,
      `HTTPS://X.com/User/status/${ID}#top`,
    ]) {
      expect(parsePostId(link), link).toBe(ID);
    }
  });

  it('ends the id at Chinese text or punctuation, not at another word character', () => {
    for (const tail of ['看这个', '。', '，快看', ' 看这个', ')', '?s=20', '/photo/1']) {
      expect(parsePostId(`https://x.com/user/status/${ID}${tail}`), tail).toBe(ID);
    }
    for (const tail of ['a', '_', 'abc看这个']) {
      expect(parsePostId(`https://x.com/user/status/${ID}${tail}`), tail).toBeNull();
    }
  });

  it('finds the link behind other text', () => {
    expect(parsePostId(`看这个 https://x.com/user/status/${ID}`)).toBe(ID);
    expect(parsePostId(`看这个https://x.com/user/status/${ID}`)).toBe(ID);
  });

  it('takes an id of at most 20 digits', () => {
    expect(parsePostId(`https://x.com/i/status/${'1'.repeat(20)}`)).toBe('1'.repeat(20));
    expect(parsePostId(`https://x.com/i/status/${'1'.repeat(21)}`)).toBeNull();
  });

  it('refuses look-alike hosts and links to X inside another address', () => {
    for (const link of [
      `https://notx.com/user/status/${ID}`,
      `https://x.com.example.org/user/status/${ID}`,
      `https://x.com@example.org/user/status/${ID}`,
      `https://x.com:8443/user/status/${ID}`,
      `https://api.x.com/user/status/${ID}`,
      `https://example.org/x.com/user/status/${ID}`,
      `https://example.org/https://x.com/user/status/${ID}`,
      `https://example.org/?u=https://x.com/user/status/${ID}`,
      `example.org/?u=https://x.com/user/status/${ID}`,
      `ftp://x.com/user/status/${ID}`,
    ]) {
      expect(parsePostId(link), link).toBeNull();
    }
  });

  it('refuses other paths on X', () => {
    for (const path of [
      `status/${ID}`,
      `user/likes/${ID}`,
      `a/b/status/${ID}`,
      `user/web/status/${ID}`,
      `i/web/${ID}`,
    ]) {
      expect(parsePostId(`https://x.com/${path}`), path).toBeNull();
    }
  });
});
