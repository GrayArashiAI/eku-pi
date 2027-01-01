import { DEFAULT_MODEL_GROUP_OPTIONS } from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import type { ProviderModelRow, ProviderRow } from '../../api/responses.js';
import {
  mainStandsIn,
  modelAfterProviderChange,
  nextRoleStep,
  optionNotes,
  parseTemperature,
  roleModels,
  roleProviders,
  savedRoleModes,
  stepProblem,
  takesThinkingLevel,
  withModel,
} from './model-group-view.js';

function provider(
  id: string,
  kind: ProviderRow['kind'],
  models: Array<Partial<ProviderModelRow> & Pick<ProviderModelRow, 'modelId' | 'category'>>,
  over: Partial<ProviderRow> = {},
): ProviderRow {
  return {
    id,
    name: id,
    kind,
    baseUrl: null,
    modelsUrl: null,
    extraHeaders: {},
    sessionHeader: null,
    secretSource: 'env',
    envVarName: 'KEY',
    envConfigured: true,
    secretMask: '',
    enabled: true,
    ...over,
    models: models.map((m) => ({
      id: `${id}/${m.modelId}`,
      displayName: m.modelId,
      visionMode: 'disabled',
      supportsThinking: false,
      contextWindow: 128_000,
      maxOutputTokens: 8192,
      cacheTtlSec: 300,
      toolTerminationClosure: false,
      compactionPolicy: null,
      effectiveCompactionPolicy: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
      pricing: {},
      listedPricing: {},
      idleCompactRatio: 0,
      deprecatedAt: null,
      ...m,
    })),
  };
}

const openai = provider('open', 'openai_compat', [
  { modelId: 'z-chat', category: 'llm' },
  { modelId: 'a-chat', category: 'llm', visionMode: 'on_demand' },
  { modelId: 'jev-1.16', category: 'decision' },
  { modelId: 'embedding', category: 'other' },
  { modelId: 'old-chat', category: 'llm', deprecatedAt: 1 },
]);
const google = provider('google', 'google', [
  { modelId: 'gemini-text', category: 'llm' },
  { modelId: 'gemini-eyes', category: 'llm', visionMode: 'on_demand' },
  { modelId: 'gemini-decision-2', category: 'decision' },
]);
const paid = provider('paid', 'google', [
  { modelId: 'another-decision', category: 'decision' },
  { modelId: 'gemini-decision-2', category: 'decision' },
]);
const tavily = provider('tavily', 'tavily', [
  { modelId: 'tavily-search', category: 'search' },
  { modelId: 'other-search', category: 'search' },
]);
const exa = provider('exa', 'exa', [{ modelId: 'exa-search', category: 'search' }]);
const all = [openai, google, paid, tavily, exa];

const ids = (models: ProviderModelRow[]) => models.map((m) => m.modelId);
const names = (providers: ProviderRow[]) => providers.map((p) => p.id);

describe('the choices of a role', () => {
  it('offers only models the role can use, by ID', () => {
    expect(ids(roleModels('main', openai))).toEqual(['a-chat', 'z-chat']);
    expect(ids(roleModels('decision', openai))).toEqual(['jev-1.16']);
    expect(ids(roleModels('media_describe', google))).toEqual(['gemini-eyes', 'gemini-text']);
    expect(ids(roleModels('web_search', tavily))).toEqual(['tavily-search']);
  });

  it('offers only enabled services with a model for the role', () => {
    expect(names(roleProviders('main', all))).toEqual(['open', 'google']);
    expect(names(roleProviders('decision', all))).toEqual(['open', 'google', 'paid']);
    expect(names(roleProviders('media_describe', all))).toEqual(['open', 'google']);
    expect(names(roleProviders('web_search', all))).toEqual(['tavily', 'exa']);
    expect(roleProviders('transcribe', all)).toEqual([]);
    expect(roleProviders('main', [{ ...openai, enabled: false }])).toEqual([]);
  });

  it('adds a step on a service the role does not use up, with its model when it has only one', () => {
    const first = { providerId: 'tavily', modelId: 'tavily-search' };
    const second = { providerId: 'exa', modelId: 'exa-search' };
    expect(nextRoleStep('web_search', all, [])).toEqual(first);
    expect(nextRoleStep('web_search', all, [first])).toEqual(second);
    expect(nextRoleStep('web_search', all, [first, second])).toEqual(first);
    expect(nextRoleStep('main', all, [])).toEqual({ providerId: 'open', modelId: '' });
    expect(nextRoleStep('transcribe', all, [])).toBeNull();
  });

  it('fills in no model for pictures that is marked as not seeing them', () => {
    const blind = provider('blind', 'openai_compat', [{ modelId: 'text', category: 'llm' }]);
    const seeing = provider('seeing', 'openai_compat', [
      { modelId: 'eyes', category: 'llm', visionMode: 'on_demand' },
    ]);
    const filled = (p: ProviderRow) => nextRoleStep('media_describe', [p], [])?.modelId;
    expect([filled(blind), filled(seeing)]).toEqual(['', 'eyes']);
    expect(nextRoleStep('main', [blind], [])?.modelId).toBe('text');
  });

  it('keeps the model on a service change when the new service has it', () => {
    expect(modelAfterProviderChange('decision', paid, 'gemini-decision-2')).toBe(
      'gemini-decision-2',
    );
    expect(modelAfterProviderChange('decision', paid, 'jev-1.16')).toBe('');
    expect(modelAfterProviderChange('decision', openai, 'gemini-decision-2')).toBe('jev-1.16');
    expect(modelAfterProviderChange('decision', tavily, 'jev-1.16')).toBe('');
  });
});

