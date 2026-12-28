import {
  MEMORY_CATEGORIES,
  MEMORY_CATEGORY_TOKENS,
  type MemoryCategory,
  type RejectedLine,
  type RejectReason,
  sanitizeDisplayName,
} from '@eku-pi/shared';
import { parseMessageId, parseUserShortId } from '../messages/message-view.js';
import type { ExtractInput } from './extract-prompt.js';
import { type ForgettingConfig, hasFaded, NEW_ENTRY_FACTOR } from './forgetting.js';
import { type PersonLabel, sanitizeMemoryText } from './render.js';
import { type About, AnswerFormatError, type ExtractOp } from './types.js';

export interface ParseRules {
  /** settings.memory.entryMaxChars. */
  maxChars: number;
  now: number;
  /** The book's memory config: a 新增 that has faded already is refused. */
  forgetting: ForgettingConfig;
  /** Contents of the prompt's example lines. */
  examples: readonly string[];
  /** 主人 after this name is the operator, as after 我. */
  personaName: string;
}

export interface ParseResult {
  /** Empty for 无, or when every operation of the answer had already faded. */
  ops: ExtractOp[];
  rejected: RejectedLine[];
  /** The whole answer was 无. */
  nothing: boolean;
}

/** Between the fields of an answer line. */
export const SEPARATOR = '｜';
/** Between the entry numbers, message ids or uids of one field. */
export const LIST_SEPARATOR = ',';
/** The whole answer when there is nothing to write, merge or recall. */
export const NOTHING = '无';
/** A positive entry number without leading zeros. */
export const ENTRY_NUMBER_RE = /^[1-9][0-9]{0,8}$/;
const OWNER_WORD = '主人';
// 主人公 and 主人翁 are words of their own.
const OWNER_WORD_TAILS: ReadonlySet<string> = new Set(['公', '翁']);
const HAN_RE = /^\p{Script=Han}$/u;
const GROUP_ABOUT = '群';
const SELF_UID = 'self';

const OP_FIELDS = { 新增: 5, 改写: 6, 合并: 6, 删除: 3 } as const;
type OpWord = keyof typeof OP_FIELDS;

const CATEGORY_BY_TOKEN: ReadonlyMap<string, MemoryCategory> = new Map(
  MEMORY_CATEGORIES.map((c) => [MEMORY_CATEGORY_TOKENS[c], c]),
);

function isOpWord(word: string): word is OpWord {
  return Object.hasOwn(OP_FIELDS, word);
}

/** A line of a model answer that breaks its grammar or rules; the answer's other lines still count. */
export class LineRejected extends Error {
  constructor(readonly reason: RejectReason) {
    super(reason);
  }
}

export function reject(reason: RejectReason): never {
  throw new LineRejected(reason);
}

function hasDuplicates(items: readonly string[]): boolean {
  return new Set(items).size !== items.length;
}

function parseCategory(field: string): MemoryCategory {
  return CATEGORY_BY_TOKEN.get(field) ?? reject('bad_category');
}

function parseAbout(field: string, input: ExtractInput): About {
  if (field === GROUP_ABOUT) return { group: true };
  const tokens = field.split(LIST_SEPARATOR);
  if (tokens.some((t) => t !== SELF_UID && parseUserShortId(t) === null)) reject('bad_about');
  if (tokens.includes(SELF_UID)) reject('self_about');
  if (hasDuplicates(tokens)) reject('bad_about');
  return { group: false, userIds: tokens.map((t) => input.byUid.get(t) ?? reject('unknown_uid')) };
}

function parseSources(
  field: string,
  input: ExtractInput,
): { sourceIds: string[]; sourceAt: number } {
  const tokens = field.split(LIST_SEPARATOR);
  const seqs = tokens.map((t) => parseMessageId(t) ?? reject('bad_source'));
  if (hasDuplicates(tokens)) reject('bad_source');
  const rows = seqs.map((seq) => input.batch.get(seq) ?? reject('source_outside_batch'));
  return {
    sourceIds: rows.map((r) => r.id),
    sourceAt: Math.max(...rows.map((r) => r.createdAt)),
  };
}

/** One numbered entry of this request; kept entries carry no number. */
export function parseEntryNumber(token: string, numbering: ReadonlyMap<number, string>): string {
  if (!ENTRY_NUMBER_RE.test(token)) reject('unknown_entry');
  return numbering.get(Number(token)) ?? reject('unknown_entry');
}

