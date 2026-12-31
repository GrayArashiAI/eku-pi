import { describe, expect, it } from 'vitest';
import type { FileItem } from './places.js';
import { canTransfer, type Transfer } from './transfer.js';

const itemOf = (path: string): FileItem => ({
  path,
  name: path.slice(path.lastIndexOf('/') + 1),
  isDirectory: !path.includes('.'),
  byteLength: null,
  modifiedAt: null,
});

describe('what can go into a folder', () => {
  const can = (action: Transfer, paths: string[], way: string[], place = 'shared') =>
    canTransfer({ action, items: paths.map(itemOf), from: 'shared', to: { place, way } });

  it('is not the folder itself or one around it', () => {
    expect(can('move', ['图'], ['图'])).toBe(false);
    expect(can('copy', ['a.png', '图'], ['图', '旧'])).toBe(false);
    expect(can('move', ['图'], ['图2'])).toBe(true);
    expect(can('copy', ['图'], ['图'], 'ent_1')).toBe(true);
  });

  it('is nothing that would only stay where it is', () => {
    expect(can('move', ['图/a.png', '图/b.png'], ['图'])).toBe(false);
    expect(can('move', ['a.png'], [])).toBe(false);
    expect(can('copy', ['a.png'], [])).toBe(true);
    expect(can('move', ['图/a.png', 'b.png'], ['图'])).toBe(true);
    expect(can('move', ['a.png'], [], 'ent_1')).toBe(true);
  });
});
