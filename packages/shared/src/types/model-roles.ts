import type { ModelCategory, ModelRole, ProviderKind } from './domain.js';

/** A service that does nothing but search, as the service kind of its own that it is. */
export interface SearchService {
  label: string;
  /** The model that stands for its search; a search service lists no models of its own. */
  modelId: string;
  /** null when every instance has an address of its own. */
  baseUrl: string | null;
}

export const SEARCH_SERVICES = {
  tavily: { label: 'Tavily', modelId: 'tavily-search', baseUrl: 'https://api.tavily.com' },
  exa: { label: 'Exa', modelId: 'exa-search', baseUrl: 'https://api.exa.ai' },
  firecrawl: {
    label: 'Firecrawl',
    modelId: 'firecrawl-search',
    baseUrl: 'https://api.firecrawl.dev',
  },
  searxng: { label: 'SearXNG', modelId: 'searxng-search', baseUrl: null },
} as const satisfies Partial<Record<ProviderKind, SearchService>>;

export type SearchServiceKind = keyof typeof SEARCH_SERVICES;

export const SEARCH_SERVICE_KINDS: readonly SearchServiceKind[] = [
  'tavily',
  'exa',
  'firecrawl',
  'searxng',
];

export function searchServiceOf(kind: ProviderKind): SearchService | null {
  return SEARCH_SERVICE_KINDS.some((k) => k === kind)
    ? SEARCH_SERVICES[kind as SearchServiceKind]
    : null;
}

/** DeepSeek's own API searches with the key of its chat models; this stands for that search. */
export const DEEPSEEK_SEARCH_MODEL = 'deepseek-search';

/** The model that stands for a service's search, by service kind; no other model can search. */
export function searchModelId(kind: ProviderKind): string | null {
  if (kind === 'openai_compat') return DEEPSEEK_SEARCH_MODEL;
  return searchServiceOf(kind)?.modelId ?? null;
}

export interface RoleModel {
  modelId: string;
  category: ModelCategory;
}

/**
 * Whether a model of a service of this kind can be asked for a model group role. Whether it sees
 * pictures is often only a guess, so for media_describe that is left to the owner who picks it.
 */
export function modelFitsRole(role: ModelRole, kind: ProviderKind, model: RoleModel): boolean {
  switch (role) {
    case 'main':
    case 'memory_extract':
    case 'memory_recall':
    case 'compaction_summary':
      return model.category === 'llm';
    case 'media_describe':
      return (kind === 'google' || kind === 'openai_compat') && model.category === 'llm';
    case 'decision':
      return (
        (kind === 'google' || kind === 'openai_compat' || kind === 'typesafe') &&
        model.category === role
      );
    case 'transcribe':
      return (kind === 'google' || kind === 'openai_compat') && model.category === role;
    case 'web_search':
      return searchModelId(kind) === model.modelId;
  }
}
