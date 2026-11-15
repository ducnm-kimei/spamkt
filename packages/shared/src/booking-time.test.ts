// S4-04a; brief §8/§9; Q-44 (a): local date/time <-> UTC helpers, zone passed as a parameter.
import { describe, expect, it } from 'vitest';
import {
  localDateTimeToUtcMs,
  localDayUtcRange,
  parseHm,
  utcMonthKey,
  utcMsToLocal,
} from './booking-time.ts';

const HCM = 'Asia/Ho_Chi_Minh';
const NY = 'America/New_York';
const HOUR = 3_600_000;

describe('parseHm', () => {
  it.each([
    ['08:30', 510],
    ['00:00', 0],
    ['23:59', 1439],
  ])('%s -> %i', (text, minutes) => {
    expect(parseHm(text)).toBe(minutes);
  });
  it.each(['24:00', '8:30', '08:60', '', 'ab:cd', '08:30:00'])('%j throws RangeError', (text) => {
    expect(() => parseHm(text)).toThrow(RangeError);
  });
});

describe('Ho Chi Minh', () => {
  it('2026-12-01 00:30 is 2026-11-30T17:30Z; UTC month differs from the local month', () => {
    const ms = localDateTimeToUtcMs('2026-12-01', 30, HCM);
    expect(ms).toBe(Date.UTC(2026, 10, 30, 17, 30));
    expect(utcMonthKey(ms)).toBe('2026-11');
    expect(utcMsToLocal(ms, HCM)).toEqual({ date: '2026-12-01', minutes: 30, isoWeekday: 2 });
  });
  it('2027-01-01 00:00 is 2026-12-31T17:00Z (year change)', () => {
    expect(localDateTimeToUtcMs('2027-01-01', 0, HCM)).toBe(Date.UTC(2026, 11, 31, 17, 0));
  });
  it('2026-11-30T17:00Z is local 2026-12-01 00:00 (boundary)', () => {
    expect(utcMsToLocal(Date.UTC(2026, 10, 30, 17, 0), HCM)).toMatchObject({
      date: '2026-12-01',
      minutes: 0,
    });
    expect(utcMsToLocal(Date.UTC(2026, 10, 30, 16, 59), HCM)).toMatchObject({
      date: '2026-11-30',
      minutes: 23 * 60 + 59,
    });
  });
  it('defaults to the display time zone', () => {
    expect(localDateTimeToUtcMs('2026-12-01', 30)).toBe(Date.UTC(2026, 10, 30, 17, 30));
    expect(localDayUtcRange('2026-12-01')).toEqual(localDayUtcRange('2026-12-01', HCM));
  });
  it.each(['2026-11-15', '2026-12-31', '2027-02-28'])('round trip on %s', (date) => {
    for (let m = 0; m < 1440; m += 15) {
      expect(utcMsToLocal(localDateTimeToUtcMs(date, m, HCM), HCM)).toMatchObject({
        date,
        minutes: m,
      });
    }
  });
  it('local day range is half-open and 24h long', () => {
    const [start, end] = localDayUtcRange('2026-12-01', HCM);
    expect(start).toBe(Date.UTC(2026, 10, 30, 17, 0));
    expect(end - start).toBe(24 * HOUR);
    expect(utcMsToLocal(end, HCM).date).toBe('2026-12-02');
  });
  it('iso weekday: Monday 1, Sunday 7', () => {
    expect(utcMsToLocal(localDateTimeToUtcMs('2026-11-16', 600, HCM), HCM).isoWeekday).toBe(1);
    expect(utcMsToLocal(localDateTimeToUtcMs('2026-11-22', 600, HCM), HCM).isoWeekday).toBe(7);
  });
  it.each(['2026-02-30', '2026-13-01', '2026-1-01', 'x', ''])('bad date %j throws', (date) => {
    expect(() => localDateTimeToUtcMs(date, 0, HCM)).toThrow(RangeError);
    expect(() => localDayUtcRange(date, HCM)).toThrow(RangeError);
  });
  it.each([-1, 1440, 1.5, Number.NaN])('bad minutes %j throws', (minutes) => {
    expect(() => localDateTimeToUtcMs('2026-12-01', minutes, HCM)).toThrow(RangeError);
  });
  it('bad time stamp or zone throws', () => {
    expect(() => utcMsToLocal(Number.NaN, HCM)).toThrow(RangeError);
    expect(() => utcMsToLocal(0, 'Not/AZone')).toThrow(RangeError);
  });
});

describe('utcMonthKey', () => {
  it('uses the UTC month', () => {
    expect(utcMonthKey(Date.UTC(2026, 11, 31, 23, 59))).toBe('2026-12');
    expect(utcMonthKey(Date.UTC(2027, 0, 1, 0, 0))).toBe('2027-01');
  });
});

describe('a zone with DST (America/New_York) proves no fixed +7 offset', () => {
  it('2026-03-08 is 23h long', () => {
    const [start, end] = localDayUtcRange('2026-03-08', NY);
    expect(end - start).toBe(23 * HOUR);
    expect(start).toBe(Date.UTC(2026, 2, 8, 5, 0));
  });
  it('2026-11-01 is 25h long', () => {
    const [start, end] = localDayUtcRange('2026-11-01', NY);
    expect(end - start).toBe(25 * HOUR);
    expect(start).toBe(Date.UTC(2026, 10, 1, 4, 0));
  });
  it('offset differs between winter and summer', () => {
    expect(localDateTimeToUtcMs('2026-01-15', 720, NY)).toBe(Date.UTC(2026, 0, 15, 17, 0));
    expect(localDateTimeToUtcMs('2026-07-15', 720, NY)).toBe(Date.UTC(2026, 6, 15, 16, 0));
  });
  it('round trips on an ordinary day', () => {
    for (let m = 0; m < 1440; m += 15) {
      expect(utcMsToLocal(localDateTimeToUtcMs('2026-07-15', m, NY), NY)).toMatchObject({
        date: '2026-07-15',
        minutes: m,
      });
    }
  });
});
