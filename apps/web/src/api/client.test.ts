import { describe, expect, it } from 'vitest';
import { attachmentName, readError } from './client.js';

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

describe('readError', () => {
  it('takes the message from the server', () => {
    expect(readError(413, JSON.stringify({ error: '文件不能超过 300 MB' })).message).toBe(
      '文件不能超过 300 MB',
    );
    const refused = readError(
      400,
      JSON.stringify({ error: '参数不对', issues: [{ path: 'name', message: '不能为空' }] }),
    );
    expect(refused.status).toBe(400);
    expect(refused.message).toBe('参数不对：不能为空');
  });

  it('names the proxy that refused a request for its size', () => {
    expect(readError(413, '<html>413 Request Entity Too Large</html>').message).toContain(
      '反向代理',
    );
    expect(readError(502, '<html>Bad Gateway</html>').message).toBe('请求失败 (502)');
  });
});
