import { describe, expect, it } from 'vitest';
import { findPage, hashOf, routeFromHash } from './nav.js';

describe('routeFromHash', () => {
  it('reads the page', () => {
    expect(routeFromHash('#/turns')).toEqual({ page: 'turns' });
    expect(routeFromHash('#/model-groups')).toEqual({ page: 'model-groups' });
    expect(routeFromHash('#settings')).toEqual({ page: 'settings' });
  });

  it('reads what the page opens with, and hashOf writes it back', () => {
    const route = routeFromHash('#/turns/trn_1');
    expect(route).toEqual({ page: 'turns', target: 'trn_1' });
    expect(hashOf(route)).toBe('#/turns/trn_1');
    const message = routeFromHash('#/turns/trn_1/m58');
    expect(message).toEqual({ page: 'turns', target: 'trn_1/m58' });
    expect(hashOf(message)).toBe('#/turns/trn_1/m58');
    expect(hashOf({ page: 'turns' })).toBe('#/turns');
  });

  it('leaves the encoded names of folders as they are', () => {
    const hash = '#/files/shared/%E7%B4%A0%E6%9D%90/50%25';
    const route = routeFromHash(hash);
    expect(route).toEqual({ page: 'files', target: 'shared/%E7%B4%A0%E6%9D%90/50%25' });
    expect(hashOf(route)).toBe(hash);
  });

  it('falls back to the overview, which has no address of its own', () => {
    expect(routeFromHash('')).toEqual({ page: 'overview' });
    expect(routeFromHash('#/nothing-here')).toEqual({ page: 'overview' });
    expect(hashOf({ page: 'overview' })).toBe('');
  });
});

describe('findPage', () => {
  it('names the section of a page inside one', () => {
    expect(findPage('stickers').section?.id).toBe('chat');
    expect(findPage('files')).toMatchObject({
      page: { label: '文件管理' },
      section: { id: 'chat' },
    });
    expect(findPage('alerts').section).toBeUndefined();
  });
});
