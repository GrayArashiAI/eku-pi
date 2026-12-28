import {
  type ModelRole,
  modelCategorySchema,
  modelFitsRole,
  providerKindSchema,
  searchModelId,
} from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import type { DatabaseHandle } from '../db/database.js';
import { ChatDescribeTransport } from '../media/describe/chat-transport.js';
import { GeminiDescribeTransport } from '../media/describe/gemini-transport.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import { RealClock } from '../util/clock.js';
import { decisionTransports } from './decision/transports.js';
import type { StepMatch } from './role-steps.js';
import { DeepseekSearchTransport } from './search/deepseek.js';
import { ExaSearchTransport } from './search/exa.js';
import { FirecrawlSearchTransport } from './search/firecrawl.js';
import { SearxngSearchTransport } from './search/searxng.js';
import { TavilySearchTransport } from './search/tavily.js';
import { GoogleTranscribeTransport } from './transcribe/google.js';
import { OpenaiTranscribeTransport } from './transcribe/openai.js';

const noFetch = () => Promise.reject(new Error('no request in this test'));
const opts = { fetch: noFetch, settings: {} as AppSettingsService };
const chatOpts = { handle: {} as DatabaseHandle, clock: new RealClock() };

const TRANSPORTS: Array<[ModelRole, Array<{ accepts(step: StepMatch): boolean }>]> = [
  ['decision', decisionTransports(opts)],
  ['media_describe', [new GeminiDescribeTransport(opts), new ChatDescribeTransport(chatOpts)]],
  [
    'web_search',
    [
      new TavilySearchTransport(opts),
      new ExaSearchTransport(opts),
      new FirecrawlSearchTransport(opts),
      new DeepseekSearchTransport(opts),
      new SearxngSearchTransport(opts),
    ],
  ],
  ['transcribe', [new GoogleTranscribeTransport(opts), new OpenaiTranscribeTransport(opts)]],
];

const SEARCH_IDS = providerKindSchema.options.flatMap((kind) => searchModelId(kind) ?? []);

/** Every service kind with every category a model of that name can have. */
const STEPS: StepMatch[] = providerKindSchema.options.flatMap((providerKind) =>
  ['some-model', 'other-search', ...SEARCH_IDS].flatMap((modelId) =>
    modelCategorySchema.options
      .filter((category) => (category === 'search') === (modelId !== 'some-model'))
      .map((category) => ({ providerKind, category, modelId })),
  ),
);

describe('modelFitsRole', () => {
  // The panel offers what modelFitsRole accepts, so it has to match what the roles can run.
  it.each(TRANSPORTS)('accepts for %s what its transports accept', (role, transports) => {
    const accepted = STEPS.filter((s) => transports.some((t) => t.accepts(s)));
    expect(accepted.length).toBeGreaterThan(0);
    expect(
      STEPS.filter((s) => modelFitsRole(role, s.providerKind, { ...s, visionMode: 'on_demand' })),
    ).toEqual(accepted);
  });

  it('needs a model that sees for describing pictures', () => {
    const model = { modelId: 'gemini', category: 'llm' } as const;
    expect(modelFitsRole('media_describe', 'google', { ...model, visionMode: 'disabled' })).toBe(
      false,
    );
  });

  it('takes chat models only for the roles that write text', () => {
    for (const role of ['main', 'memory_extract', 'memory_recall', 'compaction_summary'] as const) {
      expect(
        modelCategorySchema.options.filter((category) =>
          modelFitsRole(role, 'openai_compat', { modelId: 'm', category, visionMode: 'disabled' }),
        ),
      ).toEqual(['llm']);
    }
  });
});
