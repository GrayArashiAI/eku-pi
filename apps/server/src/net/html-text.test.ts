import { describe, expect, it } from 'vitest';
import {
  decodeBody,
  extractPage,
  extractReadableText,
  type ReadabilityLimits,
} from './html-text.js';
import { SafeFetchError, type SafeFetchResult } from './safe-fetch.js';

type BodyResult = Extract<SafeFetchResult, { kind: 'body' }>;

const LIMITS: ReadabilityLimits = {
  readabilityMinChars: 200,
  readabilityMaxElements: 20_000,
  readabilityMaxDepth: 40,
};

function result(body: Buffer, contentType: string, charset: string | null = null): BodyResult {
  return {
    kind: 'body',
    finalUrl: 'https://example.com/page',
    status: 200,
    contentType,
    charset,
    body,
    truncated: false,
  };
}

const PARAGRAPHS = [
  '今年冬天来得特别早，城市北边的湖面在十一月底就结了一层薄冰。附近的居民说，这是近二十年来第一次在这个时候看到冰面，许多人带着孩子来湖边散步拍照。',
  '气象部门解释说，今年的冷空气来自西伯利亚，强度比往年大，持续时间也更长。预计下周还会有一次降温过程，最低气温可能降到零下十度左右，提醒大家注意保暖。',
  '湖边的小店老板告诉记者，天冷以后来买热饮的人多了不少，店里新推出的姜汁奶茶每天都能卖出两百多杯。他说最近还准备在门口摆几张桌子，让散步的人可以坐下来歇一歇。',
  '不过管理部门也提醒，现在的冰面还很薄，不能在上面行走或者滑冰。湖边已经设置了警示牌和围栏，巡逻人员也会在周末增加巡查次数，确保大家的安全。',
];

const ARTICLE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>湖面提前结冰 - 本地新闻</title>
  <style>body { color: red; }</style>
  <script>var tracking = "不应出现";</script>
</head>
<body>
  <nav><a href="/">首页</a> <a href="/news">新闻</a> <a href="/about">关于我们</a></nav>
  <div class="sidebar"><h3>热门</h3><ul><li><a href="/1">别的新闻</a></li></ul></div>
  <article>
    <h1>湖面提前结冰</h1>
    ${PARAGRAPHS.map((p) => `<p>${p}</p>`).join('\n    ')}
  </article>
  <noscript>请开启脚本</noscript>
  <footer>版权所有 © 本地新闻网</footer>
</body>
</html>`;

/** Elements of ARTICLE_HTML once its script, style and noscript are gone. */
const ARTICLE_ELEMENTS = 21;

const SHORT_HTML = `<html><head><title>  短页
  标题 </title></head>
<body>
  <div>第一行<br>第二行</div>
  <p>只有    几句   话。</p>
  <template><p>模板内容</p></template>
  <svg><text>图形文字</text></svg>
  <iframe src="x">框架</iframe>
  <ul><li>甲</li><li>乙</li></ul>
