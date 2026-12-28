import type { ProviderKind } from './domain.js';
import { SEARCH_SERVICES } from './model-roles.js';

/** A well-known service, with the values its row starts from. */
export interface ProviderPreset {
  id: string;
  /** What the owner picks, and the name a new row gets. */
  label: string;
  kind: ProviderKind;
  /** null: the kind has a fixed address, or every instance has an address of its own. */
  baseUrl: string | null;
  modelsUrl?: string;
  /** Headers the service asks for besides the key. */
  extraHeaders?: Record<string, string>;
  sessionHeader?: string;
  /** null: the service takes no key. */
  envVarName: string | null;
}

/**
 * The services the WebUI offers when one is added. A key found in the environment under one of
 * these variable names gets its service added at startup, so each name appears only once.
 */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'google',
    label: 'Google Gemini',
    kind: 'google',
    baseUrl: null,
    envVarName: 'GEMINI_API_KEY',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    kind: 'openai_compat',
    baseUrl: 'https://api.openai.com/v1',
    envVarName: 'OPENAI_API_KEY',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    kind: 'openai_compat',
    baseUrl: 'https://api.deepseek.com',
    envVarName: 'DEEPSEEK_API_KEY',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    kind: 'openai_compat',
    baseUrl: 'https://openrouter.ai/api/v1',
    envVarName: 'OPENROUTER_API_KEY',
  },
  {
    id: 'opencode-go',
    label: 'OpenCode Go',
    kind: 'openai_compat',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    extraHeaders: { 'User-Agent': 'Eku-pi' },
    sessionHeader: 'x-opencode-session',
    envVarName: 'OPENCODE_API_KEY',
  },
  {
    id: 'nanogpt',
    label: 'NanoGPT',
    kind: 'openai_compat',
    baseUrl: 'https://nano-gpt.com/api/v1',
    envVarName: 'NANOGPT_API_KEY',
  },
  {
    id: 'moonshot',
    label: 'Moonshot',
    kind: 'openai_compat',
    baseUrl: 'https://api.moonshot.cn/v1',
    envVarName: 'MOONSHOT_API_KEY',
  },
  {
    id: 'zhipu',
    label: '智谱',
    kind: 'openai_compat',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    envVarName: 'ZHIPU_API_KEY',
  },
  {
    id: 'dashscope',
    label: '阿里云百炼',
    kind: 'openai_compat',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    envVarName: 'DASHSCOPE_API_KEY',
  },
  {
    id: 'siliconflow',
    label: 'SiliconFlow',
    kind: 'openai_compat',
    baseUrl: 'https://api.siliconflow.cn/v1',
    envVarName: 'SILICONFLOW_API_KEY',
  },
  {
    id: 'xai',
    label: 'xAI',
    kind: 'openai_compat',
    baseUrl: 'https://api.x.ai/v1',
    envVarName: 'XAI_API_KEY',
  },
  {
    id: 'groq',
    label: 'Groq',
    kind: 'openai_compat',
    baseUrl: 'https://api.groq.com/openai/v1',
    envVarName: 'GROQ_API_KEY',
  },
  {
    id: 'typesafe',
    label: 'TypeSafe',
    kind: 'typesafe',
    baseUrl: null,
    envVarName: 'TYPESAFE_API_KEY',
  },
  {
    id: 'tavily',
    label: SEARCH_SERVICES.tavily.label,
    kind: 'tavily',
    baseUrl: null,
    envVarName: 'TAVILY_API_KEY',
  },
  {
    id: 'exa',
    label: SEARCH_SERVICES.exa.label,
    kind: 'exa',
    baseUrl: null,
    envVarName: 'EXA_API_KEY',
  },
  {
    id: 'firecrawl',
    label: SEARCH_SERVICES.firecrawl.label,
    kind: 'firecrawl',
    baseUrl: null,
    envVarName: 'FIRECRAWL_API_KEY',
  },
  {
    id: 'searxng',
    label: SEARCH_SERVICES.searxng.label,
    kind: 'searxng',
    baseUrl: null,
    envVarName: null,
  },
];

/** `base` itself, or with the first number from 2 up that makes it unlike every taken name. */
export function unusedName(base: string, taken: Iterable<string>, separator = ' '): string {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  let n = 2;
  while (used.has(`${base}${separator}${n}`)) n += 1;
  return `${base}${separator}${n}`;
}
