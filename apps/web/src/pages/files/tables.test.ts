import { describe, expect, it } from 'vitest';
import { parseRows } from './tables.js';

const rows = (text: string, separator = ',') => parseRows(text, separator, 100).rows;

describe('parseRows', () => {
  it('reads values and empty ones, whatever ends the lines', () => {
    expect(rows('a,b\r\n1,\r\n,2\r\n')).toEqual([
      ['a', 'b'],
      ['1', ''],
      ['', '2'],
    ]);
    expect(rows('a\tb,c', '\t')).toEqual([['a', 'b,c']]);
    expect(rows('')).toEqual([]);
  });

  it('takes separators, line ends and quotes inside quotes', () => {
    expect(rows('"a,b","say ""hi""","two\nlines"\n1,2,3')).toEqual([
      ['a,b', 'say "hi"', 'two\nlines'],
      ['1', '2', '3'],
    ]);
    expect(rows('5" pipe,x')).toEqual([['5" pipe', 'x']]);
  });

  it('stops at the limit and says whether there is more', () => {
    expect(parseRows('a\nb\nc', ',', 2)).toEqual({ rows: [['a'], ['b']], more: true });
    expect(parseRows('a\nb\n', ',', 2)).toEqual({ rows: [['a'], ['b']], more: false });
  });
});
