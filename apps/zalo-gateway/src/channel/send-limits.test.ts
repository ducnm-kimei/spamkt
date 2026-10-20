import { describe, expect, it } from 'vitest';
import {
  createSendWindows,
  DEFAULT_SEND_LIMITS,
  resolveSendLimits,
  type QuotaSnapshot,
} from './send-limits.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 9, 20, 2, 0, 0);

const windows = (overrides = {}, initial?: QuotaSnapshot, at0 = START) =>
  createSendWindows(resolveSendLimits(overrides), initial, at0);

describe('resolveSendLimits: limits can only be valid, never off', () => {
  it('ships defaults no looser than ADR 0001 (Q-01 still open)', () => {
    expect(DEFAULT_SEND_LIMITS).toMatchObject({
      sendsPerHour: 20,
      lookupsPerHour: 10,
      minGapMs: 5_000,
    });
    expect(DEFAULT_SEND_LIMITS.sendsPerDay).toBeLessThanOrEqual(20 * 24);
    expect(Object.isFrozen(DEFAULT_SEND_LIMITS)).toBe(true);
    expect(resolveSendLimits()).toEqual(DEFAULT_SEND_LIMITS);
  });

  it.each([
    { sendsPerHour: 0 },
    { sendsPerDay: Number.NaN },
    { lookupsPerHour: -1 },
    { sendsPerHour: Number.POSITIVE_INFINITY },
    { minGapMs: 0 },
    { sendTimeoutMs: 0 },
    { jitterMs: 1.5 },
    { jitterMs: -1 },
    { maxWaitMs: -1 },
    { maxWaitMs: 0 },
  ])('refuses %o', (limits) => {
    expect(() => resolveSendLimits(limits)).toThrow(RangeError);
  });

  it.each([{ maxWaitMs: 3_000 }, { maxWaitMs: 9_999 }, { minGapMs: 50_000, jitterMs: 10_001 }])(
    'refuses a maxWaitMs shorter than one gap plus jitter (%o)',
    (limits) => {
      expect(() => resolveSendLimits(limits)).toThrow(/maxWaitMs/);
    },
  );

  it('keeps the default for an undefined override and allows zero jitter', () => {
    expect(resolveSendLimits({ sendsPerHour: undefined, jitterMs: 0, maxWaitMs: 5_000 })).toEqual({
      ...DEFAULT_SEND_LIMITS,
      jitterMs: 0,
      maxWaitMs: 5_000,
    });
    expect(resolveSendLimits({ maxWaitMs: 10_000 }).maxWaitMs).toBe(10_000);
  });
});

describe('createSendWindows', () => {
  it('lets the first call start at once and spaces the next by minGap + jitter', () => {
    const w = windows();
    expect(w.earliest('send', START)).toBe(START);
    w.record('send', START);
    w.ended(START + 1_000, 0.5);
    expect(w.earliest('send', START + 1_000)).toBe(START + 1_000 + 5_000 + 2_500);
    expect(w.earliest('lookup', START + 1_000)).toBe(START + 1_000 + 5_000 + 2_500);
  });

  it('holds the 21st send of the hour until the oldest start leaves the window', () => {
    const w = windows({ minGapMs: 1, jitterMs: 0 });
    for (let i = 0; i < 20; i++) w.record('send', START + i * 1_000);
    w.ended(START + 19_500, 0);
    expect(w.earliest('send', START + 20_000)).toBe(START + HOUR);
    // Lookups have their own window and only share the gap.
    expect(w.earliest('lookup', START + 20_000)).toBe(START + 20_000);
  });

  it('enforces the day ceiling across hours', () => {
    const w = windows({ sendsPerHour: 1_000, sendsPerDay: 3, minGapMs: 1, jitterMs: 0 });
    for (const h of [0, 5, 10]) w.record('send', START + h * HOUR);
    expect(w.earliest('send', START + 11 * HOUR)).toBe(START + DAY);
  });

  it('allows 10 lookups an hour', () => {
    const w = windows();
    for (let i = 0; i < 10; i++) w.record('lookup', START + i);
    expect(w.earliest('lookup', START + 10)).toBe(START + HOUR);
    expect(w.earliest('send', START + 10)).toBe(START + 10);
  });

  it('restores, sorts and prunes a snapshot', () => {
    const old = START - 25 * HOUR;
    const sends = [START - 10, START - 30, old];
    const w = windows({}, { sends, lookups: [START - 2 * HOUR, START - 20] });
    expect(w.snapshot(START)).toEqual({ sends: [START - 30, START - 10], lookups: [START - 20] });
    w.record('send', START - 20);
    expect(w.snapshot(START).sends).toEqual([START - 30, START - 20, START - 10]);
  });

  it('counts a restored time from the future as now (clock stepped back)', () => {
    const sends = Array.from({ length: 20 }, () => START + HOUR);
    const w = windows({}, { sends, lookups: [] });
    expect(w.snapshot(START).sends).toEqual(Array.from({ length: 20 }, () => START));
    expect(w.earliest('send', START)).toBe(START + HOUR);
  });

  it('refuses a snapshot with a non-integer time', () => {
    expect(() => windows({}, { sends: [START, Number.NaN], lookups: [] })).toThrow(RangeError);
    expect(() => windows({}, { sends: [], lookups: [1.5] })).toThrow(RangeError);
  });

  it('after a restart, counts the gap from the restart when the last call may have just ended', () => {
    // Started 1 s before the restart: it may have run until the restart itself.
    expect(windows({}, { sends: [START - 1_000], lookups: [] }).earliest('send', START)).toBe(
      START + 5_000,
    );
    // Started 40 s before: it ended within its 30 s timeout, so the gap runs from there.
    const long = windows({}, { sends: [], lookups: [START - 40_000] });
    expect(long.earliest('send', START)).toBe(START);
    const recent = windows({}, { sends: [], lookups: [START - 32_000] });
    expect(recent.earliest('send', START)).toBe(START - 32_000 + 30_000 + 5_000);
  });

  it('handles a very large snapshot without spreading it into Math.max', () => {
    const sends = Array.from({ length: 200_000 }, (_, i) => START - DAY + 1 + (i % 1_000));
    const w = windows({ sendsPerDay: 1_000_000, sendsPerHour: 1_000_000 }, { sends, lookups: [] });
    expect(w.earliest('send', START)).toBe(START);
  });
});