/** An entry is named once per answer: twice in one line, or by an earlier line, is entry_reused. */
export function claimEntries(ids: readonly string[], used: ReadonlySet<string>): void {
  if (hasDuplicates(ids) || ids.some((id) => used.has(id))) reject('entry_reused');
}

function isHan(char: string | undefined): boolean {
  return char !== undefined && HAN_RE.test(char);
}

/**
 * Positions of `content` inside a current or old name of `people` that contains 主人: there the
 * word belongs to how a member is called, not to her operator.
 */
function namePositions(content: string, people: ReadonlyMap<string, PersonLabel>): Set<number> {
  const covered = new Set<number>();
  for (const person of people.values()) {
    for (const raw of [person.name, ...person.oldNames]) {
      const name = sanitizeDisplayName(raw);
      if (!name.includes(OWNER_WORD)) continue;
      for (let at = content.indexOf(name); at >= 0; at = content.indexOf(name, at + 1)) {
        for (let i = at; i < at + name.length; i += 1) covered.add(i);
      }
    }
  }
  return covered;
}

/**
 * How many characters before the 主人 at `at` the operator's name takes the place of: 我, 她, 他
 * or the persona's name, with or without 的, and none for a bare 主人. X的主人 with any other X names someone else's owner, and
 * 主人公, 主人翁 or one Han character opening a run of them before 主人 (女主人, 猫主人) is a
 * longer word; the name would turn either into a wrong sentence.
 */
function ownerPrefixLength(content: string, at: number, personaName: string): number {
  if (OWNER_WORD_TAILS.has(content.charAt(at + OWNER_WORD.length))) reject('owner_word');
  const head = content.slice(0, at);
  const possessive = head.endsWith('的');
  const before = possessive ? head.slice(0, -1) : head;
  const self = [personaName, '我', '她', '他'].find((w) => w.length > 0 && before.endsWith(w));
  if (self !== undefined) return self.length + (possessive ? 1 : 0);
  if (possessive) reject('owner_word');
  if (isHan(content[at - 1]) && !isHan(content[at - 2])) reject('owner_word');
  return 0;
}

/** Known only when the input shows exactly one operator person. */
function operatorName(people: ReadonlyMap<string, PersonLabel>): string {
  const operators = [...people.values()].filter((p) => p.isOperator);
  const [operator] = operators;
  if (operators.length !== 1 || operator === undefined) reject('owner_word');
  return sanitizeDisplayName(operator.name);
}

/**
 * Replaces each 主人 that names her operator with the operator's name. A 主人 inside a member's
 * name stays as written; one that cannot be replaced rejects the line.
 */
function replaceOwnerWord(
  content: string,
  people: ReadonlyMap<string, PersonLabel>,
  personaName: string,
): { text: string; replaced: boolean } {
  if (!content.includes(OWNER_WORD)) return { text: content, replaced: false };
  const inName = namePositions(content, people);
  let name: string | null = null;
  let text = '';
  let from = 0;
  for (
    let at = content.indexOf(OWNER_WORD);
    at >= 0;
    at = content.indexOf(OWNER_WORD, at + OWNER_WORD.length)
  ) {
    if (inName.has(at) || inName.has(at + 1)) continue;
    const prefix = ownerPrefixLength(content, at, personaName);
    name ??= operatorName(people);
    text += content.slice(from, at - prefix) + name;
    from = at + OWNER_WORD.length;
  }
  if (name === null) return { text: content, replaced: false };
  return { text: text + content.slice(from), replaced: true };
}

/**
 * The content field of a line, as it will be stored: sanitized, not empty, not an example of the
 * prompt, 主人 replaced by the operator's name among `people`, and at most maxChars long.
 */
export function parseEntryContent(
  field: string,
  people: ReadonlyMap<string, PersonLabel>,
  rules: Pick<ParseRules, 'maxChars' | 'examples' | 'personaName'>,
): { content: string; ownerWordReplaced: boolean } {
  const sanitized = sanitizeMemoryText(field);
  if (sanitized.length === 0) reject('empty_content');
  if (rules.examples.includes(sanitized)) reject('example_copied');
  // The name replaces the word before the length check, so the stored text is what is measured.
  const { text, replaced } = replaceOwnerWord(sanitized, people, rules.personaName);
  if (text.length > rules.maxChars) reject('too_long');
  return { content: text, ownerWordReplaced: replaced };
}

