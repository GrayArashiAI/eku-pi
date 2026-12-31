import { readError } from '../../api/client.js';

/** How much of a text is shown, and the largest one that can be edited. */
export const TEXT_MAX_BYTES = 1_000_000;

export interface TextContent {
  /** With `\n` at the end of every line, as a text field has it. */
  text: string;
  /** What the file has besides, for saving it the same way. */
  mark: boolean;
  crlf: boolean;
}

const BYTE_ORDER_MARK = '\uFEFF';

/** null for bytes that are no UTF-8 text. `cut`: the last character may be a part of one. */
export function decodeText(bytes: Uint8Array, cut: boolean): TextContent | null {
  let read: string;
  try {
    read = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes, {
      stream: cut,
    });
  } catch {
    return null;
  }
  if (read.includes('\0')) return null;
  const mark = read.startsWith(BYTE_ORDER_MARK);
  const text = mark ? read.slice(1) : read;
  // A file with both kinds of line ends gets the plain one everywhere.
  const crlf = text.includes('\r\n') && !/(^|[^\r])\n/.test(text);
  return { text: text.replaceAll('\r\n', '\n'), mark, crlf };
}

export function encodeText({ text, mark, crlf }: TextContent): string {
  return (mark ? BYTE_ORDER_MARK : '') + (crlf ? text.replaceAll('\n', '\r\n') : text);
}

export interface LoadedText {
  /** null when it is no text. */
  content: TextContent | null;
  /** The file goes on after it. */
  more: boolean;
}

/** The start of a file as text. */
export async function readText(url: string): Promise<LoadedText> {
  const res = await fetch(url, {
    credentials: 'include',
    headers: { range: `bytes=0-${TEXT_MAX_BYTES - 1}` },
  });
  // An empty file has no first byte to ask for.
  if (res.status === 416) return { content: decodeText(new Uint8Array(), false), more: false };
  if (!res.ok) throw readError(res.status, await res.text());
  const bytes = new Uint8Array(await res.arrayBuffer());
  const total = Number(res.headers.get('content-range')?.split('/')[1] ?? bytes.length);
  const more = total > TEXT_MAX_BYTES;
  return { content: decodeText(bytes.subarray(0, TEXT_MAX_BYTES), more), more };
}

const JSON_TOKEN = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\],:]|[^\s{}[\],:"]+/g;

/** The same JSON with a line for every value; null when it is none. */
export function indentedJson(text: string): string | null {
  try {
    JSON.parse(text);
  } catch {
    return null;
  }
  // Not JSON.stringify, which rounds long numbers such as ids.
  const tokens = text.match(JSON_TOKEN) ?? [];
  let out = '';
  let depth = 0;
  const nextLine = () => {
    out += `\n${'  '.repeat(depth)}`;
  };
  tokens.forEach((token, i) => {
    if (token === '{' || token === '[') {
      depth += 1;
      out += token;
      if (tokens[i + 1] !== '}' && tokens[i + 1] !== ']') nextLine();
    } else if (token === '}' || token === ']') {
      depth -= 1;
      if (tokens[i - 1] !== '{' && tokens[i - 1] !== '[') nextLine();
      out += token;
    } else if (token === ',') {
      out += token;
      nextLine();
    } else out += token === ':' ? ': ' : token;
  });
  return out;
}
