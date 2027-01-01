import {
  type CompactionEntry,
  parseSessionEntries,
  type SessionEntry,
  type SessionMessageEntry,
} from '@earendil-works/pi-coding-agent';
import type { TranscriptStep, TranscriptToolResult } from '@eku-pi/shared';
import { z } from 'zod';
import { namesToolChoice } from '../pi/tool-choice.js';
import { isCallFromText } from '../pi/unsent-text.js';

type ToolResultMessage = Extract<SessionMessageEntry['message'], { role: 'toolResult' }>;

/** The details of the tools that act on the chat, as far as the transcript reads them. */
const chatDetailsSchema = z.object({
  /** send_message */
  sentMessageIds: z.array(z.string()).default([]),
  bounced: z.boolean().default(false),
  /** unsend_message, once it took a message back */
  messageId: z.string().optional(),
});

const replyToSchema = z.object({ reply_to: z.string() });

/** Bookkeeping that is neither sent to the model nor written by it. */
const SILENT_TYPES = new Set(['usage', 'label', 'session_info']);

/** A steer the model saw; its own note replaced the turn's. */
export interface SteerNote {
  turnNote: string;
}

export interface TurnNotes {
  turnNote: string;
  steers: readonly SteerNote[];
}

/** The entries of the branch the session is on, oldest first. */
export function branchEntries(content: string): SessionEntry[] {
  const entries = parseSessionEntries(content).filter((e): e is SessionEntry => 'parentId' in e);
  const byId = new Map(entries.map((e) => [e.id, e]));
  const branch: SessionEntry[] = [];
  let entry = entries[entries.length - 1];
  while (entry) {
    branch.push(entry);
    // Taken out once visited, so a damaged file cannot loop.
    byId.delete(entry.id);
    entry = entry.parentId === null ? undefined : byId.get(entry.parentId);
  }
  return branch.reverse();
}

/** A step; one about the chat names its message, which the caller looks up. */
export type DraftStep =
  | Exclude<TranscriptStep, { kind: 'chat' }>
  | {
      id: string;
      at: number;
      dropped: boolean;
      kind: 'chat';
      messageId: string;
      /** The message id that the call quotes, as the turn names it. */
      replyTo: string | null;
    };

/** What the requests run with; undefined until an entry says it. */
export interface RunSettings {
  modelId?: string;
  thinkingLevel?: string;
}

/** The settings the entries end with. */
export function settingsAfter(entries: readonly SessionEntry[]): RunSettings {
  const settings: RunSettings = {};
  for (const entry of entries) {
    if (entry.type === 'model_change') settings.modelId = entry.modelId;
    if (entry.type === 'thinking_level_change') settings.thinkingLevel = entry.thinkingLevel;
  }
  return settings;
}

/** How fast the model wrote: tools do not count, nor do requests that failed. */
export function outputSpeedOf(entries: readonly SessionEntry[]): number | null {
  let tokens = 0;
  let ms = 0;
  for (const entry of entries) {
    if (entry.type !== 'message' || entry.message.role !== 'assistant') continue;
    const { usage, durationMs, stopReason } = entry.message;
    if (stopReason === 'error' || stopReason === 'aborted') continue;
    // An answer of an old session may have neither.
    if (!durationMs || !usage?.output) continue;
    tokens += usage.output;
    ms += durationMs;
  }
  return ms === 0 ? null : (tokens / ms) * 1000;
}

/**
 * The steps of one turn, or of the entries between two turns. `settings` is what held before them;
 * it moves along with the entries.
 */
