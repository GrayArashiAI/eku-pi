import { describe, expect, it } from 'vitest';
import {
  createBody,
  newServiceDraft,
  renameNewService,
  SERVICE_CHOICES,
  updateBody,
} from './service-draft.js';

describe('newServiceDraft', () => {
  it('fills in what is known about the chosen service', () => {
    expect(newServiceDraft('deepseek', [])).toMatchObject({
      kind: 'openai_compat',
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com',
      secretSource: 'env',
      envVarName: 'DEEPSEEK_API_KEY',
    });
    expect(createBody(newServiceDraft('opencode-go', []))).toMatchObject({
      sessionHeader: 'x-opencode-session',
      extraHeaders: { 'User-Agent': 'Eku-pi' },
    });
    expect(newServiceDraft('searxng', [])).toMatchObject({ secretSource: 'none', envVarName: '' });
    expect(createBody(newServiceDraft('typesafe', []))).toEqual({
      name: 'TypeSafe',
      kind: 'typesafe',
      extraHeaders: {},
      secretSource: 'env',
      envVarName: 'TYPESAFE_API_KEY',
    });
  });

  it('numbers a second service of the same kind', () => {
    const draft = newServiceDraft('google', [
      { name: 'Google Gemini', envVarName: 'GEMINI_API_KEY' },
    ]);
    expect(draft).toMatchObject({ name: 'Google Gemini 2', envVarName: 'GEMINI_API_KEY_2' });
  });

  it('leaves an unknown service blank', () => {
    expect(newServiceDraft('other', [])).toMatchObject({ kind: 'openai_compat', name: '' });
  });

  it('offers every choice once', () => {
    const ids = SERVICE_CHOICES.map((c) => c.value);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('renameNewService', () => {
  it('derives the variable from the name until one is entered', () => {
    let draft = renameNewService(newServiceDraft('other', []), 'My Proxy 2');
    expect(draft.envVarName).toBe('MY_PROXY_2_API_KEY');
    draft = renameNewService(draft, '我的代理');
    expect(draft.envVarName).toBe('');
    draft = renameNewService({ ...draft, envVarName: 'PROXY_KEY' }, 'Other');
    expect(draft.envVarName).toBe('PROXY_KEY');
  });

  it("keeps a preset's variable", () => {
    const draft = renameNewService(newServiceDraft('google', []), 'Gemini 备用');
    expect(draft.envVarName).toBe('GEMINI_API_KEY');
  });
});

describe('request bodies', () => {
  it('sends only the fields the form shows', () => {
    expect(createBody(newServiceDraft('exa', []))).toEqual({
      name: 'Exa',
      kind: 'exa',
      extraHeaders: {},
      secretSource: 'env',
      envVarName: 'EXA_API_KEY',
    });
  });

  it('sends a key only when one was typed', () => {
    const draft = { ...newServiceDraft('exa', []), secretSource: 'inline' as const };
    expect(updateBody(draft)).toEqual({ name: 'Exa', secretSource: 'inline' });
    expect(updateBody({ ...draft, secret: ' k' })).toMatchObject({ secret: ' k' });
  });
});
