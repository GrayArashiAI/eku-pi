import { describe, expect, it } from 'vitest';
import { attachmentName } from './client.js';

describe('attachmentName', () => {
  it('reads the UTF-8 name the export routes write', () => {
    const header = `attachment; filename="persona.json"; filename*=UTF-8''${encodeURIComponent('艾可 (测试).json').replace(/[()]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`;
    expect(attachmentName(header, 'persona.json')).toBe('艾可 (测试).json');
  });

  it('falls back without a UTF-8 name', () => {
    expect(attachmentName('attachment; filename="sticker-pack.zip"', 'sticker-pack.zip')).toBe(
      'sticker-pack.zip',
    );
    expect(attachmentName(null, 'persona.json')).toBe('persona.json');
  });
});
