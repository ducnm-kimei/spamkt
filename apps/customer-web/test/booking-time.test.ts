import { describe, expect, it } from 'vitest';
import {
  clockAnnouncement,
  dayLabel,
  dayStrip,
  formatClock,
  holdRemainingMs,
  isHoldExpired,
  vnDate,
  vnTime,
} from '../lib/booking/time';

const NOW = Date.parse('2026-12-10T00:00:00Z');

describe('hold clock', () => {
  it('formats the remaining time as m:ss', () => {
    expect(formatClock(15 * 60_000)).toBe('15:00');
    expect(formatClock(1)).toBe('0:01');
    expect(formatClock(0)).toBe('0:00');
    expect(formatClock(-5)).toBe('0:00');
  });
  it('counts now, the past and an unreadable date as expired', () => {
    expect(isHoldExpired(new Date(NOW).toISOString(), NOW)).toBe(true);
    expect(isHoldExpired(new Date(NOW - 1000).toISOString(), NOW)).toBe(true);
    expect(isHoldExpired('nope', NOW)).toBe(true);
    expect(holdRemainingMs('nope', NOW)).toBe(0);
    expect(isHoldExpired(new Date(NOW + 1).toISOString(), NOW)).toBe(false);
  });
  it('announces once at one minute and at zero', () => {
    expect(clockAnnouncement(61_000, 59_000)).toBe('oneMinute');
    expect(clockAnnouncement(1000, 0)).toBe('expired');
    expect(clockAnnouncement(5000, 4000)).toBeNull();
  });
});

describe('Vietnam dates', () => {
  it('reads the date and time in Asia/Ho_Chi_Minh', () => {
    expect(vnDate('2026-12-09T17:30:00Z')).toBe('2026-12-10');
    expect(vnTime('2026-12-10T07:30:00Z')).toBe('14:30');
  });
  it('builds a strip across a year end', () => {
    const strip = dayStrip(Date.parse('2026-12-31T03:00:00Z'), 3);
    expect(strip).toEqual(['2026-12-31', '2027-01-01', '2027-01-02']);
  });
  it('labels the weekday', () => {
    expect(dayLabel('2026-12-13')).toEqual({ weekday: 'CN', day: '13', month: '12' });
    expect(dayLabel('2026-12-14').weekday).toBe('T2');
  });
});
