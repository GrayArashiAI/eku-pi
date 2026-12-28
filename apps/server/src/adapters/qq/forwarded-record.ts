/**
 * QQ writes a forwarded chat record as a listing: numbered blocks of `[field] value` lines that
 * give every file its name, size and signed download URL. A quoted message with parts of its own
 * comes the same way. One record can run to tens of thousands of characters, nearly all of them
 * addresses, so the text keeps who said what and names the files by their kind.
 */
import {
  type ForwardedFile,
  type ForwardedMessage,
  type ForwardedRecord,
  forwardedMessageLines,
  isOpenableFile,
} from '../../messages/forwarded-record.js';
import { contentIdOf } from './picture-name.js';

const TITLE_RE = /^\[(.+的聊天记录)\]$/;
const FIRST_BLOCK_RE = /^=== 消息 1 ===$/;
const MESSAGE_RE = /^=== 消息 \d+ ===$/;
const RELATED_RE = /^--- 第\d+条 ---$/;
const FIELD_RE = /^\[(消息内容|发送者|消息类型|卡片消息|关联消息|附件\d+)\](?: (.*))?$/;
const ATTACHMENT_RE = /^类型:(\S+)(?: 文件名:(.*?))?(?: (?:尺寸|大小|URL):.*)?$/;
const URL_RE = / URL:(https:\/\/\S+)$/;
const ATTACHMENT_TAG_RE = /<attachmentType="[^"]*",attachmentIndex=\d+,description="[^"]*">/g;
const CARD_RE = /^\[卡片消息\] (.*)$/;
/** QQ's name for such a message; the card of one inside a listing bears it too. */
const RECORD_CARD = '合并转发消息';
/** The title of a record from a group, which says nothing more. */
const GROUP_TITLE = '群聊的聊天记录';
const INDENT = '    ';

const OPEN_AS: Record<string, ForwardedFile['openAs']> = {
  图片: 'image',
  动图: 'image',
  视频: 'video',
};

const OPENED_KINDS = [
  ['image', '图片'],
  ['video', '视频'],
] as const;

interface Entry {
  sender: string;
  text: string;
  /** The text is what the listing shows of a card. */
  isCard: boolean;
  files: ForwardedFile[];
  related: Entry[];
}

function splitBlocks(lines: readonly string[], separator: RegExp): string[][] {
  const blocks: string[][] = [];
  for (const line of lines) {
    if (separator.test(line)) blocks.push([]);
    else blocks.at(-1)?.push(line);
  }
  return blocks;
}

function parseFile(value: string): ForwardedFile {
  const [, kind = '附件', fileName = ''] = ATTACHMENT_RE.exec(value) ?? [];
  const openAs = OPEN_AS[kind] ?? null;
  return {
    label: kind === '文件' && fileName !== '' ? `文件：${fileName}` : kind,
    name: fileName,
    openAs,
    downloadUrl: URL_RE.exec(value)?.[1] ?? null,
    contentId: openAs === 'image' ? contentIdOf(fileName) : null,
  };
}

/** A card's text lists its fields one per line, each value often twice; null for other text. */
function cardText(text: string): string | null {
  const [first = '', ...rest] = text.split('\n');
  const form = CARD_RE.exec(first)?.[1];
  if (form === undefined) return null;
  if (form === RECORD_CARD) return `[${RECORD_CARD}，内容看不到]`;
  const values = rest.map((line) =>
    line
      .replace(/^(?:\w+|摘要): /, '')
      .replace(/\s+/g, ' ')
      .trim(),
  );
  return `[卡片：${[...new Set(values)].filter(Boolean).join('｜') || form}]`;
}

const withoutIndent = (line: string) =>
  line.startsWith(INDENT) ? line.slice(INDENT.length) : line;

function parseEntry(lines: readonly string[]): Entry {
  const fields = new Map<string, string[]>();
  const files: ForwardedFile[] = [];
  let current: string[] | null = null;
  let related: Entry[] = [];
  for (const [i, line] of lines.entries()) {
    const field = FIELD_RE.exec(line);
    if (field === null) {
      // A value goes on over the lines that open no field.
      current?.push(line);
      continue;
    }
    const [, name = '', value = ''] = field;
    current = null;
    if (name === '关联消息') {
      // Split before the indent goes: the separators of the level below stand one indent deeper.
      const blocks = splitBlocks(lines.slice(i + 1), RELATED_RE);
      related = parseEntries(blocks.map((block) => block.map(withoutIndent)));
      break;
    }
    if (name.startsWith('附件')) {
      files.push(parseFile(value));
    } else if (!fields.has(name)) {
      current = [value];
      fields.set(name, current);
    }
  }
  const read = (name: string) => (fields.get(name) ?? []).join('\n').trim();
  const text = read('消息内容').replace(ATTACHMENT_TAG_RE, '').trim();
  const card = cardText(text);
  return {
    sender: read('发送者'),
    text: card ?? text,
    isCard: card !== null,
    files,
    related,
  };
}

/** What an entry says, without the addresses, which QQ signs anew for each listing. */
function sameEntry(a: Entry, b: Entry | undefined): boolean {
  const key = (entry: Entry | undefined) =>
    JSON.stringify(entry, (name, value) => (name === 'downloadUrl' ? undefined : value));
  return key(a) === key(b);
}

/** QQ often lists a whole record twice in a row; the second listing is dropped. */
function withoutRepeat(entries: Entry[]): Entry[] {
  const half = entries.length / 2;
  const isTwice =
    entries.length > 0 &&
    entries.length % 2 === 0 &&
    entries.slice(0, half).every((entry, i) => sameEntry(entry, entries[half + i]));
  return isTwice ? entries.slice(0, half) : entries;
}

const isFilesOnly = (entry: Entry) => entry.text === '' && entry.related.length === 0;

/** Files one member sent in a row count as one entry. */
function joinFiles(entries: readonly Entry[]): Entry[] {
  const out: Entry[] = [];
  for (const entry of entries) {
    const last = out.at(-1);
    if (last?.sender === entry.sender && isFilesOnly(last) && isFilesOnly(entry)) {
      out[out.length - 1] = { ...last, files: [...last.files, ...entry.files] };
    } else {
      out.push(entry);
    }
  }
  return out;
}

function parseEntries(blocks: readonly string[][]): Entry[] {
  // QQ gives some entries no content at all, only a sender.
  return withoutRepeat(blocks.map(parseEntry)).filter(
    (entry) => !isFilesOnly(entry) || entry.files.length > 0,
  );
}

function fileLabels(files: readonly ForwardedFile[]): string {
  const counts = new Map<string, number>();
  for (const { label } of files) counts.set(label, (counts.get(label) ?? 0) + 1);
  return [...counts].map(([label, n]) => (n > 1 ? `[${label}×${n}]` : `[${label}]`)).join('');
}

/**
 * QQ titles a record like a history of the chat it stands in, so it gets the name of its kind.
 * `opens` are the kinds of files only opening it shows.
 */
function recordTitle(title: string, opens: readonly string[] = []): string {
  const [, chat = ''] = TITLE_RE.exec(title) ?? [];
  const name = chat === GROUP_TITLE ? RECORD_CARD : `${RECORD_CARD}：${chat}`;
  return `[${name}${opens.length > 0 ? `，打开才能看到${opens.join('和')}` : ''}]`;
}

function messagesOf(
  entries: readonly Entry[],
  arrange: (entries: readonly Entry[]) => readonly Entry[],
  depth = 0,
): ForwardedMessage[] {
  return arrange(entries).flatMap((entry) => {
    const { sender, text, files } = entry;
    const inner = messagesOf(entry.related, arrange, depth + 1);
    if (TITLE_RE.test(text)) {
      return [{ depth, sender, text: recordTitle(text), files, quote: '' }, ...inner];
    }
    const quoted = inner.flatMap((m) => forwardedMessageLines(m, fileLabels(m.files)));
    const quote =
      quoted.length > 0 ? `（回复「${quoted.map((line) => line.trim()).join(' ')}」）` : '';
    return [{ depth, sender, text, files, quote }];
  });
}

interface Listing {
  title: string | null;
  entries: Entry[];
}

function parseListing(text: string): Listing | null {
  const lines = text.replaceAll('\r\n', '\n').split('\n');
  const [first = ''] = lines;
  const title = TITLE_RE.test(first) ? first : null;
  if (!FIRST_BLOCK_RE.test(lines[title === null ? 0 : 1] ?? '')) return null;
  return { title, entries: parseEntries(splitBlocks(lines, MESSAGE_RE)) };
}

/** The listing as messages, each with its own files; null for any other text. */
export function parseRecord(text: string): ForwardedRecord | null {
  const listing = parseListing(text);
  if (listing === null) return null;
  return {
    title: listing.title === null ? null : recordTitle(listing.title),
    messages: messagesOf(listing.entries, (entries) => entries),
  };
}

/** What one message says: a record as lines, or its own words and the names of its files. */
export type ListedContent = { record: string } | { text: string; fileNames: string[] };

/** null for a card, which a listing words in its own way. */
function contentOf(entry: Entry): ListedContent | null {
  if (entry.isCard) return null;
  // A quoted record comes as the related messages of its title.
  return TITLE_RE.test(entry.text)
    ? { record: readable({ title: entry.text, entries: entry.related }) }
    : { text: entry.text, fileNames: entry.files.map((file) => file.name) };
}

export interface QuotedMessage {
  own: ListedContent;
  /** What that message quotes in turn, null where the listing does not tell; absent for no reply. */
  quotes?: ListedContent | null;
}

/** The message a quote gives; null where the text does not tell what it says. */
export function quotedMessage(text: string): QuotedMessage | null {
  const listing = parseListing(text);
  if (listing === null) return { own: { text, fileNames: [] } };
  if (listing.title !== null) return { own: { record: readable(listing) } };
  const [entry] = listing.entries;
  const own = entry ? contentOf(entry) : null;
  if (entry === undefined || own === null) return null;
  const [related] = 'record' in own ? [] : entry.related;
  return related ? { own, quotes: contentOf(related) } : { own };
}

/** The listing as lines of `sender：text`; null for any other text. */
export function readableRecord(text: string): string | null {
  const listing = parseListing(text);
  return listing && readable(listing);
}

function readable(listing: Listing): string {
  const messages = messagesOf(listing.entries, joinFiles);
  const files = messages.flatMap((m) => m.files.filter(isOpenableFile));
  const opens = OPENED_KINDS.filter(([openAs]) => files.some((f) => f.openAs === openAs));
  return [
    ...(listing.title === null
      ? []
      : [
          recordTitle(
            listing.title,
            opens.map(([, kind]) => kind),
          ),
        ]),
    ...messages.flatMap((m) => forwardedMessageLines(m, fileLabels(m.files))),
  ]
    .join('\n')
    .trim();
}
