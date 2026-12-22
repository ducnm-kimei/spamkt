import { ZALO_SEND_LIMITS } from '@spamkt/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  createSendWindows,
  DEFAULT_SEND_LIMITS,
  MAX_RESTORED_STARTS,
  MAX_TIMER_MS,
  parseQuotaSnapshot,
  QuotaRefusedError,
  quotaLists,
  quotaWindowFull,
  resolveSendLimits,
  SendClockError,
  systemClock,
  withReservation,
  type QuotaSnapshot,
  type SendClock,
} from './send-limits.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Wall clock at the test start; the monotonic clock starts at 0 like a fresh process. */
const START = Date.UTC(2026, 9, 20, 2, 0, 0);
/** Default gap with zero jitter. */
const GAP = DEFAULT_SEND_LIMITS.minGapMs;
const JITTER = DEFAULT_SEND_LIMITS.jitterMs;

/** Monotonic `mono` and wall `wall` move together unless a test steps the wall clock alone. */
interface FakeClock {
  mono: number;
  wall: number;
  clock: SendClock;
  tick(ms: number): void;
}

function fakeClock(mono = 0, wall = START): FakeClock {
  const c: FakeClock = {
    mono,
    wall,
    clock: { now: () => c.mono, wall: () => c.wall },
    tick(ms: number) {
      c.mono += ms;
      c.wall += ms;
    },
  };
  return c;
}

const windows = (overrides = {}, initial?: QuotaSnapshot, c = fakeClock(), random = 0) => ({
  w: createSendWindows(resolveSendLimits(overrides), initial, c.clock, random),
  c,
});

/** Starts and ends `n` calls of `kind`, `every` ms apart (end straight after start, no jitter). */
const calls = (
  { w, c }: ReturnType<typeof windows>,
  kind: 'send' | 'bulk' | 'lookup' | 'profile',
  n: number,
  every = 10_000,
) => {
  for (let i = 0; i < n; i++) {
    if (i > 0) c.tick(every);
    w.start(kind);
    w.ended(0);
  }
};

describe('resolveSendLimits: limits can only be valid, never off', () => {
  it('ships the A16 defaults: spacing and lookups, no send ceiling', () => {
    expect(DEFAULT_SEND_LIMITS).toEqual({
      lookupsPerHour: 30,
      profilesPerHour: 20,
      profileGapMs: 600_000,
      minGapMs: 2_000,
      jitterMs: 1_000,
      maxWaitMs: 60_000,
      sendTimeoutMs: 30_000,
    });
    expect(Object.isFrozen(DEFAULT_SEND_LIMITS)).toBe(true);
    expect(resolveSendLimits()).toEqual(DEFAULT_SEND_LIMITS);
  });

  it.each([
    { sendsPerHour: 0 },
    { sendsPerDay: Number.NaN },
    { lookupsPerHour: -1 },
    { profilesPerHour: 0 },
    { sendsPerHour: Number.POSITIVE_INFINITY },
    { minGapMs: 0 },
    { sendTimeoutMs: 0 },
    { jitterMs: 0 },
    { jitterMs: 5_000.5 },
    { jitterMs: -1 },
    { maxWaitMs: -1 },
    { maxWaitMs: 0 },
  ])('refuses %o', (limits) => {
    expect(() => resolveSendLimits(limits)).toThrow(RangeError);
  });

  it.each([
    { lookupsPerHour: 31 },
    { profilesPerHour: 21 },
    { profilesPerHour: 50 },
    { minGapMs: 1_999 },
    { jitterMs: 999 },
    { sendTimeoutMs: 1 },
    { sendTimeoutMs: 29_999 },
    { lookupsPerHour: 1_000_000, minGapMs: 1 },
  ])('refuses %o: an override may only tighten A16', (limits) => {
    expect(() => resolveSendLimits(limits)).toThrow(/only be tightened/);
  });

  it.each([{ sendsPerHour: null }, { minGapMs: null }, { maxWaitMs: null }])(
    'refuses a null override %o instead of keeping the default',
    (limits) => {
      expect(() => resolveSendLimits(limits as never)).toThrow(/must be an integer/);
    },
  );

  it.each([{ sendPerHour: 5 }, { sendsPerHr: 5 }, { maxWait: 1 }])(
    'refuses an unknown key %o instead of keeping the default',
    (limits) => {
      expect(() => resolveSendLimits(limits as never)).toThrow(/unknown send limit/);
    },
  );

  it('accepts tighter values on every side', () => {
    const tight = { sendsPerHour: 2, sendsPerDay: 2, lookupsPerHour: 1, minGapMs: 60_000 };
    expect(
      resolveSendLimits({ ...tight, jitterMs: 9_000, sendTimeoutMs: 31_000, maxWaitMs: 200_000 }),
    ).toMatchObject(tight);
  });

  it.each([{ sendTimeoutMs: 2 ** 31 }, { maxWaitMs: 3_000_000_000 }, { sendTimeoutMs: 1e300 }])(
    'refuses a duration Node would clamp to 1 ms (%o)',
    (limits) => {
      expect(() => resolveSendLimits(limits)).toThrow(RangeError);
    },
  );

  it('accepts durations up to 2^31 - 1 ms', () => {
    const limits = { sendTimeoutMs: MAX_TIMER_MS - 20_000, maxWaitMs: MAX_TIMER_MS };
    expect(resolveSendLimits(limits)).toMatchObject(limits);
  });

  it.each([
    { maxWaitMs: 3_000 },
    { maxWaitMs: 32_999 },
    { sendTimeoutMs: 90_000 },
    { minGapMs: 50_000, jitterMs: 10_001 },
  ])('refuses a maxWaitMs shorter than the first gap after a restart (%o)', (limits) => {
    expect(() => resolveSendLimits(limits)).toThrow(/maxWaitMs/);
  });

  it('keeps the default for an undefined override (no ceiling for an undefined one)', () => {
    const limits = resolveSendLimits({ sendsPerHour: undefined, maxWaitMs: 40_000 });
    expect(limits).toEqual({ ...DEFAULT_SEND_LIMITS, maxWaitMs: 40_000 });
    expect('sendsPerHour' in limits).toBe(false);
  });

  it('names every snapshot list a call counts in (a bulk call is also a send)', () => {
    expect(quotaLists('send')).toEqual(['sends']);
    expect(quotaLists('bulk')).toEqual(['sends', 'bulk']);
    expect(quotaLists('lookup')).toEqual(['lookups']);
    expect(quotaLists('profile')).toEqual(['profiles']);
  });
});

