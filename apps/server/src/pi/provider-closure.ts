import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type {
  AssistantMessage,
  ImageContent,
  TextContent,
  ThinkingContent,
  ToolCall,
} from '@earendil-works/pi-ai';

export interface ContextTransformOptions {
  /** Provider of the active model; assistant messages from other providers are sanitized. */
  activeProvider: string;
  /** API of the active model (e.g. 'openai-completions', 'google-generative-ai'). */
  activeApi: string;
  activeModelId: string;
  /** Some providers reject a user message right after a tool result; set per model. */
  injectToolTerminationClosure: boolean;
}

const SYNTHETIC_CLOSURE_TEXT = '✓';

function makeSyntheticClosure(
  activeProvider: string,
  activeApi: string,
  activeModelId: string,
  timestamp: number,
): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: SYNTHETIC_CLOSURE_TEXT }],
    api: activeApi as AssistantMessage['api'],
    provider: activeProvider as AssistantMessage['provider'],
    model: activeModelId,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp,
  };
}

function stripImagesFromContent(
  content: string | (TextContent | ImageContent)[],
): string | (TextContent | ImageContent)[] {
  if (typeof content === 'string') return content;
  let changed = false;
  const mapped: (TextContent | ImageContent)[] = [];
  for (const part of content) {
    if (part.type === 'image') {
      changed = true;
      mapped.push({ type: 'text', text: '[前轮媒体原图已从上下文清除]' });
    } else {
      mapped.push(part);
    }
  }
  return changed ? mapped : content;
}

function sanitizeAssistantForCrossProvider(
  msg: AssistantMessage,
  activeProvider: string,
): AssistantMessage {
  if (String(msg.provider) === activeProvider) {
    return msg;
  }
  // Thinking blocks and thought signatures are opaque to other providers, which reject them.
  const sanitizedContent: (TextContent | ThinkingContent | ToolCall)[] = [];
  for (const block of msg.content) {
    if (block.type === 'thinking') continue;
    if (block.type === 'toolCall') {
      const { thoughtSignature: _ignored, ...rest } = block as ToolCall & {
        thoughtSignature?: unknown;
      };
      sanitizedContent.push(rest as ToolCall);
    } else {
      sanitizedContent.push(block);
    }
  }
  return {
    ...msg,
    content:
      sanitizedContent.length > 0
        ? sanitizedContent
        : [{ type: 'text', text: SYNTHETIC_CLOSURE_TEXT }],
  };
}

/** pi-ai drops these from the request, so they cannot separate a tool result from a user turn. */
function isDroppedAssistant(msg: AgentMessage): boolean {
  return msg.role === 'assistant' && (msg.stopReason === 'error' || msg.stopReason === 'aborted');
}

/**
 * Transforms the request copy in pi's `context` hook; the session file is never changed:
 * 1. replaces images before the latest user message with a placeholder, to save tokens;
 * 2. strips thinking metadata from other providers' assistant messages after a fallback;
 * 3. when the model needs it, inserts a short assistant closure where a terminated tool result is
 *    followed by the next user message.
 */
export function transformContextForProvider(
  messages: readonly AgentMessage[],
  options: ContextTransformOptions,
): AgentMessage[] {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }

  const out: AgentMessage[] = [];

  for (let i = 0; i < messages.length; i++) {
    const raw = messages[i];
    if (!raw) continue;
    let current: AgentMessage = raw;

    if (lastUserIdx >= 0 && i < lastUserIdx) {
      if (current.role === 'user' || current.role === 'toolResult') {
        const stripped = stripImagesFromContent(current.content);
        if (stripped !== current.content) {
          current = { ...current, content: stripped } as AgentMessage;
        }
      }
    }

    if (current.role === 'assistant') {
      current = sanitizeAssistantForCrossProvider(current, options.activeProvider);
    }

    if (options.injectToolTerminationClosure && current.role === 'user') {
      let prev: AgentMessage | undefined;
      for (let j = out.length - 1; j >= 0; j--) {
        const candidate = out[j];
        if (candidate && !isDroppedAssistant(candidate)) {
          prev = candidate;
          break;
        }
      }
      if (prev?.role === 'toolResult') {
        out.push(
          makeSyntheticClosure(
            options.activeProvider,
            options.activeApi,
            options.activeModelId,
            prev.timestamp + 1,
          ),
        );
      }
    }

    out.push(current);
  }

  return out;
}
