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

/** A plain text answer: anything but an empty one. */
export function parseAnswer(text: string): string {
  const answer = text.trimEnd();
  if (answer.length === 0) throw new DescribeResponseError('empty answer');
  return answer;
}
