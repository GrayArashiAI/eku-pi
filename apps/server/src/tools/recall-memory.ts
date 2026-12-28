import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { escapeXmlAttr, sanitizeDisplayName } from '@eku-pi/shared';
import { Type } from 'typebox';
import type { EntityRow } from '../db/entities.js';
import { chatLabel, RECALL_MEMORY_TOOL, renameText } from '../memory/note.js';
import type { MemoryToolsPort, RecallToolResult } from '../memory/recall-service.js';
import { memoryXmlText } from '../memory/render.js';

/** The running turn, as the memory tools see it. */
export interface MemoryToolTurn {
  turnId: string;
  /** The model has seen every row of the view up to it. */
  seenToSeq: number;
  /** The first row the turn's batch delivered; null when it delivered none. */
  deliveredFromSeq: number | null;
  /** Memory ids the call put into her context, for the turn snapshot. */
  addRecalled(ids: readonly string[]): void;
}

function recallMemorySchema(maxChars: number) {
  return Type.Object({
    query: Type.String({
      minLength: 1,
      maxLength: maxChars,
      description: '想回忆什么，用一句话说，例如「小明住在哪」。',
    }),
  });
}

export interface RecallMemoryDetails {
  /** The entries returned to the model. */
  memoryIds: string[];
}

/**
 * The <recall> block, then one line per renamed person. Attributes are program-written from
 * escaped names; memory text is element text only.
 */
export function renderRecallResult(
  result: Extract<RecallToolResult, { kind: 'recalled' }>,
): string {
  if (result.memories.length === 0) return '没有想起相关的事。';
  const lines = result.memories.map((m) => {
    const about =
      m.about === null
        ? chatLabel(result.chatType)
        : m.about.map((p) => `${sanitizeDisplayName(p.name)}(${p.uid})`).join('、');
    return `<memory date="${escapeXmlAttr(m.date)}" about="${escapeXmlAttr(about)}">${memoryXmlText(m.content)}</memory>`;
  });
  const renames = result.renamed.map((hint) => `记忆里的${renameText(hint)}。`);
  return ['<recall>', ...lines, '</recall>', ...renames].join('\n');
}

function textResult(text: string, memoryIds: string[], isError = false) {
  const details: RecallMemoryDetails = { memoryIds };
  return {
    content: [{ type: 'text' as const, text }],
    details,
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * recall_memory: her own memory_recall model picks the entries of her book that fit the query.
 * A failure is an error result and is not retried within the turn.
 */
export function createRecallMemoryTool(deps: {
  entity: EntityRow;
  memory: Pick<MemoryToolsPort, 'recall'>;
  /** settings.memory.entryMaxChars. */
  maxChars: number;
  getTurn: () => MemoryToolTurn;
}): ToolDefinition<ReturnType<typeof recallMemorySchema>, RecallMemoryDetails> {
  return defineTool({
    name: RECALL_MEMORY_TOOL,
    label: '回忆',
    description:
      '回忆你对群友和这个聊天的长期记忆：个人情况、外号和梗、约定、大家对你的称呼和要求。聊到上下文里没有、你又可能记得的旧事时，先用它查。',
    parameters: recallMemorySchema(deps.maxChars),
    async execute(_toolCallId, params, signal) {
      const turn = deps.getTurn();
      const result = await deps.memory.recall(
        {
          entity: deps.entity,
          turnId: turn.turnId,
          seenToSeq: turn.seenToSeq,
          query: params.query,
        },
        signal ?? new AbortController().signal,
      );
      switch (result.kind) {
        case 'bad_query':
          return result.reason === 'empty'
            ? textResult('query 不能为空。', [], true)
            : textResult(`query 太长，最多 ${result.maxChars} 字。`, [], true);
        case 'empty_book':
          return textResult('你对这个聊天还没有长期记忆。', []);
        case 'failed':
          return textResult('回忆失败。', [], true);
        case 'recalled':
          turn.addRecalled(result.memoryIds);
          return textResult(renderRecallResult(result), result.memoryIds);
      }
    },
  });
}
