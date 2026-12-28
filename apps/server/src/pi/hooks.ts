import type { AgentMessage } from '@earendil-works/pi-agent-core';

export interface ConversationScope {
  entityId: string;
  groupId: string;
  accountId: string;
  personaId: string;
}

/** One summary request through the compaction_summary model steps, with fallback; its text. */
export type SummaryModelCall = (input: {
  systemPrompt: string;
  userText: string;
  signal: AbortSignal;
}) => Promise<string>;

export interface CompactionRequest {
  messagesToSummarize: AgentMessage[];
  /** The discarded start of a turn that compaction splits; it leaves the context too. */
  turnPrefixMessages: AgentMessage[];
  previousSummary: string | undefined;
  signal: AbortSignal;
}

export interface CompactionHandler {
  compact(req: CompactionRequest, callModel: SummaryModelCall): Promise<{ summary: string }>;
}

export interface MemoryExtractionRequest {
  scope: ConversationScope;
  /** prompt_change: the session was restarted because its system prompt changed. */
  reason: 'compaction' | 'reset' | 'prompt_change';
  /** Every row of the entity view with seq <= this has left her context. */
  leftToSeq: number;
}

export interface MemoryExtractionHook {
  /**
   * Before a runtime is built: makes scope.personaId the reader of the view. DB only; throws only
   * on a DB failure.
   */
  sessionStarting(scope: ConversationScope): void;
  /**
   * Records the position on the view's open span and schedules extraction; returns before any
   * model call. Throws only on a DB failure.
   */
  extract(req: MemoryExtractionRequest): void;
}

/** What a configuration change affects; the session manager disposes matching runtimes. */
export type RuntimeScope =
  | { kind: 'all' }
  | { kind: 'entity'; entityId: string }
  | { kind: 'persona'; personaId: string }
  | { kind: 'modelGroup'; modelGroupId: string }
  | { kind: 'provider'; providerId: string }
  | { kind: 'stickerPack'; packId: string };