describe('stepProblem', () => {
  it.each([
    ['main', 'a-chat', openai, undefined],
    ['main', 'jev-1.16', openai, '模型不能用于这个用途'],
    ['decision', 'a-chat', openai, '模型不能用于这个用途'],
    ['main', 'a-ch', openai, '服务里没有这个模型'],
    ['main', 'old-chat', openai, '模型不可用'],
    ['main', 'a-chat', undefined, '服务已删除'],
    ['main', 'a-chat', { ...openai, enabled: false }, '服务已停用'],
    ['main', 'a-chat', { ...openai, envConfigured: false }, '缺少环境变量'],
  ] as const)('%s with %s', (role, modelId, prov, text) => {
    expect(stepProblem(role, { modelId }, prov)?.text).toBe(text);
  });
});

describe('mainStandsIn', () => {
  const main = (modelId: string) => ({ roles: { main: [{ providerId: 'open', modelId }] } });

  it('needs a main model that fits the role, and for pictures one that sees them', () => {
    expect(mainStandsIn('media_describe', main('a-chat'), all)).toBe(true);
    expect(mainStandsIn('media_describe', main('z-chat'), all)).toBe(false);
    expect(mainStandsIn('compaction_summary', main('z-chat'), all)).toBe(true);
    expect(mainStandsIn('compaction_summary', main('gone'), all)).toBe(false);
    expect(mainStandsIn('compaction_summary', { roles: {} }, all)).toBe(false);
    const off = [{ ...openai, enabled: false }];
    expect(mainStandsIn('media_describe', main('a-chat'), off)).toBe(false);
  });

  it('leaves a role with steps alone', () => {
    const roles = {
      ...main('a-chat').roles,
      media_describe: [{ providerId: 'google', modelId: 'gemini-eyes' }],
    };
    expect(mainStandsIn('media_describe', { roles }, all)).toBe(false);
  });
});

describe('takesThinkingLevel', () => {
  it('is false only for a model known to have no level to set', () => {
    const p = provider('p1', 'openai_compat', [
      { modelId: 'fixed', category: 'llm' },
      { modelId: 'levels', category: 'llm', supportsThinking: true },
    ]);
    const of = (modelId: string) => takesThinkingLevel({ modelId }, p);
    expect([of('fixed'), of('levels'), of('gone'), of('')]).toEqual([false, true, true, true]);
    expect(takesThinkingLevel({ modelId: 'fixed' }, undefined)).toBe(true);
  });
});

describe('savedRoleModes', () => {
  it('lets only a role with more than one step rotate', () => {
    const step = { providerId: 'p', modelId: 'm' };
    expect(
      savedRoleModes(
        { main: [step, step], decision: [step], web_search: [step, step] },
        { main: 'rotate', decision: 'rotate', web_search: 'fallback', transcribe: 'rotate' },
      ),
    ).toEqual({
      main: 'rotate',
      decision: 'fallback',
      web_search: 'fallback',
      transcribe: 'fallback',
    });
  });
});

describe('optionNotes', () => {
  it('names what is not as in a new group, beside the role it is for', () => {
    const step = { providerId: 'p', modelId: 'm' };
    const roles = { main: [step], decision: [step], web_search: [step] };
    expect(optionNotes('main', { roles, options: DEFAULT_MODEL_GROUP_OPTIONS })).toEqual([]);
    const options = {
      thinkingChoiceLevels: ['low', 'high'],
      lookupThinkingFloor: null,
      judgmentImageMode: 'raw_image',
    } as const;
    const changed = { ...options, thinkingChoiceLevels: [...options.thinkingChoiceLevels] };
    expect(optionNotes('main', { roles, options: changed })).toEqual([
      '判断模型选思考深度：low、high',
      '查资料时不提高思考深度',
    ]);
    expect(optionNotes('decision', { roles, options: changed })).toEqual(['判断时看原图']);
    expect(optionNotes('web_search', { roles, options: changed })).toEqual([]);
    // Without a judgment model nothing chooses or raises the depth.
    const silent = { ...roles, decision: [] };
    expect(optionNotes('main', { roles: silent, options: changed })).toEqual([]);
  });
});

describe('temperature', () => {
  it('reads an empty box as unset and refuses what is no temperature', () => {
    expect(['', ' ', '0', ' 1.05 ', '2'].map(parseTemperature)).toEqual([
      undefined,
      undefined,
      0,
      1.05,
      2,
    ]);
    expect(['-0.1', '2.1', '高', '1,1'].map(parseTemperature)).toEqual([null, null, null, null]);
  });

  it('stays with the model when only the service changes', () => {
    const step = { providerId: 'a', modelId: 'm', temperature: 1.1 };
    expect(withModel(step, { providerId: 'b', modelId: 'm' })).toEqual({
      providerId: 'b',
      modelId: 'm',
      temperature: 1.1,
    });
    expect(withModel(step, { providerId: 'a', modelId: 'n' })).toEqual({
      providerId: 'a',
      modelId: 'n',
    });
  });
});
