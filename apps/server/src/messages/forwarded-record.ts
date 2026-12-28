/** A chat record a member forwarded as one message. */
export interface ForwardedRecord {
  /** Such as [合并转发消息]; null when the platform gave none. */
  title: string | null;
  /** In the order they were sent; those of a record inside the record follow the entry it is. */
  messages: ForwardedMessage[];
}

export interface ForwardedMessage {
  /** In how many records inside the record it stands. */
  depth: number;
  sender: string;
  /** May hold mention tokens, like a message's normalized content. */
  text: string;
  files: ForwardedFile[];
  /** What it quotes, in brackets; empty when it quotes nothing. */
  quote: string;
}

export interface ForwardedFile {
  /** How the chat history names it, such as 图片. */
  label: string;
  /** The file name the platform gives it; empty when it gives none. */
  name: string;
  /** null for a file that cannot be opened. */
  openAs: 'image' | 'video' | null;
  downloadUrl: string | null;
  /** The content id the platform's file name gives away. */
  contentId: string | null;
}

/** One that can be opened: a picture or a video with an address. */
export type OpenableForwardedFile = ForwardedFile & {
  openAs: 'image' | 'video';
  downloadUrl: string;
};

export function isOpenableFile(file: ForwardedFile): file is OpenableForwardedFile {
  return file.openAs !== null && file.downloadUrl !== null;
}

/** `sender：text` with its files in place, further lines and records inside it indented. */
export function forwardedMessageLines(message: ForwardedMessage, files: string): string[] {
  const { sender, text, quote } = message;
  const indent = '  '.repeat(message.depth);
  const [first = '', ...rest] = `${text}${files}${quote}`.split('\n');
  return [
    `${indent}${sender === '' ? first : `${sender}：${first}`}`,
    ...rest.map((line) => `${indent}  ${line.trim()}`),
  ];
}
