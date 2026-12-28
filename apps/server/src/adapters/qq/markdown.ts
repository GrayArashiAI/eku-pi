import { MENTION_TOKEN_RE, MENTION_TOKEN_START } from '@eku-pi/shared';
import type { OutboundMention } from '../platform.js';

// $…$ or $$…$$ around a LaTeX command, ^ or _. A price has none of them, and a shell variable goes
// on after its $.
const FORMULA =
  /\$\$(?=[^$]*(?:\\[a-zA-Z]|[\^_]))[^$]+\$\$|(?<![\w$\\])\$(?=[^$\n]*(?:\\[a-zA-Z]|[\^_]))(?![\s$])[^$\n]*(?<!\s)\$(?![\w$])/;

// A link is not listed: formatQqMarkdown escapes links, so a link alone gains nothing from
// Markdown mode and would only risk a markdown_forbidden rejection.
const MARKDOWN_PATTERNS = [
  /```[\s\S]*?```/,
  /^#{1,6}\s+/m,
  /^\s*\|.+\|\s*\n\s*\|[-:| ]+\|/m,
  /\*\*[^*\n]+\*\*/,
  FORMULA,
];

function hasMarkdownStructure(text: string): boolean {
  return MARKDOWN_PATTERNS.some((re) => re.test(text));
}

/**
 * Use native QQ Markdown ONLY when the message genuinely uses Markdown structure
 * (code blocks, tables, formulas, etc.) or mentions someone: in a group QQ makes a real @ only
 * of a Markdown tag. Normal conversational text stays pure text (msg_type: 0).
 */
export function needsQqMarkdown(text: string): boolean {
  return text.includes(MENTION_TOKEN_START) || hasMarkdownStructure(text);
}

/** Each mention token of `text` replaced; a token without its mention is a caller's bug. */
function replaceMentions(
  text: string,
  mentions: readonly OutboundMention[],
  render: (mention: OutboundMention) => string,
): string {
  const byKey = new Map(mentions.map((m) => [m.key, m]));
  return text.replace(MENTION_TOKEN_RE, (_token, key: string) => {
    const mention = byKey.get(key);
    if (!mention) throw new Error(`Mention token ${JSON.stringify(key)} has no matching mention`);
    return render(mention);
  });
}

/**
 * Text for QQ with its tags made harmless, so only `mentions` can @ anyone. QQ reads
 * `<qqbot-at-everyone />` and the older `<@id>` and `@everyone` in plain text too, and a bot that
 * is an admin would really call the whole group.
 */
export function disarmQqTags(text: string): string {
  return text.replace(/<(?=\/?qqbot-|@)/gi, '＜').replace(/@(?=everyone)/gi, '＠');
}

/** The text with every mention written as "@name", which notifies nobody. */
export function plainMentions(text: string, mentions: readonly OutboundMention[] = []): string {
  return replaceMentions(text, mentions, (m) => `@${m.displayName}`);
}

// Fenced code blocks and inline code spans: backslash escapes are literal inside them.
const CODE = /```[\s\S]*?```|`[^`\n]+`/;
export const CODE_SEGMENT_RE = new RegExp(`(${CODE.source})`);

const CODE_OR_FORMULA_RE = new RegExp(`(${CODE.source}|${FORMULA.source})`);

// Code spans and mention tokens, which escaping leaves as they are.
const VERBATIM_RE = /(`[^`\n]+`|\uE000[^\uE000\uE001]+\uE001)/;
const ALWAYS_ESCAPED = new Set('\\`*_~<>#|');

/**
 * Escapes text without Markdown structure so that QQ's renderer shows it as written. QQ shows the
 * backslash of `\[` literally, so brackets get none and the ( after a ] gets one instead; it also
 * drops a space right after an escaped character, so that space becomes U+00A0.
 */
function escapeQqMarkdown(text: string): string {
  let out = '';
  /** Only indentation so far on this line. */
  let lineStart = true;
  /** The line so far is a number, which a following . would turn into a list item. */
  let number = false;
  let prev = '';
  let escaped = false;
  for (const [i, part] of text.split(VERBATIM_RE).entries()) {
    if (i % 2 === 1) {
      out += part;
      lineStart = false;
      number = false;
      prev = '';
      escaped = false;
      continue;
    }
    for (const ch of part) {
      const needsEscape =
        ALWAYS_ESCAPED.has(ch) ||
        (lineStart && (ch === '-' || ch === '+')) ||
        (number && ch === '.') ||
        (ch === '(' && prev === ']');
      if (needsEscape) out += `\\${ch}`;
      else out += ch === ' ' && escaped ? '\u00A0' : ch;
      number = ch >= '0' && ch <= '9' && (lineStart || number);
      lineStart = ch === '\n' || (lineStart && (ch === ' ' || ch === '\t'));
      prev = ch;
      escaped = needsEscape;
    }
  }
  return out;
}

/**
 * Adapts text to QQ's Markdown renderer. Text with Markdown structure keeps it, and outside code and formulas:
 * - `](` becomes `]\(`, so `[text](url)` is not rendered as a link. The bracket is not escaped
 *   because QQ shows the backslash of `\[` literally.
 * - A regular space right after a backslash escape becomes U+00A0, because QQ drops that space.
 * Text without structure, sent as Markdown for its mentions alone, is escaped to show as written.
 */
export function formatQqMarkdown(text: string, mentions: readonly OutboundMention[] = []): string {
  const formatted = hasMarkdownStructure(text)
    ? text
        .split(CODE_OR_FORMULA_RE)
        .map((part, idx) => {
          if (idx % 2 === 1) return part;
          return part.replace(/\]\(/g, ']\\(').replace(/(\\[\\`*_{}[\]()#+\-.!]) /g, '$1\u00A0');
        })
        .join('')
    : escapeQqMarkdown(text);
  return replaceMentions(formatted, mentions, (m) => `<qqbot-at-user id="${m.platformUserId}" />`);
}