/** Fields split on ｜; the content field, last, takes the rest of the line. */
function splitFields(line: string, op: OpWord): string[] {
  const count = OP_FIELDS[op];
  const parts = line.split(SEPARATOR);
  if (parts.length < count) reject('field_count');
  // 删除 has no content field to take the rest.
  if (op === '删除') return parts.length === count ? parts : reject('field_count');
  return [...parts.slice(0, count - 1), parts.slice(count - 1).join(SEPARATOR)];
}

function parseLine(
  line: string,
  input: ExtractInput,
  rules: ParseRules,
  used: ReadonlySet<string>,
): ExtractOp {
  const word = line.split(SEPARATOR, 1)[0] ?? '';
  if (!isOpWord(word)) reject('unknown_op');
  const f = splitFields(line, word);
  const field = (i: number): string => f[i] ?? reject('field_count');

  if (word === '删除') {
    const entryField = field(1);
    // Checked like every line's sources, but a deletion stores none.
    parseSources(field(2), input);
    const entryId = parseEntryNumber(entryField, input.numbering);
    claimEntries([entryId], used);
    return { op: 'delete', entryId, line };
  }

  // 新增 has no entry field, so its other fields sit one place earlier.
  const shift = word === '新增' ? 0 : 1;
  const category = parseCategory(field(1 + shift));
  const about = parseAbout(field(2 + shift), input);
  const sources = parseSources(field(3 + shift), input);
  let entryIds: string[] = [];
  if (word === '改写') {
    entryIds = [parseEntryNumber(field(1), input.numbering)];
  } else if (word === '合并') {
    entryIds = field(1)
      .split(LIST_SEPARATOR)
      .map((t) => parseEntryNumber(t, input.numbering));
    if (new Set(entryIds).size < 2) reject('merge_needs_two');
  }
  claimEntries(entryIds, used);
  const { content, ownerWordReplaced } = parseEntryContent(field(4 + shift), input.people, rules);
  const written = { category, about, ...sources, content, ownerWordReplaced, line };

  if (word === '新增') {
    // The curve starts at the newest source, so a batch read late can be past the line already.
    const added = {
      category,
      lastReviewedAt: sources.sourceAt,
      halfLifeFactor: NEW_ENTRY_FACTOR,
      isKept: false,
    };
    if (hasFaded(added, rules.now, rules.forgetting)) reject('already_forgotten');
    return { op: 'add', ...written };
  }
  const [first] = entryIds;
  if (word === '改写' && first !== undefined) return { op: 'rewrite', entryId: first, ...written };
  return { op: 'merge', entryIds, ...written };
}

/**
 * Reads an extraction answer line by line against a fixed grammar. A line that breaks it is
 * recorded with its reason, never repaired; the valid lines of a partly valid answer are kept.
 * Throws AnswerFormatError when the answer is not exactly 无 and no line is an operation, where a
 * 新增 dropped only because it had already faded counts as one.
 */
export function parseExtractAnswer(
  text: string,
  input: ExtractInput,
  rules: ParseRules,
): ParseResult {
  if (text.trim() === NOTHING) return { ops: [], rejected: [], nothing: true };
  const ops: ExtractOp[] = [];
  const rejected: RejectedLine[] = [];
  const used = new Set<string>();
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.length === 0) continue;
    try {
      const op = parseLine(line, input, rules, used);
      ops.push(op);
      if (op.op === 'merge') for (const id of op.entryIds) used.add(id);
      else if (op.op !== 'add') used.add(op.entryId);
    } catch (err) {
      if (!(err instanceof LineRejected)) throw err;
      rejected.push({ line, reason: err.reason });
    }
  }
  // A faded 新增 passed every other check: the model did its job and the same input brings the
  // same line back, so asking again or counting it toward a skip would gain nothing.
  if (ops.length === 0 && !rejected.some((r) => r.reason === 'already_forgotten')) {
    throw new AnswerFormatError(
      `No line of the answer is an operation (${rejected.length} lines rejected)`,
    );
  }
  return { ops, rejected, nothing: false };
}
