import type { ModelPricing } from '@eku-pi/shared';
import type { ProviderModelRow } from '../../api/responses.js';

export interface ModelEditDraft {
  contextWindow: number;
  maxOutputTokens: number;
  cacheTtlSec: number;
  idleCompactRatio: number;
  toolTerminationClosure: boolean;
  customCompaction: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
  visionMode: ProviderModelRow['visionMode'];
  supportsThinking: boolean;
  /** As typed; empty uses the public price. */
  prices: Record<keyof ModelPricing, string>;
}

export function draftOfModel(m: ProviderModelRow): ModelEditDraft {
  const policy = m.compactionPolicy ?? m.effectiveCompactionPolicy;
  return {
    contextWindow: m.contextWindow,
    maxOutputTokens: m.maxOutputTokens,
    cacheTtlSec: m.cacheTtlSec,
    idleCompactRatio: m.idleCompactRatio,
    toolTerminationClosure: m.toolTerminationClosure,
    customCompaction: m.compactionPolicy !== null,
    reserveTokens: policy.reserveTokens,
    keepRecentTokens: policy.keepRecentTokens,
    visionMode: m.visionMode,
    supportsThinking: m.supportsThinking,
    prices: {
      inputPerMillionUsd: m.pricing.inputPerMillionUsd?.toString() ?? '',
      cachedInputPerMillionUsd: m.pricing.cachedInputPerMillionUsd?.toString() ?? '',
      outputPerMillionUsd: m.pricing.outputPerMillionUsd?.toString() ?? '',
    },
  };
}

const PRICE_PATTERN = /^\d+(\.\d+)?$/;

/** The prices that were entered, or null when one is not a plain non-negative number. */
export function enteredPricing(prices: ModelEditDraft['prices']): ModelPricing | null {
  const pricing: ModelPricing = {};
  for (const key of Object.keys(prices) as Array<keyof ModelPricing>) {
    const raw = prices[key].trim();
    if (raw === '') continue;
    if (!PRICE_PATTERN.test(raw)) return null;
    pricing[key] = Number(raw);
  }
  return pricing;
}

/** The fields the editor shows for the model's category; null when a price is not a number. */
export function modelBody(
  model: Pick<ProviderModelRow, 'category'>,
  draft: ModelEditDraft,
): Record<string, unknown> | null {
  const pricing = enteredPricing(draft.prices);
  if (!pricing) return null;
  return {
    visionMode: draft.visionMode,
    supportsThinking: draft.supportsThinking,
    pricing,
    ...(model.category === 'llm'
      ? {
          contextWindow: draft.contextWindow,
          maxOutputTokens: draft.maxOutputTokens,
          cacheTtlSec: draft.cacheTtlSec,
          idleCompactRatio: draft.idleCompactRatio,
          toolTerminationClosure: draft.toolTerminationClosure,
          compactionPolicy: draft.customCompaction
            ? { reserveTokens: draft.reserveTokens, keepRecentTokens: draft.keepRecentTokens }
            : null,
        }
      : {}),
  };
}

/** Input and output price of a model as one table cell. */
export function formatPrices(m: Pick<ProviderModelRow, 'pricing' | 'listedPricing'>): string {
  const { inputPerMillionUsd: input, outputPerMillionUsd: output } = {
    ...m.listedPricing,
    ...m.pricing,
  };
  if (input === undefined && output === undefined) return '—';
  const usd = (n: number | undefined) => (n === undefined ? '—' : `$${n}`);
  return `${usd(input)} / ${usd(output)}`;
}
