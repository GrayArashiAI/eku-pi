import { type AssistantMessage, clampThinkingLevel, type UserMessage } from '@earendil-works/pi-ai';
import { ModelRuntime, type ProviderConfig } from '@earendil-works/pi-coding-agent';
import type { ThinkingLevel } from '@eku-pi/shared';
import type { DatabaseHandle } from '../db/database.js';
import { type ResolvedStep, stepLabel } from '../providers/key-pool.js';
import { registerProviders } from './provider-registration.js';

/** Replaces the provider row of the same ID; test fakes, registered like the session manager's. */
export type ExtraProviderRegistration = { providerId: string; config: ProviderConfig };

/** pi's models for requests outside any chat session, of exactly these providers. */
export async function oneShotRuntime(o: {
  handle: DatabaseHandle;
  providers: readonly ResolvedStep['provider'][];
  extras: readonly ExtraProviderRegistration[];
}): Promise<ModelRuntime> {
  const modelRuntime = await ModelRuntime.create({
    refreshOnCreate: false,
    allowModelNetwork: false,
    modelsPath: null,
  });
  registerProviders({ ...o, modelRuntime, googleSearch: null });
  return modelRuntime;
}

/**
 * One request of one user message. A failure of the service comes back as a message that stopped
 * for 'error', with the HTTP status told to `onStatus`.
 */
export async function completeOnce(
  modelRuntime: ModelRuntime,
  step: ResolvedStep,
  req: {
    systemPrompt?: string;
    content: UserMessage['content'];
    thinkingLevel: ThinkingLevel;
    /** Requests of the same kind for one entity share it, for services that route by session. */
    sessionId: string;
    now: number;
    signal: AbortSignal;
    onStatus: (status: number) => void;
  },
): Promise<AssistantMessage> {
  const registered = modelRuntime.getModel(step.provider.id, step.step.modelId);
  if (!registered) throw new Error(`Model ${stepLabel(step)} is not registered in pi`);
  // pi replaces the pictures with a note for a model registered without them, and its answer would
  // be made up.
  const model = { ...registered, input: ['text' as const, 'image' as const] };
  const level = clampThinkingLevel(model, req.thinkingLevel);
  return modelRuntime.completeSimple(
    model,
    {
      ...(req.systemPrompt !== undefined ? { systemPrompt: req.systemPrompt } : {}),
      messages: [{ role: 'user', content: req.content, timestamp: req.now }],
    },
    {
      maxTokens: model.maxTokens,
      signal: req.signal,
      sessionId: req.sessionId,
      ...(level === 'off' ? {} : { reasoning: level }),
      onResponse: (response) => req.onStatus(response.status),
    },
  );
}
