// Per-account send limits (CLAUDE.md invariant 6, ADR 0001 "Rate limit", zalo-channel skill):
// rolling hour and day ceilings for sends, a smaller share of them for campaign and reminder
// traffic, an hourly ceiling for lookups (zca `findUser`), and a minimum gap plus random jitter
// between provider calls. Pure bookkeeping: no I/O, no timers, no SDK; the caller injects the clock
// and the RNG value. The send queue is the only user.
//
// TODO(Q-01): a separate, lower quota for customers who are not Zalo friends. The gateway does not
// know friendship; the core (campaign, S0-10g and later) applies it once Q-01 has numbers.

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** Node clamps a longer timer delay to 1 ms, so no duration may exceed it. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Conservative defaults: Q-01 is open and the safe rate was never measured (spike item 11). Until
 * the owner answers Q-01 after the PoC, an override may only tighten them (see TIGHTEN_ONLY).
 */
export interface SendLimits {
  /** Every send. Campaign and reminder sends together get 70% of it (bulkCeiling). */
  sendsPerHour: number;
  sendsPerDay: number;
  lookupsPerHour: number;
  /** Minimum gap between the end of one provider call and the start of the next. */
  minGapMs: number;
  /** Extra random gap, uniform in [0, jitterMs), added to every `minGapMs`. */
  jitterMs: number;
  /**
   * Longest time a campaign, reminder or lookup may spend queued; one that would exceed it fails
   * `rate_limited` (retryable) without a call. Staff sends ignore it (only a ceiling refuses them).
   * It covers the first gap after a restart (`sendTimeoutMs + minGapMs + jitterMs`).
   */
  maxWaitMs: number;
  /** After this a call is reported ambiguous and the lane stalls; the call is never abandoned. */
  sendTimeoutMs: number;
}

export const DEFAULT_SEND_LIMITS: Readonly<SendLimits> = Object.freeze({
  sendsPerHour: 20,
  sendsPerDay: 150,
  lookupsPerHour: 10,
  minGapMs: 5_000,
  jitterMs: 5_000,
  maxWaitMs: 60_000,
  sendTimeoutMs: 30_000,
});

/**
 * Q-01 open (owner, #65): ceilings may only go down, spacing only up. A shorter `sendTimeoutMs`
 * shortens the first gap after a restart, so it is spacing too.
 */
const TIGHTEN_ONLY: Partial<Record<keyof SendLimits, 'max' | 'min'>> = {
  sendsPerHour: 'max',
  sendsPerDay: 'max',
  lookupsPerHour: 'max',
  minGapMs: 'min',
  jitterMs: 'min',
  sendTimeoutMs: 'min',
};

/**
 * Staff (manual) replies keep reserved headroom (owner, #63 3a): campaign and reminder sends
 * together may use at most 70% of each send window, rounded down (14/hour, 105/day by default).
 */
export const bulkCeiling = (ceiling: number) => Math.floor((ceiling * 7) / 10);

/**
 * Merges overrides (undefined keeps the default) and refuses an unknown key, any value that is not
 * a safe integer in [1, MAX_TIMER_MS], that loosens a default, or that would switch a limit off.
 */
export function resolveSendLimits(overrides: Partial<SendLimits> = {}): SendLimits {
  const limits: SendLimits = { ...DEFAULT_SEND_LIMITS };
  // Config comes from env/JSON: a misspelt key must not silently keep the looser default.
  for (const key of Object.keys(overrides)) {
    if (!Object.hasOwn(limits, key)) throw new RangeError(`unknown send limit ${key}`);
  }
  for (const key of Object.keys(limits) as (keyof SendLimits)[]) {
    const value = overrides[key] ?? DEFAULT_SEND_LIMITS[key];
    if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMER_MS) {
      throw new RangeError(`send limit ${key} must be an integer in [1, ${MAX_TIMER_MS}]`);
    }
    const bound = TIGHTEN_ONLY[key];
    const fallback = DEFAULT_SEND_LIMITS[key];
    if ((bound === 'max' && value > fallback) || (bound === 'min' && value < fallback)) {
      throw new RangeError(`send limit ${key} may only be tightened until Q-01 is answered`);
    }
    limits[key] = value;
  }
  if (limits.maxWaitMs < limits.sendTimeoutMs + limits.minGapMs + limits.jitterMs) {
    throw new RangeError('send limit maxWaitMs must be >= sendTimeoutMs + minGapMs + jitterMs');
  }
  // A share of 0 would refuse every campaign and reminder forever as retryable.
  if (bulkCeiling(limits.sendsPerHour) < 1 || bulkCeiling(limits.sendsPerDay) < 1) {
    throw new RangeError('send limits must leave campaign and reminder sends at least 1 slot');
  }
  return limits;
}

/** `send` is a staff (manual) send; `bulk` a campaign or reminder send, which is also a send. */
export type QuotaKind = 'send' | 'bulk' | 'lookup';

/** Wall-clock (epoch ms) start times: every send, the bulk subset of them, lookups. */
export interface QuotaSnapshot {
  sends: number[];
  bulk?: number[];
  lookups: number[];
}

/** The snapshot lists a call of `kind` counts in: what the supervisor persists per reservation. */
export const quotaLists = (kind: QuotaKind): readonly (keyof QuotaSnapshot)[] =>
  kind === 'bulk' ? ['sends', 'bulk'] : kind === 'send' ? ['sends'] : ['lookups'];

/**
 * `now` is monotonic (performance.now): every window and gap is measured on it, so a wall-clock
 * step (NTP, VM resume) neither stalls the lane nor drops a real start. `wall` (epoch ms) is read
 * only to convert the persisted snapshot, which must outlive the process.
 */
