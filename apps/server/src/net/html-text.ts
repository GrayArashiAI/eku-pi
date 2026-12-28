import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { oneLine } from '../util/text.js';
import { SafeFetchError, type SafeFetchResult } from './safe-fetch.js';

export interface PagePicture {
  /** As written, so it may be relative to the page. */
  url: string;
  alt: string | null;
}

export interface ExtractedPage {
  title: string | null;
  text: string;
  /** The pictures of an HTML page's article, or of the page those that say what they show. */
  pictures: PagePicture[];
}

/** What an HTML page's <meta> tags say for sharing it: Open Graph first, plainer tags after. */
export interface PageShareInfo {
  title: string | null;
  description: string | null;
  siteName: string | null;
  /** As written, so it may be relative to the page. */
  image: string | null;
}

/** What decides between Readability's article and the text of the whole page. */
export interface ReadabilityLimits {
  /** The article is taken only when it has at least this many characters. */
  readabilityMinChars: number;
  /**
   * Readability runs only on a document within both limits. On nested markup its time grows far
   * faster than the page; past the limits the whole page's text still comes in time.
   */
  readabilityMaxElements: number;
  readabilityMaxDepth: number;
}

/** The part of the linkedom node API used here; the server compiles without DOM typings. */
interface DomNode {
  readonly nodeType: number;
  readonly nodeName: string;
  readonly childNodes: ArrayLike<DomNode>;
  readonly textContent: string | null;
}

interface DomElement extends DomNode {
  remove(): void;
  getAttribute(name: string): string | null;
}

interface DomDocument extends DomNode {
  readonly documentElement: DomNode | null;
  querySelector(selector: string): DomNode | null;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
}

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

/** Never part of the readable text. */
const REMOVED = 'script, style, noscript, template, svg, iframe';

/** Elements whose content ends a line. */
const BLOCK = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'BR',
  'CAPTION',
  'DD',
  'DIV',
  'DL',
  'DT',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'SUMMARY',
  'TABLE',
  'TR',
  'UL',
]);

/** Table cells: a row's cells share its line, so their texts need a separator of their own. */
const CELL = new Set(['TD', 'TH']);

/** Elements whose content is not page text even when they sit outside <head>. */
const SKIPPED = new Set(['HEAD', 'TITLE']);

const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml']);

/** How far into an HTML page a <meta> charset declaration is looked for. */
const META_SNIFF_BYTES = 4096;

function bomCharset(body: Buffer): { charset: string; length: number } | null {
  if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf)
    return { charset: 'utf-8', length: 3 };
  if (body[0] === 0xff && body[1] === 0xfe) return { charset: 'utf-16le', length: 2 };
  if (body[0] === 0xfe && body[1] === 0xff) return { charset: 'utf-16be', length: 2 };
  return null;
}

/** One attribute of a start tag: name, then a double-quoted, single-quoted or bare value. */
const ATTRIBUTE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

