import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { MEMORY_CATEGORIES, MEMORY_CATEGORY_TOKENS, type MemoryCategory } from '@eku-pi/shared';
import { Type } from 'typebox';
import type { EntityRow } from '../db/entities.js';
import type { MemoryToolsPort } from '../memory/recall-service.js';
import type { MemoryToolTurn } from './recall-memory.js';

export const REMEMBER_TOOL = 'remember';

const CATEGORY_TOKENS = MEMORY_CATEGORIES.map((c) => MEMORY_CATEGORY_TOKENS[c]);

function categoryOfToken(token: string): MemoryCategory {
  const category = MEMORY_CATEGORIES.find((c) => MEMORY_CATEGORY_TOKENS[c] === token);
  if (category === undefined) throw new Error(`Unknown memory category ${JSON.stringify(token)}`);
  return category;
}

function rememberSchema(maxChars: number) {
  return Type.Object({
    uid: Type.String({ pattern: '^u[1-9][0-9]*$', description: '让你记的人，例如 u3。' }),
    // A plain string enum: some providers refuse the anyOf form of a union of literals.
    category: Type.Unsafe<string>({
      type: 'string',
      enum: CATEGORY_TOKENS,
      description:
        '个人：TA 本人长期的情况；群梗：外号、梗、长期约定；对我：对你的称呼、评价、要求；一时：某天的一件事；新闻：时事或某一天的安排。',
    }),
    text: Type.String({
      minLength: 1,
      maxLength: maxChars,
      description: '要记下的事，一句话；用名字称呼人，用「我」指你自己。',
    }),
  });
}

export interface RememberDetails {
  /** The entry written; null when nothing was. */
  memoryId: string | null;
}

function textResult(text: string, memoryId: string | null, isError = false) {
  const details: RememberDetails = { memoryId };
  return {
    content: [{ type: 'text' as const, text }],
    details,
    ...(isError ? { isError: true } : {}),
  };
}

/** remember: writes what a member earnestly asked her to keep, as a new entry about them. */
export function createRememberTool(deps: {
  entity: EntityRow;
  memory: Pick<MemoryToolsPort, 'remember'>;
  /** settings.memory.entryMaxChars. */
  maxChars: number;
  getTurn: () => MemoryToolTurn;
}): ToolDefinition<ReturnType<typeof rememberSchema>, RememberDetails> {
  return defineTool({
    name: REMEMBER_TOOL,
    label: '记下',
    description: '有人认真要你记住某件事，或者纠正你记错的事时，用它当场记下。普通闲聊和玩笑不记。',
    parameters: rememberSchema(deps.maxChars),
    async execute(_toolCallId, params) {
      const turn = deps.getTurn();
      const result = deps.memory.remember({
        entity: deps.entity,
        turnId: turn.turnId,
        seenToSeq: turn.seenToSeq,
        deliveredFromSeq: turn.deliveredFromSeq,
        uid: params.uid,
        category: categoryOfToken(params.category),
        text: params.text,
      });
      switch (result.kind) {
        case 'unknown_uid':
          return textResult(`这个聊天里没有 ${result.uid}。`, null, true);
        case 'silent':
          return textResult(`${result.uid} 最近没有说过话，记不下来。`, null, true);
        case 'empty':
          return textResult('text 不能为空。', null, true);
        case 'too_long':
          return textResult(`内容太长，最多 ${result.maxChars} 字。`, null, true);
        case 'remembered':
          // The call's text stays in her context, so pre_reply must not bring the entry back
          // while it does.
          turn.addRecalled([result.memoryId]);
          return textResult('记下了。', result.memoryId);
      }
    },
  });
}