</body></html>`;

/** 你好中文网页 in GBK. */
const GBK_TEXT = Buffer.from([
  0xc4, 0xe3, 0xba, 0xc3, 0xd6, 0xd0, 0xce, 0xc4, 0xcd, 0xf8, 0xd2, 0xb3,
]);

function gbkPage(meta: string): Buffer {
  return Buffer.concat([
    Buffer.from(`<html><head>${meta}<title>t</title></head><body><p>`),
    GBK_TEXT,
    Buffer.from('</p></body></html>'),
  ]);
}

describe('decodeBody', () => {
  it('takes a <meta charset> or http-equiv declaration of an HTML page without a header charset', () => {
    expect(decodeBody(gbkPage('<meta charset="gbk">'), 'text/html', null)).toContain(
      '你好中文网页',
    );
    expect(decodeBody(gbkPage("<meta charset='GB2312' />"), 'text/html', null)).toContain(
      '你好中文网页',
    );
    expect(
      decodeBody(
        gbkPage('<meta http-equiv="Content-Type" content="text/html; charset=gbk">'),
        'text/html',
        null,
      ),
    ).toContain('你好中文网页');
    // The header wins over the page's own declaration.
    expect(
      decodeBody(Buffer.from('<meta charset="gbk"><p>你好</p>'), 'text/html', 'utf-8'),
    ).toContain('你好');
    // A declaration past the first 4096 bytes is not seen.
    const late = Buffer.concat([Buffer.from(' '.repeat(4096)), gbkPage('<meta charset="gbk">')]);
    expect(decodeBody(late, 'text/html', null)).not.toContain('你好中文网页');
    // Only HTML is sniffed.
    expect(decodeBody(gbkPage('<meta charset="gbk">'), 'text/plain', null)).not.toContain(
      '你好中文网页',
    );
  });

  it('lets a byte order mark win over the header and drops it from the text', () => {
    const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('<p>你好</p>')]);
    expect(decodeBody(utf8Bom, 'text/html', 'gbk')).toBe('<p>你好</p>');
    const utf16le = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('<p>你好</p>', 'utf16le'),
    ]);
    expect(decodeBody(utf16le, 'text/html', 'utf-8')).toBe('<p>你好</p>');
    const be = Buffer.from('你好', 'utf16le');
    for (let i = 0; i < be.length; i += 2)
      [be[i], be[i + 1]] = [be[i + 1] as number, be[i] as number];
    expect(decodeBody(Buffer.concat([Buffer.from([0xfe, 0xff]), be]), 'text/plain', null)).toBe(
      '你好',
    );
  });

  it('reads only a charset attribute or the content of an http-equiv Content-Type', () => {
    const utf8Page = (meta: string) =>
      Buffer.from(`<html><head>${meta}<title>t</title></head><body><p>中文</p></body></html>`);
    // Other meta tags can mention a charset in their content without declaring one.
    expect(
      decodeBody(
        utf8Page(
          '<meta name="description" content="set charset=gbk in the header"><meta charset="utf-8">',
        ),
        'text/html',
        null,
      ),
    ).toContain('<p>中文</p>');
    expect(
      decodeBody(utf8Page('<meta property="og:title" content="charset=gbk">'), 'text/html', null),
    ).toContain('<p>中文</p>');
    expect(
      decodeBody(
        utf8Page('<meta http-equiv="refresh" content="5; charset=gbk">'),
        'text/html',
        null,
      ),
    ).toContain('<p>中文</p>');
    // Attribute order, case and an unquoted value followed by a self-closing slash.
    expect(
      decodeBody(
        gbkPage('<meta content="text/html; charset=gbk" HTTP-EQUIV="content-type">'),
        'text/html',
        null,
      ),
    ).toContain('你好中文网页');
    expect(decodeBody(gbkPage('<meta CHARSET=gbk/>'), 'text/html', null)).toContain('你好中文网页');
  });

  it('falls back to UTF-8 and fails an unknown label', () => {
    expect(decodeBody(Buffer.from('你好'), 'text/plain', null)).toBe('你好');
    for (const [header, meta] of [
      ['x-nonsense', ''],
      [null, '<meta charset="x-nonsense">'],
    ] as const) {
      const body = Buffer.from(`<html><head>${meta}</head><body>x</body></html>`);
      expect(() => decodeBody(body, 'text/html', header)).toThrow(SafeFetchError);
      try {
        decodeBody(body, 'text/html', header);
      } catch (err) {
        expect((err as SafeFetchError).reason).toBe('encoding');
      }
    }
  });
});

describe('extractPage', () => {
  it('reads an article through Readability', () => {
    const page = extractPage(result(Buffer.from(ARTICLE_HTML), 'text/html', 'utf-8'), LIMITS);
    expect(page.title).toBe('湖面提前结冰 - 本地新闻');
    for (const p of PARAGRAPHS) expect(page.text).toContain(p);
    for (const noise of [
      '关于我们',
      '别的新闻',
      '版权所有',
      'tracking',
      'color: red',
      '请开启脚本',
    ]) {
      expect(page.text, noise).not.toContain(noise);
    }
    expect(page.pictures).toEqual([]);
    // One paragraph per line, separated by at most one blank line.
    expect(page.text).not.toMatch(/\n\n\n/);
    expect(page.text.split('\n').filter((line) => line !== '')).toEqual(
      expect.arrayContaining(PARAGRAPHS),
    );
  });

  it('lists the pictures of the article, whether or not they say what they show', () => {
    const html = ARTICLE_HTML.replace(
      PARAGRAPHS[1] ?? '',
      (p) => `${p}</p><p><img src="/lake.jpg"><img src="/ice.jpg" alt="冰面">`,
    );
    const page = extractPage(result(Buffer.from(html), 'text/html', 'utf-8'), LIMITS);
    expect(page.pictures).toEqual([
      { url: '/lake.jpg', alt: null },
      { url: '/ice.jpg', alt: '冰面' },
    ]);
  });

  it('reads a GBK page declared in a <meta> tag', () => {
    const page = extractPage(result(gbkPage('<meta charset="gbk">'), 'text/html'), LIMITS);
    expect(page).toEqual({ title: 't', text: '你好中文网页', pictures: [] });
  });

  it('falls back to the whole page when the article is shorter than the setting', () => {
    const page = extractPage(result(Buffer.from(SHORT_HTML), 'text/html'), LIMITS);
    expect(page).toEqual({
      title: '短页 标题',
      text: '第一行\n第二行\n只有 几句 话。\n甲\n乙',
      pictures: [],
    });
    // The article path cuts the boilerplate the whole-page path keeps.
    const fallback = extractReadableText({
      html: ARTICLE_HTML,
      ...LIMITS,
      readabilityMinChars: 100_000,
    });
    expect(fallback.title).toBe('湖面提前结冰 - 本地新闻');
    expect(fallback.text).toContain('关于我们');
    expect(fallback.text).toContain('版权所有 © 本地新闻网');
    expect(fallback.text).toContain(PARAGRAPHS[0]);
    expect(fallback.text).not.toContain('tracking');
  });

  it('takes Readability’s text of any length when the setting is 0', () => {
    const html = `<html><head><title>短页</title></head><body><header>站点名</header>
      <div id="content"><p>正文只有这一句，说的是今天的天气。</p></div>
      <footer class="footer">页脚</footer></body></html>`;
    // Readability drops the footer; the whole page keeps it.
    expect(extractReadableText({ html, ...LIMITS, readabilityMinChars: 0 })).toEqual({
      title: '短页',
      text: '站点名\n正文只有这一句，说的是今天的天气。',
      pictures: [],
    });
    expect(extractReadableText({ html, ...LIMITS })).toEqual({
      title: '短页',
      text: '站点名\n正文只有这一句，说的是今天的天气。\n页脚',
      pictures: [],
    });
  });

  it('returns plain text, JSON and markup without a root element as text', () => {
    const plain = extractPage(
      result(Buffer.from('  第一行   有空格  \r\n\r\n\r\n\r\n第二行\t结束  \n\n'), 'text/plain'),
      LIMITS,
    );
    expect(plain).toEqual({ title: null, text: '第一行 有空格\n\n第二行 结束', pictures: [] });
    const json = extractPage(
      result(Buffer.from('{\n  "name": "艾可",\n  "tags": ["a", "b"]\n}'), 'application/json'),
      LIMITS,
    );
    expect(json).toEqual({
      title: null,
      text: '{\n"name": "艾可",\n"tags": ["a", "b"]\n}',
      pictures: [],
    });
    const fragment = extractPage(result(Buffer.from('<p>只有片段</p><p>第二段</p>'), 'text/html'), {
      ...LIMITS,
      readabilityMinChars: 0,
    });
    expect(fragment).toEqual({ title: null, text: '只有片段\n第二段', pictures: [] });
    const bare = extractPage(result(Buffer.from('没有标签的文字'), 'text/html'), {
      ...LIMITS,
      readabilityMinChars: 0,
    });
    expect(bare).toEqual({ title: null, text: '没有标签的文字', pictures: [] });
  });

  it('separates the cells of a table row', () => {
    const table =
      '<table><tr><th>年份</th><th>价格</th></tr><tr><td>2024</td><td>12.5</td></tr></table>';
    const page = `<html><head><title>t</title></head><body>${table}</body></html>`;
    const text = '年份 价格\n2024 12.5';
    // Readability's article, the whole page and a fragment without a root element.
    expect(extractReadableText({ html: page, ...LIMITS, readabilityMinChars: 0 })).toEqual({
      title: 't',
      text,
      pictures: [],
    });
    expect(extractReadableText({ html: page, ...LIMITS })).toEqual({
      title: 't',
      text,
      pictures: [],
    });
    expect(extractReadableText({ html: table, ...LIMITS, readabilityMinChars: 0 })).toEqual({
      title: null,
      text,
      pictures: [],
    });
  });

  it('runs Readability only on a page within the element and depth limits', () => {
    // The deepest element is html > body > div > ul > li > a.
    const deepest = 6;
    const elements = ARTICLE_ELEMENTS;
    const read = (limits: Partial<ReadabilityLimits>) =>
      extractReadableText({ html: ARTICLE_HTML, ...LIMITS, ...limits }).text;
    for (const limits of [{ readabilityMaxDepth: deepest }, { readabilityMaxElements: elements }]) {
      expect(read(limits)).not.toContain('关于我们');
    }
    // One past either limit gives the whole page, menus and footer included.
    for (const limits of [
      { readabilityMaxDepth: deepest - 1 },
      { readabilityMaxElements: elements - 1 },
    ]) {
      const text = read(limits);
      expect(text).toContain('关于我们');
      expect(text).toContain('版权所有 © 本地新闻网');
      expect(text).toContain(PARAGRAPHS[3]);
    }
  });

  it('reads a page of deeply nested blocks without running Readability on it', () => {
    // Readability takes about a second on each block of this page.
    const block = `${'<div>'.repeat(700)}深处${'</div>'.repeat(700)}`;
    const html = `<html><head><title>t</title></head><body>${block.repeat(4)}</body></html>`;
    const started = performance.now();
    expect(extractReadableText({ html, ...LIMITS })).toEqual({
      title: 't',
      text: '深处\n深处\n深处\n深处',
      pictures: [],
    });
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('reads markup nested deeper than the call stack', () => {
    const depth = 20_000;
    const nested = (tag: string) =>
      `${`<${tag}>`.repeat(depth)}深处的文字${`</${tag}>`.repeat(depth)}`;
    // With the limits out of the way Readability overflows on this page, so the whole-page text
    // is the answer.
    const page = `<html><head><title>t</title></head><body>${nested('span')}</body></html>`;
    expect(
      extractPage(result(Buffer.from(page), 'text/html'), {
        ...LIMITS,
        readabilityMaxElements: 1_000_000,
        readabilityMaxDepth: 1_000_000,
      }),
    ).toEqual({ title: 't', text: '深处的文字', pictures: [] });
    // Without a root element the text goes straight to the whole-page path, blocks included.
    const fragment = `<p>前</p>${nested('div')}<p>后</p>`;
    expect(
      extractPage(result(Buffer.from(fragment), 'text/html'), {
        ...LIMITS,
        readabilityMinChars: 0,
      }),
    ).toEqual({ title: null, text: '前\n深处的文字\n后', pictures: [] });
    // The parser's time grows with the square of the depth: seconds here, far more on a slow CPU.
  }, 60_000);

  it('fails an unknown charset with encoding', () => {
    expect(() =>
      extractPage(result(Buffer.from('<p>x</p>'), 'text/html', 'x-unknown-charset'), {
        ...LIMITS,
        readabilityMinChars: 0,
      }),
    ).toThrow(expect.objectContaining({ reason: 'encoding' }));
  });
});
