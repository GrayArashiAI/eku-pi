/** A text on one line. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** This much stands before the match, so that a narrow list still has the match in view. */
const LEAD_CHARS = 8;
const REST_CHARS = 120;

export interface Excerpt {
  before: string;
  /** What was searched for, as the text writes it; empty when the text does not have it. */
  match: string;
  after: string;
}

/** The part of a text around the first place that says `query`, on one line. */
export function excerptOf(text: string, query: string): Excerpt {
  const line = oneLine(text);
  const literal = query.replace(/\s+/g, ' ').replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
  const found = new RegExp(literal, 'iu').exec(line);
  const match = found?.[0] ?? '';
  const at = found?.index ?? 0;
  const before = [...line.slice(0, at)];
  const after = [...line.slice(at + match.length)];
  return {
    before: before.length > LEAD_CHARS ? `…${before.slice(-LEAD_CHARS).join('')}` : before.join(''),
    match,
    after: after.length > REST_CHARS ? `${after.slice(0, REST_CHARS).join('')}…` : after.join(''),
  };
}

/** A link card's text is its title, then `｜` and its address; the title may hold one as well. */
export function cardOf(text: string): { title: string; url: string | undefined } {
  const match = /^([\s\S]*)｜(https?:\/\/\S+)$/.exec(text);
  return { title: match?.[1] ?? text, url: match?.[2] };
}

export type TextPart = { type: 'text'; text: string } | { type: 'link'; url: string };

/** Splits a text at its web addresses. */
export function splitLinks(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let last = 0;
  // Chinese text runs on right behind an address, so the address ends at the first such character.
  for (const match of text.matchAll(/https?:\/\/[\w\-.~:/?#[\]@!$&'()*+,;=%]+/g)) {
    const url = match[0].replace(/[.,;:!?)\]]+$/, '');
    if (match.index > last) parts.push({ type: 'text', text: text.slice(last, match.index) });
    parts.push({ type: 'link', url });
    last = match.index + url.length;
  }
  if (last < text.length) parts.push({ type: 'text', text: text.slice(last) });
  return parts;
}
