import { VISUAL_KIND_LABELS, type VisualKind } from '@eku-pi/shared';
import { z } from 'zod';
import { DescribeResponseError } from './types.js';

export interface PictureDescription {
  kind: VisualKind;
  description: string;
  text: string;
}

export interface VideoDescription {
  description: string;
  text: string;
}

const KIND_BY_LABEL = new Map<string, VisualKind>(
  (Object.entries(VISUAL_KIND_LABELS) as Array<[VisualKind, string]>).map(([kind, label]) => [
    label,
    kind,
  ]),
);

// One line, as it is shown inside an attachment marker; the schema cannot say "no line breaks".
const descriptionSchema = z
  .string()
  .min(1)
  .regex(/^[^\r\n]*$/, 'has a line break');

const pictureSchema = z.strictObject({
  kind: z.string().refine((label) => KIND_BY_LABEL.has(label), 'is not a kind label'),
  description: descriptionSchema,
  text: z.string(),
});

const videoSchema = z.strictObject({ description: descriptionSchema, text: z.string() });

function issuesText(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'} ${issue.message}`)
    .join('; ');
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new DescribeResponseError('reply is not JSON');
  }
}

/** The picture schema's reply; the text keeps its lines, without trailing whitespace. */
export function parsePictureDescription(text: string): PictureDescription {
  const parsed = pictureSchema.safeParse(parseJson(text));
  if (!parsed.success) throw new DescribeResponseError(issuesText(parsed.error));
  const kind = KIND_BY_LABEL.get(parsed.data.kind);
  if (kind === undefined) throw new Error(`unreachable: ${parsed.data.kind} was checked`);
  return { kind, description: parsed.data.description, text: parsed.data.text.trimEnd() };
}

export function parseVideoDescription(text: string): VideoDescription {
  const parsed = videoSchema.safeParse(parseJson(text));
  if (!parsed.success) throw new DescribeResponseError(issuesText(parsed.error));
  return { description: parsed.data.description, text: parsed.data.text.trimEnd() };
}

const FIELD_LINE_RE = /^[\s*#>-]*(kind|description|text)[\s*]*[:：][\s*]*(.*)$/i;
/** What a model writes for text there is none of, although it was told to leave the line empty. */
const NO_TEXT_RE = /^[（(]?(?:无|没有文字|无文字|留空|none|n\/a)[）)]?[。.]?$/i;

/**
 * The lines `linesPrompt` asks for. `text` is last and runs to the end, so a line of the picture
 * that reads like a field stays part of it. A model that found no text may leave the line out.
 */
function parseLines(reply: string): { kind: string; description: string; text: string } {
  // Some models put the whole answer into a code block.
  const body = reply.trim().replace(/^```\w*\n([\s\S]*?)\n?```$/, '$1');
  const fields = { kind: '', description: '', text: '' };
  let current: keyof typeof fields | null = null;
  for (const line of body.split(/\r?\n/)) {
    const match = current === 'text' ? null : FIELD_LINE_RE.exec(line);
    if (match) {
      current = match[1]?.toLowerCase() as keyof typeof fields;
      fields[current] = match[2] ?? '';
    } else if (current !== null) {
      fields[current] += `\n${line}`;
    }
  }
  const text = fields.text.replace(/^\s*\n/, '').trimEnd();
  const description = fields.description.trim().replace(/\s*\n\s*/g, ' ');
  if (description === '') throw new DescribeResponseError('no description line');
  return { kind: fields.kind.trim(), description, text: NO_TEXT_RE.test(text) ? '' : text };
}

/** A picture's lines; a kind that is none of the labels says nothing about the picture. */
export function parsePictureLines(reply: string): PictureDescription {
  const { kind, description, text } = parseLines(reply);
  const label = [...KIND_BY_LABEL.keys()].find((l) => kind.includes(l));
  return { kind: KIND_BY_LABEL.get(label ?? '') ?? 'other', description, text };
}

export function parseVideoLines(reply: string): VideoDescription {
  const { description, text } = parseLines(reply);
  return { description, text };
}

/** A plain text answer: anything but an empty one. */
export function parseAnswer(text: string): string {
  const answer = text.trimEnd();
  if (answer.length === 0) throw new DescribeResponseError('empty answer');
  return answer;
}