describe('createSendWindows', () => {
  it('lets the first call start at once and spaces the next by minGap + jitter', () => {
    const { w, c } = windows();
    expect(w.wait('send')).toBe(0);
    w.start('send');
    c.tick(1_000);
    w.ended(0.5);
    for (const kind of ['send', 'lookup', 'bulk'] as const) expect(w.wait(kind)).toBe(GAP + 500);
  });

  it('holds the 21st send of the hour under a re-imposed hour ceiling', () => {
    const ctx = windows({ sendsPerHour: 20 });
    calls(ctx, 'send', 20, GAP);
    ctx.c.tick(10_500);
    expect(ctx.w.wait('send')).toBe(HOUR - 19 * GAP - 10_500);
    // Lookups have their own window and only share the gap.
    expect(ctx.w.wait('lookup')).toBe(0);
  });

  it('enforces the day ceiling across hours', () => {
    const ctx = windows({ sendsPerDay: 3 });
    calls(ctx, 'send', 3, 5 * HOUR);
    ctx.c.tick(HOUR);
    expect(ctx.w.wait('send')).toBe(DAY - 11 * HOUR);
  });

  it('allows 30 lookups an hour', () => {
    const ctx = windows();
    calls(ctx, 'lookup', 30, GAP);
    ctx.c.tick(GAP);
    expect(ctx.w.wait('lookup')).toBe(HOUR - 30 * GAP);
    expect(ctx.w.wait('send')).toBe(0);
  });

  describe('a call in flight (no two overlapping calls)', () => {
    it('never answers 0 between start and ended, for any kind', () => {
      const { w, c } = windows();
      w.start('send');
      c.tick(HOUR);
      for (const kind of ['send', 'bulk', 'lookup'] as const) {
        expect(w.wait(kind)).toBeGreaterThanOrEqual(GAP);
      }
      w.ended(0);
      expect(w.wait('lookup')).toBe(GAP);
    });

    it('counts the gap from the first good reading when the end could not be read', () => {
      const c = fakeClock();
      const { w } = windows({}, undefined, c);
      w.start('send');
      c.tick(20_000);
      c.clock.now = () => Number.NaN;
      expect(() => w.ended(0)).not.toThrow();
      expect(() => w.wait('send')).toThrow(RangeError);
      c.clock.now = () => c.mono;
      c.tick(1_000);
      // Conservative: the longest jitter, counted from the reading after the end.
      expect(w.wait('send')).toBe(GAP + JITTER - 1);
    });
  });

  describe('no campaign share (A16)', () => {
    it('refuses a staff send once bulk sends filled a re-imposed ceiling', () => {
      const ctx = windows({ sendsPerHour: 5 });
      calls(ctx, 'bulk', 5, GAP);
      ctx.c.tick(GAP);
      expect(() => ctx.w.start('send')).toThrow(QuotaRefusedError);
      expect(ctx.w.wait('send')).toBe(HOUR - 5 * GAP);
      expect(ctx.w.wait('bulk')).toBe(HOUR - 5 * GAP);
    });

    it('lets bulk use the whole re-imposed ceiling', () => {
      const ctx = windows({ sendsPerHour: 5 });
      expect(() => calls(ctx, 'bulk', 5, GAP)).not.toThrow();
      expect(ctx.w.snapshot().sends).toHaveLength(5);
    });
  });

  describe('monotonic clock: wall-clock steps change nothing', () => {
    it('keeps counting real starts when the wall clock jumps 2 days ahead and back', () => {
      const ctx = windows({ sendsPerHour: 20 });
      calls(ctx, 'send', 20, GAP);
      ctx.c.wall += 2 * DAY;
      ctx.c.tick(GAP);
      expect(ctx.w.wait('send')).toBe(HOUR - 20 * GAP);
      ctx.c.wall -= 2 * DAY;
      expect(ctx.w.wait('send')).toBe(HOUR - 20 * GAP);
    });

    it('does not stall the lane when a call ends during a forward wall-clock jump', () => {
      const { w, c } = windows();
      w.start('send');
      c.wall += 2 * DAY;
      c.tick(1_000);
      w.ended(0);
      c.tick(GAP);
      expect(w.wait('send')).toBe(0);
    });

    it('never lets a backward monotonic reading move the windows back', () => {
      const { w, c } = windows({ sendsPerHour: 20 });
      calls({ w, c }, 'send', 20, GAP);
      c.mono -= HOUR;
      expect(w.wait('send')).toBe(HOUR - 19 * GAP);
      expect(w.snapshot().sends).toHaveLength(20);
    });

    it('uses performance.now and Date.now by default', () => {
      expect(Math.abs(systemClock.now() - performance.now())).toBeLessThan(1_000);
      expect(Math.abs(systemClock.wall() - Date.now())).toBeLessThan(1_000);
    });
  });

  describe('snapshots are wall-clock and survive a restart', () => {
    it('converts monotonic starts to wall time, rounded up', () => {
      const c = fakeClock(1234.4);
      const { w } = windows({}, undefined, c);
      w.start('bulk');
      w.ended(0);
      c.tick(GAP);
      w.start('lookup');
      expect(w.snapshot()).toEqual({
        sends: [START],
        bulk: [START],
        lookups: [START + GAP],
        profiles: [],
      });
    });

    it('restores, sorts and prunes a snapshot into a fresh monotonic clock', () => {
      const old = START - 25 * HOUR;
      const sends = [START - 10, START - 30, old];
      const bulk = [START - 10, old];
      const { w, c } = windows(
        { sendsPerDay: 150 },
        { sends, bulk, lookups: [START - 2 * HOUR, START - 20] },
      );
      expect(w.snapshot()).toEqual({
        sends: [START - 30, START - 10],
        bulk: [START - 10],
        lookups: [START - 20],
        profiles: [],
      });
      c.tick(HOUR - 30);
      expect(w.snapshot()).toEqual({
        sends: [START - 30, START - 10],
        bulk: [START - 10],
        lookups: [START - 20],
        profiles: [],
      });
    });

    it('round-trips through a restart: the 21st send still waits for the oldest slot', () => {
      const first = windows({ sendsPerHour: 20 });
      calls(first, 'send', 20, GAP);
      const saved = JSON.parse(JSON.stringify(first.w.snapshot())) as QuotaSnapshot;
      // New process: monotonic restarts near 0, wall clock went on 10 minutes.
      const c = fakeClock(7, START + 19 * GAP + 10 * 60_000);
      const { w } = windows({ sendsPerHour: 20 }, saved, c);
      expect(w.wait('send')).toBe(HOUR - 10 * 60_000 - 19 * GAP);
    });

    it('counts a restored time from the future as now (wall clock stepped back)', () => {
      const sends = Array.from({ length: 20 }, () => START + HOUR);
      const { w, c } = windows({ sendsPerHour: 20 }, { sends, bulk: [], lookups: [] });
      expect(w.snapshot().sends).toEqual(Array.from({ length: 20 }, () => START));
      c.tick(40_000);
      expect(w.wait('send')).toBe(HOUR - 40_000);
    });

    it('counts a malformed entry as a start at the restart, never throws or drops it', () => {
      const bad = {
        sends: [START - 10, Number.NaN, null, '5', 1.5, START - 20],
        bulk: [START - 10],
        // eslint-disable-next-line no-sparse-arrays
        lookups: [Infinity, -Infinity, , {}],
      } as unknown as QuotaSnapshot;
      const { w } = windows({ sendsPerHour: 20 }, bad);
      expect(w.snapshot()).toEqual({
        sends: [START - 20, START - 10, START, START, START, START],
        bulk: [START - 10],
        lookups: [START, START, START, START],
        profiles: [],
      });
    });

    it.each([undefined, null, 'oops', {}])(
      'takes a missing or malformed bulk list (%o) as the restored sends, never as none',
      (bulk) => {
        const sends = Array.from({ length: 14 }, (_, i) => START - HOUR + 60_000 + i * GAP);
        const restored = { sends, bulk, lookups: [] } as unknown as QuotaSnapshot;
        const { w } = windows({ sendsPerHour: 14 }, restored);
        // `bulk` has no window (A16): it keeps the newest start only.
        expect(w.snapshot().bulk).toEqual(sends.slice(-1));
        // No share: 14 restored sends fill the re-imposed ceiling for both kinds.
        expect(w.wait('bulk')).toBe(60_000);
        expect(w.wait('send')).toBe(60_000);
      },
    );

    it.each([undefined, null, 'oops', { length: 3 }])(
      'fills the window from the restart for a missing or malformed sends/lookups list (%o)',
      (list) => {
        const restored = { sends: list, bulk: [], lookups: list } as never;
        const { w } = windows({ sendsPerDay: 150 }, restored);
        expect(w.snapshot()).toEqual({
          sends: Array.from({ length: 150 }, () => START),
          bulk: [],
          lookups: Array.from({ length: 30 }, () => START),
          profiles: [],
        });
        expect(w.wait('send')).toBe(DAY);
        expect(w.wait('lookup')).toBe(HOUR);
      },
    );
  });

  describe('runtime inputs never poison the windows', () => {
    it.each([Number.NaN, Number.POSITIVE_INFINITY])(
      'refuses clock reading %s without a change',
      (bad) => {
        const { w, c } = windows();
        c.clock.now = () => bad;
        expect(() => w.wait('send')).toThrow(RangeError);
        expect(() => w.start('send')).toThrow(RangeError);
        expect(() => createSendWindows(resolveSendLimits(), undefined, c.clock, 0)).toThrow(
          RangeError,
        );
        c.clock.now = () => c.mono;
        expect(w.wait('send')).toBe(0);
        expect(w.snapshot().sends).toEqual([]);
      },
    );

    it('refuses a broken wall clock at construction and in snapshot', () => {
      const { w, c } = windows();
      c.clock.wall = () => Number.NaN;
      expect(() => w.snapshot()).toThrow(RangeError);
      expect(() => createSendWindows(resolveSendLimits(), undefined, c.clock, 0)).toThrow(
        RangeError,
      );
    });

    it.each([Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY])(
      'takes the longest jitter for random %s instead of throwing',
      (bad) => {
        const { w } = windows();
        w.start('send');
        w.ended(bad);
        expect(w.wait('send')).toBe(GAP + JITTER - 1);
        const restarted = windows({}, { sends: [START], bulk: [], lookups: [] }, fakeClock(), bad);
        expect(restarted.w.wait('send')).toBe(GAP + JITTER - 1);
      },
    );

    it('clamps random into [0, 1)', () => {
      const { w, c } = windows();
      w.start('send');
      w.ended(7);
      expect(w.wait('send')).toBe(GAP + JITTER - 1);
      c.tick(GAP + JITTER);
      w.start('send');
      w.ended(-3);
      expect(w.wait('send')).toBe(GAP);
    });
  });

  describe('first gap after a restart', () => {
    it('counts from the restart when the last call may have just ended', () => {
      // Started 1 s before the restart: it may have run until the restart itself.
      expect(windows({}, { sends: [START - 1_000], bulk: [], lookups: [] }).w.wait('send')).toBe(
        GAP,
      );
      // Started 40 s before: it ended within its 30 s timeout, so the gap runs from there.
      expect(windows({}, { sends: [], bulk: [], lookups: [START - 40_000] }).w.wait('send')).toBe(
        0,
      );
      expect(windows({}, { sends: [], bulk: [], lookups: [START - 31_000] }).w.wait('send')).toBe(
        -1_000 + GAP,
      );
    });

    it.each([
      { random: 0.5, jitter: 500 },
      { random: 0.9999, jitter: 999 },
    ])('adds jitter (random=$random → +$jitter ms)', ({ random, jitter }) => {
      const { w } = windows(
        {},
        { sends: [START - 1_000], bulk: [], lookups: [] },
        fakeClock(),
        random,
      );
      expect(w.wait('send')).toBe(GAP + jitter);
    });

    it('always fits in maxWaitMs, even straight after a call that started at the restart', () => {
      const limits = resolveSendLimits();
      const c = fakeClock(0, START + 29_999);
      const w = createSendWindows(
        limits,
        { sends: [START], bulk: [], lookups: [] },
        c.clock,
        0.9999,
      );
      expect(w.wait('send')).toBeLessThanOrEqual(limits.maxWaitMs);
    });
  });

  describe('bounded restore (#66)', () => {
    it('keeps only the newest starts that can decide a wait', () => {
      // 1 000 starts within the day, over its first 1 000 ms.
      const sends = Array.from({ length: MAX_RESTORED_STARTS }, (_, i) => START - DAY + 1 + i);
      const { w } = windows({ sendsPerDay: 150 }, { sends, bulk: sends, lookups: sends });
      const saved = w.snapshot();
      expect(saved.sends).toEqual(sends.slice(-150));
      // `bulk` has no window: only its newest start within the hour, and none is that recent.
      expect(saved.bulk).toEqual([]);
      // Every lookup is older than an hour.
      expect(saved.lookups).toEqual([]);
      // The 150th newest start (START - DAY + 851) frees the next slot a day later.
      expect(w.wait('send')).toBe(851);
    });

    it('caps a list at a ceiling tightened between restarts', () => {
      const sends = Array.from({ length: 150 }, (_, i) => START - DAY + 1_000 + i);
      const { w } = windows({ sendsPerDay: 50 }, { sends, bulk: [], lookups: [] });
      expect(w.snapshot().sends).toEqual(sends.slice(-50));
      expect(w.wait('send')).toBe(1_100);
    });

    it('does not scan an oversized list and fills its window from the restart', () => {
      const sends = Array.from({ length: MAX_RESTORED_STARTS + 1 }, () => START - 2 * DAY);
      const { w } = windows({ sendsPerDay: 150 }, { sends, bulk: [], lookups: [] });
      expect(w.snapshot().sends).toEqual(Array.from({ length: 150 }, () => START));
      expect(w.wait('send')).toBe(DAY);
      expect(w.wait('lookup')).toBe(GAP);
    });
  });

  describe('start() enforces wait() itself (#66)', () => {
    /** Asserts start(kind) is refused with `waitMs` and leaves every observable value unchanged. */
    const refused = (w: ReturnType<typeof windows>['w'], kind: 'send' | 'bulk' | 'lookup') => {
      const before = { snapshot: w.snapshot(), wait: w.wait(kind) };
      expect(before.wait).toBeGreaterThan(0);
      let error: unknown;
      try {
        w.start(kind);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(QuotaRefusedError);
      expect(error).toMatchObject({ kind, waitMs: before.wait });
      expect(w.snapshot()).toEqual(before.snapshot);
      expect(w.wait(kind)).toBe(before.wait);
    };

    it.each([
      { name: 'send hour', overrides: { sendsPerHour: 20 }, kind: 'send', n: 20, every: GAP },
      { name: 'send day', overrides: { sendsPerDay: 3 }, kind: 'send', n: 3, every: 2 * HOUR },
      { name: 'bulk hour', overrides: { sendsPerHour: 20 }, kind: 'bulk', n: 20, every: GAP },
      { name: 'bulk day', overrides: { sendsPerDay: 3 }, kind: 'bulk', n: 3, every: 2 * HOUR },
      { name: 'lookup hour', overrides: {}, kind: 'lookup', n: 30, every: GAP },
    ] as const)('refuses a start above the $name ceiling', ({ overrides, kind, n, every }) => {
      const ctx = windows(overrides);
      calls(ctx, kind, n, every);
      ctx.c.tick(GAP);
      refused(ctx.w, kind);
    });

    it('refuses a second start while a call is in flight, however long it runs', () => {
      // A re-imposed day ceiling keeps the start in the snapshot past the hour (A16 keeps only the
      // newest start, for one hour), so the check below still sees it.
      const { w, c } = windows({ sendsPerDay: 20 });
      w.start('send');
      c.tick(HOUR);
      for (const kind of ['send', 'bulk', 'lookup'] as const) refused(w, kind);
      // The refused starts neither ended the call in flight nor counted anything.
      expect(w.snapshot().sends).toEqual([START]);
      w.ended(0);
      c.tick(GAP);
      expect(() => w.start('send')).not.toThrow();
    });

    it('refuses a start inside the gap and allows it once the gap has passed', () => {
      const { w, c } = windows();
      w.start('send');
      w.ended(0);
      c.tick(GAP - 1);
      refused(w, 'send');
      c.tick(1);
      w.start('send');
      // A16 default: no ceiling, so only the newest start (the restart anchor) is kept.
      expect(w.snapshot().sends).toEqual([START + GAP]);
    });

    it('keeps only the newest send start by default, and every lookup', () => {
      const { w, c } = windows();
      for (let i = 0; i < 3; i++) {
        if (i > 0) c.tick(GAP);
        w.start('send');
        w.ended(0);
      }
      for (let i = 0; i < 3; i++) {
        c.tick(GAP);
        w.start('lookup');
        w.ended(0);
      }
      const snap = w.snapshot();
      expect(snap.sends).toHaveLength(1);
      expect(snap.sends).toEqual([START + 2 * GAP]);
      expect(snap.lookups).toEqual([START + 3 * GAP, START + 4 * GAP, START + 5 * GAP]);
    });

    it('refuses a start inside the first gap after a restart', () => {
      const { w } = windows({}, { sends: [START - 1_000], bulk: [], lookups: [] });
      refused(w, 'send');
    });

    it('ignores ended() with no call in flight (a refused start ends nothing)', () => {
      const { w, c } = windows();
      w.start('send');
      w.ended(0);
      c.tick(1_000);
      w.ended(0.9999);
      expect(w.wait('send')).toBe(GAP - 1_000);
    });
  });

  describe('no snapshot (#109 review)', () => {
    it.each([null, undefined])('treats initial %s as a fresh account: sends at once', (initial) => {
      const { w } = windows({}, initial as QuotaSnapshot | undefined);
      expect(w.snapshot()).toEqual({ sends: [], bulk: [], lookups: [], profiles: [] });
      for (const kind of ['send', 'bulk', 'lookup'] as const) expect(w.wait(kind)).toBe(0);
      expect(() => w.start('send')).not.toThrow();
    });
  });

  describe('bounded at save time (#109 review)', () => {
    it('prunes expired starts from snapshot()', () => {
      const ctx = windows();
      calls(ctx, 'lookup', 3);
      ctx.c.tick(10_000);
      calls(ctx, 'send', 1);
      ctx.c.tick(HOUR - 1);
      expect(ctx.w.snapshot()).toEqual({
        sends: [START + 30_000],
        bulk: [],
        lookups: [],
        profiles: [],
      });
    });

    it('caps every reservation list at its ceiling, however many are never released', () => {
      const limits = resolveSendLimits();
      let stored: QuotaSnapshot | null = null;
      let wall = START;
      // 5 000 bulk reservations, 1 s apart, none released (each call refused afterwards).
      for (let i = 0; i < 5_000; i++, wall += 1_000) {
        stored = withReservation(limits, stored, quotaLists('bulk'), wall + 30_000, wall);
      }
      // A16: no send window, so only the newest start (the restart-gap anchor) is kept.
      expect(stored!.sends).toHaveLength(1);
      expect(stored!.bulk).toHaveLength(1);
      expect(stored!.sends.at(-1)).toBe(wall - 1_000 + 30_000);
      // A restart reads it as a bounded list, not as a malformed one: only the first gap waits.
      const restart = wall + 30_000;
      const { w } = windows({}, stored!, fakeClock(0, restart));
      expect(w.snapshot().sends).toEqual(stored!.sends);
      expect(w.wait('send')).toBe(GAP);
    });

    it('caps lookup reservations at 30, however many are never released', () => {
      const limits = resolveSendLimits();
      let stored: QuotaSnapshot | null = null;
      for (let i = 0, wall = START; i < 5_000; i++, wall += 100) {
        stored = withReservation(limits, stored, quotaLists('lookup'), wall + 30_000, wall);
      }
      expect(stored!.lookups).toHaveLength(30);
      expect(stored!.sends).toEqual([]);
    });

    it('caps a re-imposed ceiling list at that ceiling', () => {
      const limits = resolveSendLimits({ sendsPerDay: 150 });
      let stored: QuotaSnapshot | null = null;
      for (let i = 0, wall = START; i < 5_000; i++, wall += 1_000) {
        stored = withReservation(limits, stored, quotaLists('bulk'), wall + 30_000, wall);
      }
      expect(stored!.sends).toHaveLength(150);
      expect(stored!.bulk).toHaveLength(1);
    });

    it('keeps the real starts of a full list at a ceiling of MAX_RESTORED_STARTS', () => {
      const limits = resolveSendLimits({ sendsPerDay: MAX_RESTORED_STARTS });
      // A full stored list: its expiry (wall + send timeout) outlives the child's by up to 30 s.
      const sends = Array.from({ length: MAX_RESTORED_STARTS }, (_, i) => START - DAY / 2 + 10 * i);
      const stored = { sends, bulk: [], lookups: [] };
      const next = withReservation(limits, stored, quotaLists('send'), START + 30_000, START);
      expect(next.sends).toEqual([...sends.slice(1), START + 30_000]);
      // A restart keeps the true oldest starts, not MAX_RESTORED_STARTS copies of now.
      const restored = windows(
        { sendsPerDay: MAX_RESTORED_STARTS },
        next,
        fakeClock(0, START + 30_000),
      );
      expect(restored.w.snapshot().sends).toEqual(next.sends);
      expect(restored.w.snapshot().sends[0]).toBe(START - DAY / 2 + 10);
    });

    it('prunes reservations older than their span and keeps the other lists', () => {
      const limits = resolveSendLimits();
      const stored = { sends: [START - DAY, START - HOUR + 1], bulk: [], lookups: [START - HOUR] };
      expect(withReservation(limits, stored, quotaLists('lookup'), START + 30_000, START)).toEqual({
        sends: [START - HOUR + 1],
        bulk: [],
        lookups: [START + 30_000],
        profiles: [],
      });
    });

    it('never under-counts an unusable stored list: fills it from the reservation', () => {
      const limits = resolveSendLimits();
      const stored = { sends: 'oops', bulk: [], lookups: [] } as unknown as QuotaSnapshot;
      const next = withReservation(limits, stored, quotaLists('send'), START + 30_000, START);
      expect(next.sends).toEqual([START + 30_000]);
      expect(next.lookups).toEqual([]);
    });
  });

  describe('ended() swallows clock failures only (#66)', () => {
    it('treats a throwing clock as a clock failure: unreadable end, longest gap', () => {
      const { w, c } = windows();
      w.start('send');
      c.clock.now = () => {
        throw new Error('clock gone');
      };
      expect(() => w.ended(0)).not.toThrow();
      expect(() => w.wait('send')).toThrow(SendClockError);
      c.clock.now = () => c.mono;
      expect(w.wait('send')).toBe(GAP + JITTER - 1);
    });

    it('names its error class', () => {
      expect(new SendClockError('x').name).toBe('SendClockError');
      expect(new QuotaRefusedError('send', 1).name).toBe('QuotaRefusedError');
    });

    it('never throws on any other failure: hands it to onError and takes the longest gap', () => {
      let broken = false;
      const limits = { ...resolveSendLimits() };
      Object.defineProperty(limits, 'minGapMs', {
        get: () => {
          if (broken) throw new TypeError('bug');
          return GAP;
        },
      });
      const onError = vi.fn(() => {
        throw new Error('logger down');
      });
      const c = fakeClock();
      const w = createSendWindows(limits, undefined, c.clock, 0, onError);
      w.start('send');
      broken = true;
      expect(() => w.ended(0)).not.toThrow();
      expect(onError).toHaveBeenCalledWith(expect.any(TypeError));
      broken = false;
      expect(w.wait('send')).toBe(GAP + JITTER - 1);
      // Without onError it is swallowed too.
      const quiet = createSendWindows(limits, undefined, c.clock, 0);
      quiet.start('send');
      broken = true;
      expect(() => quiet.ended(0)).not.toThrow();
    });
  });
});

describe('A16 limits', () => {
  it('resolves to spacing and lookups only, with no ceiling key', () => {
    const limits = resolveSendLimits();
    expect(limits).toEqual({
      lookupsPerHour: 30,
      profilesPerHour: 20,
      profileGapMs: 600_000,
      minGapMs: 2_000,
      jitterMs: 1_000,
      maxWaitMs: 60_000,
      sendTimeoutMs: 30_000,
    });
    expect('sendsPerHour' in limits).toBe(false);
    expect('sendsPerDay' in limits).toBe(false);
  });

  it.each([{ sendsPerHour: 1 }, { sendsPerHour: 1_000, sendsPerDay: 1_000 }, { sendsPerDay: 7 }])(
    'accepts a re-imposed ceiling %o',
    (limits) => {
      expect(resolveSendLimits(limits)).toMatchObject(limits);
    },
  );

  it('leaves an undefined ceiling absent', () => {
    const limits = resolveSendLimits({ sendsPerHour: undefined });
    expect('sendsPerHour' in limits).toBe(false);
  });

  it.each([
    { sendsPerHour: 0 },
    { sendsPerDay: 1_001 },
    { sendsPerHour: null },
    { sendsPerDay: 1.5 },
    { sendsPerHour: Infinity },
    { sendsPerHour: 1_000_000 },
  ])('refuses ceiling %o outside [1, 1000]', (limits) => {
    expect(() => resolveSendLimits(limits as never)).toThrow(RangeError);
    expect(() => resolveSendLimits(limits as never)).toThrow(/must be an integer in \[1, 1000\]/);
  });

  it.each([
    { lookupsPerHour: 31 },
    { minGapMs: 1_999 },
    { jitterMs: 999 },
    { sendTimeoutMs: 29_999 },
  ])('refuses %o: loosening A16', (limits) => {
    expect(() => resolveSendLimits(limits)).toThrow(/only be tightened/);
  });

  it('refuses an unknown key', () => {
    expect(() => resolveSendLimits({ perHour: 5 } as never)).toThrow(/unknown send limit/);
  });

  it('has no hour or day ceiling: 200 sends in an hour, then 300 more within the day', () => {
    const ctx = windows();
    expect(() => calls(ctx, 'send', 200, GAP)).not.toThrow();
    ctx.c.tick(GAP);
    expect(() => calls(ctx, 'send', 300, 4 * 60_000)).not.toThrow();
  });

  it.each([
    { random: 0, wait: 2_000 },
    { random: 0.5, wait: 2_500 },
    { random: 0.9999, wait: 2_999 },
  ])('spaces sends 2 s + jitter (random $random → $wait ms)', ({ random, wait }) => {
    const { w } = windows();
    w.start('send');
    w.ended(random);
    expect(w.wait('send')).toBe(wait);
  });

  it('keeps the 2 s gap across a restart', () => {
    const { w, c } = windows({}, { sends: [START - 500], bulk: [], lookups: [] });
    c.tick(1_999);
    expect(() => w.start('send')).toThrow(QuotaRefusedError);
    c.tick(1);
    expect(() => w.start('send')).not.toThrow();
  });

  it('keeps sends and bulk bounded to one start each', () => {
    const ctx = windows();
    calls(ctx, 'send', 2_000, GAP);
    ctx.c.tick(GAP);
    calls(ctx, 'bulk', 2_000, GAP);
    const saved = ctx.w.snapshot();
    expect(saved.sends.length).toBeLessThanOrEqual(1);
    expect(saved.bulk.length).toBeLessThanOrEqual(1);
  });

  it('refuses the 31st lookup of the hour, also after a restart', () => {
    const ctx = windows();
    calls(ctx, 'lookup', 30, GAP);
    ctx.c.tick(GAP);
    expect(() => ctx.w.start('lookup')).toThrow(QuotaRefusedError);
    const saved = JSON.parse(JSON.stringify(ctx.w.snapshot())) as QuotaSnapshot;
    expect(saved.lookups).toHaveLength(30);
    const restarted = windows({}, saved, fakeClock(0, ctx.c.wall));
    expect(restarted.w.wait('lookup')).toBe(HOUR - 30 * GAP);
    expect(() => restarted.w.start('lookup')).toThrow(QuotaRefusedError);
  });

  it('spaces profile lookups 10 minutes apart, also across a restart, apart from lookups', () => {
    const ctx = windows();
    ctx.w.start('profile');
    ctx.w.ended(0);
    ctx.c.tick(GAP);
    expect(() => ctx.w.start('profile')).toThrow(QuotaRefusedError);
    expect(ctx.w.wait('profile')).toBe(600_000 - GAP);
    expect(ctx.w.wait('lookup')).toBe(0);
    const saved = JSON.parse(JSON.stringify(ctx.w.snapshot())) as QuotaSnapshot;
    expect(saved.profiles).toHaveLength(1);
    const restarted = windows({}, saved, fakeClock(0, ctx.c.wall));
    expect(restarted.w.wait('profile')).toBe(600_000 - GAP);
    ctx.c.tick(600_000 - GAP);
    expect(ctx.w.wait('profile')).toBe(0);
    expect(() => resolveSendLimits({ profileGapMs: 599_999 })).toThrow(RangeError);
  });

  it('only tightens profilesPerHour: 5 refuses the 6th', () => {
    expect(resolveSendLimits({ profilesPerHour: 5 }).profilesPerHour).toBe(5);
    const ctx = windows({ profilesPerHour: 5 });
    calls(ctx, 'profile', 5, 600_000);
    ctx.c.tick(600_000);
    expect(() => ctx.w.start('profile')).toThrow(QuotaRefusedError);
  });

  it('restores a snapshot from before S15-09 (no profiles list) as an empty profile window', () => {
    const old = { sends: [START - 500], bulk: [], lookups: [START - 500] } as QuotaSnapshot;
    const { w, c } = windows({}, old);
    expect(w.snapshot().profiles).toEqual([]);
    c.tick(GAP);
    expect(w.wait('profile')).toBe(0);
    // A malformed one (present, not a list) is never read as none: the window is full.
    const bad = { ...old, profiles: 'x' } as unknown as QuotaSnapshot;
    expect(windows({}, bad).w.snapshot().profiles).toHaveLength(20);
    // The supervisor side: parsed, reserved into, never blocked or filled.
    expect(parseQuotaSnapshot(old)).toEqual({ ok: true, snapshot: old });
    const next = withReservation(resolveSendLimits(), old, quotaLists('profile'), START, START);
    expect(next.profiles).toEqual([START]);
    expect(quotaWindowFull(resolveSendLimits(), old, 'profile', START)).toBe(false);
    expect(parseQuotaSnapshot({ ...old, profiles: null })).toEqual({
      ok: false,
      code: 'QUOTA_SNAPSHOT_MALFORMED',
    });
  });

  it('never lets a re-imposed ceiling exceed what a restore scans', () => {
    expect(ZALO_SEND_LIMITS.maxCeiling).toBeLessThanOrEqual(MAX_RESTORED_STARTS);
  });
});