/** The leading charset label of an attribute value, without a self-closing slash after it. */
const CHARSET_LABEL = /^\s*([^\s"'/>;]+)/;

/** The label after `charset=` inside a Content-Type value. */
const CONTENT_CHARSET = /charset\s*=\s*["']?\s*([^\s"'/>;]+)/i;

/** A <meta> tag's attributes by lower-case name; the first of a repeated name counts. */
function metaAttributes(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  for (const m of tag.slice('<meta'.length, -1).matchAll(ATTRIBUTE)) {
    const name = (m[1] as string).toLowerCase();
    if (!attrs.has(name)) attrs.set(name, m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

/**
 * `<meta charset>` or `<meta http-equiv="Content-Type" content="…charset=…">`. Any other meta
 * tag is skipped even when its content mentions a charset: a description can say anything.
 */
function metaCharset(body: Buffer): string | null {
  const head = body.subarray(0, META_SNIFF_BYTES).toString('latin1');
  for (const tag of head.match(/<meta\b[^>]*>/gi) ?? []) {
    const attrs = metaAttributes(tag);
    const charset = attrs.get('charset');
    if (charset !== undefined) {
      const label = CHARSET_LABEL.exec(charset)?.[1];
      if (label) return label;
    }
    if (attrs.get('http-equiv')?.trim().toLowerCase() !== 'content-type') continue;
    const label = CONTENT_CHARSET.exec(attrs.get('content') ?? '')?.[1];
    if (label) return label;
  }
  return null;
}

/**
 * Text of the body in the WHATWG order: a byte order mark, then the Content-Type charset, then
 * for HTML a <meta> declaration in the first 4096 bytes, then UTF-8. Throws
 * SafeFetchError('encoding') for a label TextDecoder does not know.
 */
export function decodeBody(
  body: Buffer,
  contentType: string,
  headerCharset: string | null,
): string {
  const bom = bomCharset(body);
  const label =
    bom?.charset ??
    headerCharset ??
    (HTML_TYPES.has(contentType) ? metaCharset(body) : null) ??
    'utf-8';
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(label);
  } catch {
    throw new SafeFetchError('encoding', `unknown charset ${label}`);
  }
  return decoder.decode(bom ? body.subarray(bom.length) : body);
}

/** Collapses spaces within lines, trims every line and keeps at most one blank line in a row. */
function normalizeLines(text: string): string {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[^\S\n]+/g, ' ').trim());
  const out: string[] = [];
  for (const line of lines) {
    if (line === '' && (out.length === 0 || out[out.length - 1] === '')) continue;
    out.push(line);
  }
  while (out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

/**
 * Rendered-like text: source whitespace collapses, and every block element starts and ends a
 * line. Blocks give line breaks, never blank lines, so a page costs no characters on spacing.
 * Table cells are set off by spaces, so the figures of neighbouring cells stay apart.
 */
function blockText(root: DomNode): string {
  const parts: string[] = [];
  // An explicit stack rather than recursion: a page can nest elements deeper than the call
  // stack goes. A string entry is the separator that closes an element once its children are
  // done.
  const stack: (DomNode | string)[] = Array.from(root.childNodes).reverse();
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    if (typeof item === 'string') {
      parts.push(item);
    } else if (item.nodeType === TEXT_NODE) {
      parts.push((item.textContent ?? '').replace(/\s+/g, ' '));
    } else if (item.nodeType === ELEMENT_NODE && !SKIPPED.has(item.nodeName)) {
      const edge = BLOCK.has(item.nodeName) ? '\n' : CELL.has(item.nodeName) ? ' ' : null;
      if (edge !== null) {
        parts.push(edge);
        stack.push(edge);
      }
      for (const child of Array.from(item.childNodes).reverse()) stack.push(child);
    }
  }
  return parts
    .join('')
    .split('\n')
    .map(oneLine)
    .filter((line) => line !== '')
    .join('\n');
}

function parseDocument(html: string): DomDocument {
  const doc = (parseHTML(html) as { document: DomDocument }).document;
  for (const el of Array.from(doc.querySelectorAll(REMOVED))) el.remove();
  return doc;
}

/**
 * Whether the document has at most maxElements elements and none deeper than maxDepth, the root
 * element being depth 1. The walk stops at the first limit it passes.
 */
function withinLimits(doc: DomNode, maxElements: number, maxDepth: number): boolean {
  let elements = 0;
  const stack: Array<[DomNode, number]> = Array.from(doc.childNodes, (node) => [node, 1]);
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const [node, depth] = entry;
    if (node.nodeType !== ELEMENT_NODE) continue;
    elements += 1;
    if (elements > maxElements || depth > maxDepth) return false;
    for (const child of Array.from(node.childNodes)) stack.push([child, depth + 1]);
  }
  return true;
}

/** Pictures listed of one page at most, before any setting narrows them. */
const MAX_PICTURES = 30;
/** A picture declared smaller than this on a side is an icon or a tracking pixel. */
const MIN_PICTURE_SIDE = 100;
/** Where lazy-loading pages keep the address while `src` holds a placeholder. */
const LAZY_SOURCES = ['data-src', 'data-original', 'data-lazy-src'];

function picturesOf(doc: DomDocument, altRequired: boolean): PagePicture[] {
  const out = new Map<string, PagePicture>();
  for (const img of Array.from(doc.querySelectorAll('img'))) {
    if (out.size >= MAX_PICTURES) break;
    const url = [...LAZY_SOURCES, 'src']
      .map((name) => img.getAttribute(name)?.trim())
      .find((src) => src && !/^(?:data|blob|javascript):/i.test(src));
    const alt = oneLine(img.getAttribute('alt') ?? '') || null;
    const tooSmall = ['width', 'height'].some((side) => {
      const px = Number.parseInt(img.getAttribute(side) ?? '', 10);
      return px < MIN_PICTURE_SIDE;
    });
    if (!url || out.has(url) || tooSmall || (altRequired && alt === null)) continue;
    out.set(url, { url, alt });
  }
  return [...out.values()];
}

/** Readability's article text, or null when it finds none. */
function readabilityText(doc: DomDocument): ExtractedPage | null {
  let article: ReturnType<Readability['parse']>;
  try {
    article = new Readability(doc as never).parse();
  } catch {
    // Readability is a heuristic over arbitrary markup; the whole-page text still stands.
    return null;
  }
  if (!article?.content) return null;
  const title = oneLine(article.title ?? '');
  const content = parseDocument(article.content);
  return {
    title: title === '' ? null : title,
    text: blockText(content),
    pictures: picturesOf(content, false),
  };
}

/**
 * The readable text of an HTML page: Readability's article when it has at least
 * readabilityMinChars characters, otherwise the text of the whole page. Readability reads only a
 * full page within the limits.
 */
export function extractReadableText(input: { html: string } & ReadabilityLimits): ExtractedPage {
  const doc = parseDocument(input.html);
  // linkedom gives a document without an <html> root no usable body, and Readability reads it.
  const readable =
    doc.documentElement?.nodeName === 'HTML' &&
    withinLimits(doc, input.readabilityMaxElements, input.readabilityMaxDepth);
  const article = readable ? readabilityText(doc) : null;
  if (article && article.text !== '' && article.text.length >= input.readabilityMinChars) {
    return article;
  }
  // Readability changes the document it reads, so after it the whole page is parsed again.
  const page = readable ? parseDocument(input.html) : doc;
  const pageTitle = oneLine(page.querySelector('title')?.textContent ?? '');
  return {
    title: article?.title ?? (pageTitle === '' ? null : pageTitle),
    text: blockText(page),
    pictures: picturesOf(page, true),
  };
}

/** Where an HTML page's <head> ends; what follows is not looked at for sharing. */
const HEAD_END = /<\/head\s*>|<body[\s>]/i;

/** The sharing tags of a fetched page body; null for anything but HTML. */
export function extractShareInfo(
  res: Extract<SafeFetchResult, { kind: 'body' }>,
): PageShareInfo | null {
  if (!HTML_TYPES.has(res.contentType)) return null;
  const html = decodeBody(res.body, res.contentType, res.charset);
  const end = html.search(HEAD_END);
  const { document } = parseHTML(end < 0 ? html : html.slice(0, end)) as { document: DomDocument };
  const tags = new Map<string, string>();
  for (const meta of Array.from(document.querySelectorAll('meta'))) {
    const name = ['property', 'name', 'itemprop'].map((a) => meta.getAttribute(a)).find(Boolean);
    const content = meta.getAttribute('content')?.trim();
    if (!name || !content) continue;
    const key = name.trim().toLowerCase();
    if (!tags.has(key)) tags.set(key, content);
  }
  const first = (...names: string[]) => {
    for (const name of names) {
      const value = tags.get(name);
      if (value !== undefined) return value;
    }
    return null;
  };
  return {
    title: first('og:title', 'twitter:title'),
    description: first('og:description', 'twitter:description', 'description'),
    siteName: first('og:site_name'),
    image: first('og:image', 'og:image:url', 'og:image:secure_url', 'twitter:image', 'image'),
  };
}

/** Title and text of a fetched page body; other text types come back as their decoded text. */
export function extractPage(
  res: Extract<SafeFetchResult, { kind: 'body' }>,
  limits: ReadabilityLimits,
): ExtractedPage {
  const text = decodeBody(res.body, res.contentType, res.charset);
  if (HTML_TYPES.has(res.contentType)) {
    return extractReadableText({
      html: text,
      readabilityMinChars: limits.readabilityMinChars,
      readabilityMaxElements: limits.readabilityMaxElements,
      readabilityMaxDepth: limits.readabilityMaxDepth,
    });
  }
  return { title: null, text: normalizeLines(text), pictures: [] };
}
