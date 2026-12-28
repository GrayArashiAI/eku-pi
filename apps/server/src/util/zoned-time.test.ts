import { describe, expect, it } from 'vitest';
import { formatLocalDateTime, parseLocalDateTime, startOfLocalDay } from './zoned-time.js';

const at = (iso: string) => Date.parse(iso);

describe('zoned time', () => {
  it('parses and formats a wall time of a zone without DST', () => {
    expect(parseLocalDateTime('2026-12-20 09:30', 'Asia/Tokyo')).toEqual({
      ok: true,
      at: at('2026-12-20T00:30:00Z'),
    });
    expect(formatLocalDateTime(at('2026-12-20T00:30:59Z'), 'Asia/Tokyo')).toBe('2026-12-20 09:30');
    expect(parseLocalDateTime('2026-12-20 09:30', 'UTC')).toEqual({
      ok: true,
      at: at('2026-12-20T09:30:00Z'),
    });
    // Across the date line and a leap day.
    expect(parseLocalDateTime('2028-02-29 23:59', 'Pacific/Kiritimati')).toEqual({
      ok: true,
      at: at('2028-02-29T09:59:00Z'),
    });
  });

  it('refuses a time a DST gap skips and takes the earlier of a time a fold repeats', () => {
    const ny = 'America/New_York';
    expect(parseLocalDateTime('2026-03-08 02:30', ny)).toEqual({ ok: false, error: 'nonexistent' });
    expect(parseLocalDateTime('2026-03-08 01:59', ny)).toEqual({
      ok: true,
      at: at('2026-03-08T06:59:00Z'),
    });
    expect(parseLocalDateTime('2026-03-08 03:00', ny)).toEqual({
      ok: true,
      at: at('2026-03-08T07:00:00Z'),
    });
    // 01:30 happens in EDT and again an hour later in EST.
    expect(parseLocalDateTime('2026-11-01 01:30', ny)).toEqual({
      ok: true,
      at: at('2026-11-01T05:30:00Z'),
    });
    expect(formatLocalDateTime(at('2026-11-01T06:30:00Z'), ny)).toBe('2026-11-01 01:30');
    // A half-hour shift.
    expect(parseLocalDateTime('2026-10-04 02:15', 'Australia/Lord_Howe')).toEqual({
      ok: false,
      error: 'nonexistent',
    });
  });

  it('round-trips every quarter hour of a DST day', () => {
    const ny = 'America/New_York';
    for (let t = at('2026-11-01T03:00:00Z'); t < at('2026-11-02T06:00:00Z'); t += 15 * 60_000) {
      const text = formatLocalDateTime(t, ny);
      const parsed = parseLocalDateTime(text, ny);
      expect(parsed.ok, text).toBe(true);
      if (parsed.ok) expect(formatLocalDateTime(parsed.at, ny)).toBe(text);
    }
  });

  it('refuses anything but a real date and a 24-hour time in exactly that form', () => {
    for (const text of [
      '2026-02-29 10:00',
      '2026-04-31 10:00',
      '2026-13-01 10:00',
      '2026-00-10 10:00',
      '2026-12-00 10:00',
      '2026-12-20 24:00',
      '2026-12-20 23:60',
      '2026-12-20T10:00',
      '2026-12-20 9:00',
      '2026-12-20 10:00:00',
      ' 2026-12-20 10:00',
      '2026-12-20 10:00\n',
      '2026/12/20 10:00',
      '1000-12-31 10:00',
      '9998-01-01 00:00',
      '',
    ]) {
      expect(parseLocalDateTime(text, 'Asia/Tokyo'), JSON.stringify(text)).toEqual({
        ok: false,
        error: 'format',
      });
    }
    expect(parseLocalDateTime('1001-01-01 00:00', 'Pacific/Kiritimati').ok).toBe(true);
    expect(parseLocalDateTime('1001-01-01 00:00', 'Pacific/Pago_Pago').ok).toBe(true);
    expect(parseLocalDateTime('9997-12-31 23:59', 'Pacific/Kiritimati').ok).toBe(true);
    expect(parseLocalDateTime('9997-12-31 23:59', 'Pacific/Pago_Pago').ok).toBe(true);
  });

  it('finds the start of the local day, also where a DST gap swallows midnight', () => {
    // 09:30 in Tokyo on the 20th; the day began at 15:00Z on the 19th.
    expect(startOfLocalDay(at('2026-12-20T00:30:00Z'), 'Asia/Tokyo')).toBe(
      at('2026-12-19T15:00:00Z'),
    );
    expect(startOfLocalDay(at('2026-12-19T15:00:00Z'), 'Asia/Tokyo')).toBe(
      at('2026-12-19T15:00:00Z'),
    );
    expect(startOfLocalDay(at('2026-12-19T14:59:59Z'), 'Asia/Tokyo')).toBe(
      at('2026-12-18T15:00:00Z'),
    );
    // Santiago skips 2026-09-06 00:00–00:59; that day starts at 01:00 local.
    const santiago = 'America/Santiago';
    expect(parseLocalDateTime('2026-09-06 00:30', santiago)).toEqual({
      ok: false,
      error: 'nonexistent',
    });
    expect(startOfLocalDay(at('2026-09-06T15:00:00Z'), santiago)).toBe(at('2026-09-06T04:00:00Z'));
    expect(formatLocalDateTime(at('2026-09-06T04:00:00Z'), santiago)).toBe('2026-09-06 01:00');
  });
});
