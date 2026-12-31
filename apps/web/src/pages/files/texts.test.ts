import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeText, encodeText, indentedJson, readText, TEXT_MAX_BYTES } from './texts.js';

const bytes = (text: string) => new TextEncoder().encode(text);

describe('decodeText', () => {
  it('gives plain line ends and writes the file back as it was', () => {
    for (const file of ['a\nb\n', 'a\r\nb\r\n', '\uFEFFa,b\r\n1,2', '\n', '']) {
      const content = decodeText(bytes(file), false);
      if (content === null) throw new Error('no text');
      expect(content.text).not.toMatch(/[\r\uFEFF]/);
      expect(encodeText(content)).toBe(file);
    }
  });

  it('does not add line ends to a file that has both kinds', () => {
    expect(decodeText(bytes('a\r\nb\nc'), false)).toEqual({
      text: 'a\nb\nc',
      mark: false,
      crlf: false,
    });
  });

  it('refuses what is no text', () => {
    // 「中文」 in GBK.
    expect(decodeText(new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]), false)).toBeNull();
    expect(decodeText(bytes('PK\0\0'), false)).toBeNull();
  });

  it('leaves out a character that was cut in two', () => {
    const cut = bytes('好的').subarray(0, 4);
    expect(decodeText(cut, true)?.text).toBe('好');
    expect(decodeText(cut, false)).toBeNull();
  });
});

describe('readText', () => {
  afterEach(() => vi.unstubAllGlobals());

  const answer = (body: string, init: ResponseInit) => {
    const fetched = vi.fn(async () => new Response(body, init));
    vi.stubGlobal('fetch', fetched);
    return fetched;
  };

  it('asks for the start and says that the file goes on', async () => {
    const fetched = answer('start', {
      status: 206,
      headers: { 'content-range': `bytes 0-${TEXT_MAX_BYTES - 1}/2500000` },
    });
    expect(await readText('/file')).toEqual({
      content: { text: 'start', mark: false, crlf: false },
      more: true,
    });
    expect(fetched).toHaveBeenCalledWith(
      '/file',
      expect.objectContaining({ headers: { range: 'bytes=0-999999' } }),
    );
  });

  it('takes the whole file, and an empty one', async () => {
    answer('all', { status: 206, headers: { 'content-range': 'bytes 0-2/3' } });
    expect((await readText('/file')).more).toBe(false);
    answer('', { status: 416, headers: { 'content-range': 'bytes */0' } });
    expect((await readText('/file')).content?.text).toBe('');
  });

  it('passes on what the server says', async () => {
    answer('{"error":"工作区里已经没有它了"}', { status: 404 });
    await expect(readText('/file')).rejects.toThrow('工作区里已经没有它了');
  });
});

describe('indentedJson', () => {
  it('gives every value a line', () => {
    const value = { a: [1, 'x, {y}: "z"'], b: {}, c: [], d: { e: null } };
    expect(indentedJson(JSON.stringify(value))).toBe(JSON.stringify(value, null, 2));
  });

  it('keeps the digits of a long number', () => {
    expect(indentedJson('{"id":12345678901234567890}')).toBe('{\n  "id": 12345678901234567890\n}');
  });

  it('gives nothing for a text that is no JSON', () => {
    expect(indentedJson('{"a":1,}')).toBeNull();
  });
});