export function stepsOf(entries: readonly SessionEntry[], settings: RunSettings = {}): DraftStep[] {
  const dropped = new Set<string>();
  const present = new Set(entries.map((e) => e.id));
  const results = new Map<string, { entry: SessionMessageEntry; message: ToolResultMessage }>();
  for (const entry of entries) {
    if (entry.type === 'context_edit' && entry.replacement === null) dropped.add(entry.targetId);
    if (entry.type === 'message' && entry.message.role === 'toolResult') {
      results.set(entry.message.toolCallId, { entry, message: entry.message });
    }
  }

  const steps: DraftStep[] = [];
  type Base = Pick<DraftStep, 'id' | 'at' | 'dropped'>;
  /** What the last message ran with, and the entries that switched since. */
  let ran: RunSettings = { ...settings };
  let switched: { model?: Base; level?: Base } = {};
  let failure: Extract<DraftStep, { kind: 'failure' }> | null = null;
  const settle = () => {
    if (failure?.retry && ran.modelId !== settings.modelId) failure.retry = 'switched';
    failure = null;
    const { model, level } = switched;
    if (model && ran.modelId && settings.modelId && ran.modelId !== settings.modelId) {
      steps.push({
        ...model,
        kind: 'model',
        from: { id: ran.modelId, thinkingLevel: ran.thinkingLevel ?? null },
        to: { id: settings.modelId, thinkingLevel: settings.thinkingLevel ?? null },
      });
    } else if (
      level &&
      ran.thinkingLevel &&
      settings.thinkingLevel &&
      ran.thinkingLevel !== settings.thinkingLevel
    ) {
      steps.push({
        ...level,
        kind: 'thinking_level',
        from: ran.thinkingLevel,
        to: settings.thinkingLevel,
      });
    }
    ran = { ...settings };
    switched = {};
  };
  for (const entry of entries) {
    const base = { id: entry.id, at: Date.parse(entry.timestamp), dropped: dropped.has(entry.id) };
    const other = () =>
      steps.push({ ...base, kind: 'other', type: entry.type, json: JSON.stringify(entry) });
    switch (entry.type) {
      case 'model_change':
        switched.model = base;
        settings.modelId = entry.modelId;
        break;
      case 'thinking_level_change':
        switched.level = base;
        settings.thinkingLevel = entry.thinkingLevel;
        break;
      case 'compaction':
        settle();
        steps.push({ ...base, ...compactionStep(entry) });
        break;
      case 'context_edit':
        // A request made again takes out the failed one alone; giving the turn up takes out its
        // messages first.
        if (failure && failure.retry === null) {
          if (entry.targetId !== failure.id) failure = null;
          else
            failure.retry = namesToolChoice(failure.message ?? '')
              ? 'without_tool_choice'
              : 'again';
        }
        // The step it takes out says so itself.
        if (entry.replacement !== null || !present.has(entry.targetId)) other();
        break;
      case 'message': {
        settle();
        const { message } = entry;
        if (message.role === 'system') {
          steps.push({
            ...base,
            kind: 'system',
            sections: [
              ...(textOf(message.content) === ''
                ? []
                : [{ name: 'content', text: textOf(message.content) }]),
              ...Object.entries(message.sections ?? {}).map(([name, text]) => ({ name, text })),
            ],
            toolsAdded: (message.toolsAdded ?? []).map((t) => ({
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            })),
            toolsRemoved: (message.toolsRemoved ?? []).map((t) => t.name),
          });
        } else if (message.role === 'user') {
          steps.push({ ...base, kind: 'input', text: textOf(message.content) });
        } else if (message.role === 'assistant') {
          let durationMs = message.durationMs ?? null;
          // Named after the entry before it, so the steps keep their ids when an answer that was
          // still being written gets its entry.
          const answer = `${entry.parentId ?? entry.id}>`;
          for (const [i, block] of message.content.entries()) {
            const own = { ...base, id: `${answer}.${i}` };
            if (block.type === 'thinking') {
              if (block.thinking !== '') {
                steps.push({ ...own, kind: 'thinking', text: block.thinking, durationMs });
                durationMs = null;
              }
            } else if (block.type === 'text') {
              if (block.text.trim() !== '') steps.push({ ...own, kind: 'text', text: block.text });
            } else if (block.type === 'toolCall') {
              const found = results.get(block.id);
              results.delete(block.id);
              const details = chatDetailsSchema.safeParse(found?.message.details).data;
              steps.push({
                ...own,
                kind: 'tool',
                name: block.name,
                args: block.arguments,
                ...(isCallFromText(block.id) ? { fromText: true } : {}),
                result: found ? resultOf(found.message, details) : null,
              });
              const replyTo = replyToSchema.safeParse(block.arguments).data?.reply_to ?? null;
              for (const messageId of details?.sentMessageIds ?? []) {
                const id = `${own.id}.${messageId}`;
                steps.push({ ...own, id, kind: 'chat', messageId, replyTo });
              }
            }
          }
          if (message.stopReason === 'error' || message.stopReason === 'aborted') {
            failure = {
              ...base,
              kind: 'failure',
              reason: message.stopReason,
              message: message.errorMessage ?? null,
              retry: null,
            };
            steps.push(failure);
          }
        } else if (message.role === 'toolResult') {
          // Its call takes it out of the map; what is left has no call on this page.
          if (results.has(message.toolCallId)) other();
        } else {
          other();
        }
        break;
      }
      default:
        if (!SILENT_TYPES.has(entry.type)) other();
    }
  }
  settle();
  return steps;
}

/**
 * Puts each note behind the messages it went out with. A steered turn stores the notes of its
 * steers only; without a steer the note belongs to the batch. Each went out as a message of its
 * own, the newest last, but a retry after a timeout sends all of them again in one. What was taken
 * out counts only when nothing else is left.
 */
export function withNotes(
  steps: readonly DraftStep[],
  { turnNote, steers }: TurnNotes,
): DraftStep[] {
  const inputs = steps.filter((s) => s.kind === 'input');
  const kept = inputs.filter((s) => !s.dropped);
  const sent = kept.length > 0 ? kept : inputs;
  const texts = steers.length === 0 ? [turnNote] : steers.map((s) => s.turnNote);
  const notes = new Map<string | undefined, string>();
  for (const [i, text] of texts.entries()) {
    notes.set(sent[Math.max(0, sent.length - texts.length + i)]?.id, text);
  }
  return steps.flatMap((step): DraftStep[] => {
    const text = notes.get(step.id);
    if (text === undefined || text === '') return [step];
    const { at, dropped } = step;
    return [step, { id: `${step.id}.note`, at, dropped, kind: 'note', text }];
  });
}

function compactionStep(entry: CompactionEntry) {
  return {
    kind: 'compaction' as const,
    summary: entry.summary,
    tokensBefore: entry.tokensBefore,
  };
}

function resultOf(
  message: ToolResultMessage,
  details: z.output<typeof chatDetailsSchema> | undefined,
): TranscriptToolResult {
  return {
    text: textOf(message.content),
    images: message.content.filter((b) => b.type === 'image').length,
    isError: message.isError,
    bounced: details?.bounced === true,
    messages: (details?.sentMessageIds.length ?? 0) + (details?.messageId === undefined ? 0 : 1),
    durationMs: message.durationMs ?? null,
  };
}

function textOf(content: string | ReadonlyArray<{ type: string; text?: string }>): string {
  if (typeof content === 'string') return content;
  return content.flatMap((b) => (b.type === 'text' && b.text ? [b.text] : [])).join('\n');
}
