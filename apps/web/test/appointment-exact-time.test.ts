import { describe, expect, it } from 'vitest';
import { formatHHmm, parseExactStart, sameInstant } from '../lib/appointments/exact-time';

const day = '2026-11-15';

describe('exact appointment time', () => {
  it.each([
    ['09:15', '2026-11-15T02:15:00.000Z'],
    ['09:17', '2026-11-15T02:17:00.000Z'],
    ['09:20', '2026-11-15T02:20:00.000Z'],
  ])('parses %s in Vietnam time as %s', (hhmm, iso) => {
    expect(parseExactStart(day, hhmm)).toBe(iso);
  });

  it.each([
    ['00:00', '2026-11-14T17:00:00.000Z'],
    ['23:59', '2026-11-15T16:59:00.000Z'],
  ])('parses day boundaries %s as %s', (hhmm, iso) => {
    expect(parseExactStart(day, hhmm)).toBe(iso);
  });

  it.each([
    [day, ''],
    [day, '9:5'],
    [day, '24:00'],
    [day, '09:17:30'],
    ['2026-02-31', '09:17'],
    ['', '09:17'],
  ])('rejects invalid day %s or time %s', (date, hhmm) => {
    expect(parseExactStart(date, hhmm)).toBeNull();
  });

  it('formats UTC and offset instants as Vietnam HH:mm', () => {
    expect(formatHHmm('2026-11-15T02:17:00.000Z')).toBe('09:17');
    expect(formatHHmm('2026-11-15T14:30:00+07:00')).toBe('14:30');
  });

  it('compares instants and rejects an empty value', () => {
    expect(sameInstant('2026-11-15T02:17:00.000Z', '2026-11-15T09:17:00+07:00')).toBe(true);
    expect(sameInstant('2026-11-15T02:17:00.000Z', '')).toBe(false);
    expect(sameInstant('', '2026-11-15T02:17:00.000Z')).toBe(false);
  });
});