export interface SendClock {
  now(): number;
  wall(): number;
}

export const systemClock: SendClock = { now: () => performance.now(), wall: () => Date.now() };

export interface SendWindows {
  /** Ms until a call of `kind` may start (0: now), given the gap, a call in flight and every window. */
  wait(kind: QuotaKind): number;
  /** Counts a provider call of `kind` starting now; it is in flight until `ended`. */
  start(kind: QuotaKind): void;
  /** The call in flight ended now; the next gap is `minGapMs` + jitter from `random` in [0, 1). */
  ended(random: number): void;
  /** Wall-clock copy for the supervisor to persist. */
  snapshot(): QuotaSnapshot;
}

const SPANS = { sends: DAY_MS, bulk: DAY_MS, lookups: HOUR_MS };

/**
 * Rolling windows over call start times. `initial` is a restarted child's snapshot (wall clock); a
 * malformed entry is dropped, never thrown on, so one bad snapshot cannot crash-loop the child. The
 * snapshot keeps start times only, so the end of the previous child's last call is unknown: it
 * ended within `sendTimeoutMs` of its start or, if it outlived that, before this child started (a
 * stall makes the supervisor replace the child). The first gap (with jitter from `random`)
 * therefore counts from `min(now, lastStart + sendTimeoutMs)`.
 */
export function createSendWindows(
  limits: SendLimits,
  initial: QuotaSnapshot | undefined,
  clock: SendClock,
  random: number,
): SendWindows {
  let last = -Infinity;
  /** Monotonic reading, never moving back; a non-finite reading throws before any state changes. */
  const now = () => {
    const t = clock.now();
    if (!Number.isFinite(t)) throw new RangeError('send clock reading must be finite');
    last = Math.max(last, t);
    // A call whose end could not be read: its gap counts from the first reading after it.
    if (pendingGap !== undefined) {
      notBefore = last + pendingGap;
      pendingGap = undefined;
    }
    return last;
  };
  const wallNow = () => {
    const t = clock.wall();
    if (!Number.isFinite(t)) throw new RangeError('send wall clock reading must be finite');
    return t;
  };
  // A broken RNG reading takes the longest jitter (conservative) rather than throwing.
  const gap = (r: number) => {
    const clamped = Number.isFinite(r) ? Math.min(Math.max(r, 0), 1 - Number.EPSILON) : 1;
    return limits.minGapMs + Math.min(Math.floor(clamped * limits.jitterMs), limits.jitterMs - 1);
  };
  let pendingGap: number | undefined;
  let notBefore = -Infinity;
  let inFlight = false;

  const mono0 = now();
  const wall0 = wallNow();
  // Wall time → monotonic; a time in the future (wall clock stepped back) counts as now.
  const restore = (times: unknown) =>
    (Array.isArray(times) ? times : [])
      .filter((t): t is number => typeof t === 'number' && Number.isFinite(t))
      .map((t) => mono0 - Math.max(0, wall0 - t))
      .sort((a, b) => a - b);
  const lists: Record<keyof QuotaSnapshot, number[]> = {
    sends: restore(initial?.sends),
    bulk: restore(initial?.bulk),
    lookups: restore(initial?.lookups),
  };
  const prune = (at: number) => {
    for (const key of Object.keys(lists) as (keyof QuotaSnapshot)[]) {
      const fresh = lists[key].findIndex((t) => t > at - SPANS[key]);
      lists[key].splice(0, fresh < 0 ? lists[key].length : fresh);
    }
  };
  prune(mono0);
  const latest = Math.max(...Object.values(lists).map((l) => l.at(-1) ?? -Infinity));
  if (latest > -Infinity) notBefore = Math.min(mono0, latest + limits.sendTimeoutMs) + gap(random);

  const send: [keyof QuotaSnapshot, number, number][] = [
    ['sends', limits.sendsPerHour, HOUR_MS],
    ['sends', limits.sendsPerDay, DAY_MS],
  ];
  const ceilings: Record<QuotaKind, [keyof QuotaSnapshot, number, number][]> = {
    send,
    bulk: [
      ...send,
      ['bulk', bulkCeiling(limits.sendsPerHour), HOUR_MS],
      ['bulk', bulkCeiling(limits.sendsPerDay), DAY_MS],
    ],
    lookup: [['lookups', limits.lookupsPerHour, HOUR_MS]],
  };

  return {
    wait(kind) {
      const at = now();
      let t = Math.max(at, notBefore);
      // Its end is unknown, but no call starts sooner than one gap from now.
      if (inFlight) t = Math.max(t, at + limits.minGapMs);
      for (const [list, max, span] of ceilings[kind]) {
        const starts = lists[list];
        // Sorted: count back from the newest start still inside the window.
        let n = 0;
        while (n < starts.length && starts[starts.length - 1 - n]! > at - span) n++;
        // The oldest start still counted against the ceiling frees the next slot when it expires.
        if (n >= max) t = Math.max(t, starts[starts.length - max]! + span);
      }
      return t - at;
    },
    start(kind) {
      const at = now();
      for (const key of quotaLists(kind)) lists[key].push(at);
      inFlight = true;
      prune(at);
    },
    ended(random) {
      inFlight = false;
      try {
        notBefore = now() + gap(random);
      } catch {
        // Unreadable end: the gap counts from the next good reading, which is after the end.
        pendingGap = gap(Number.NaN);
      }
    },
    snapshot() {
      const offset = wallNow() - now();
      // Rounded up: a persisted start never expires earlier than the real one.
      const toWall = (l: number[]) => l.map((t) => Math.ceil(t + offset));
      return {
        sends: toWall(lists.sends),
        bulk: toWall(lists.bulk),
        lookups: toWall(lists.lookups),
      };
    },
  };
}
