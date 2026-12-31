import { describe, expect, it } from 'vitest';
import {
  isWithin,
  itemsIn,
  linkedFile,
  stemLength,
  targetOf,
  type Where,
  whereFrom,
} from './places.js';

describe('the address of a folder', () => {
  it('opens the shared area when it names nothing', () => {
    expect(whereFrom(undefined)).toEqual({ place: 'shared', way: [] });
  });

  it('keeps every name, whatever is in it', () => {
    const where: Where = {
      place: 'ent_0123456789abcdef',
      way: ['素材 2026', '50%', 'a?b#c', '%E7%B4%A0'],
    };
    const target = targetOf(where);
    expect(target).not.toMatch(/[ ?#]/);
    expect(whereFrom(target)).toEqual(where);
  });

  it('takes a name that was typed by hand', () => {
    expect(whereFrom('shared/素材//50%/')).toEqual({ place: 'shared', way: ['素材', '50%'] });
  });
});

describe('itemsIn', () => {
  it('gives every entry its path', () => {
    const entry = { name: 'a.png', isDirectory: false, byteLength: 1, modifiedAt: 2 };
    expect(itemsIn([], [entry])).toEqual([{ ...entry, path: 'a.png' }]);
    expect(itemsIn(['b', 'c'], [entry])).toEqual([{ ...entry, path: 'b/c/a.png' }]);
  });
});

describe('stemLength', () => {
  it('leaves the ending of a file alone', () => {
    const length = (name: string, isDirectory = false) => stemLength({ name, isDirectory });
    expect(length('photo.png')).toBe(5);
    expect(length('notes')).toBe(5);
    expect(length('.gitignore')).toBe(10);
    expect(length('v1.2', true)).toBe(4);
  });
});

describe('isWithin', () => {
  it('tells a folder in the item from one that only starts like it', () => {
    expect(isWithin('a', { path: 'a' })).toBe(true);
    expect(isWithin('a/b/c', { path: 'a' })).toBe(true);
    expect(isWithin('ab', { path: 'a' })).toBe(false);
    expect(isWithin('', { path: 'a' })).toBe(false);
  });
});

describe('linkedFile', () => {
  const chat = 'ent_0123456789abcdef';
  const from = { place: chat, path: 'notes/trip/day.md' };

  it('goes from the folder of the file', () => {
    expect(linkedFile(from, 'a.png')).toEqual({ place: chat, path: 'notes/trip/a.png' });
    expect(linkedFile(from, './%E7%8C%AB.png?x#y')).toEqual({
      place: chat,
      path: 'notes/trip/猫.png',
    });
    expect(linkedFile(from, '../../top.png')).toEqual({ place: chat, path: 'top.png' });
  });

  it('goes from the top of the place, or of the shared area, as the character writes it', () => {
    expect(linkedFile(from, '/pics/a.png')).toEqual({ place: chat, path: 'pics/a.png' });
    expect(linkedFile(from, '/shared/a.png')).toEqual({ place: 'shared', path: 'a.png' });
  });

  it('leaves everything else alone', () => {
    for (const href of [
      'https://example.com/a.png',
      '//example.com/a',
      'mailto:a@b.c',
      '#top',
      '',
    ]) {
      expect(linkedFile(from, href)).toBeNull();
    }
    expect(linkedFile(from, '../../../a.png')).toBeNull();
  });
});
