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
   * The lane runs one call at a time, so a command queued behind a call in flight waits for that
   * call (up to `sendTimeoutMs`, after which the lane stalls and refuses everything) and then one
   * gap (`minGapMs + jitterMs`). `maxWaitMs` covers that sum so the next command behind one call is
   * never refused for that alone. The first gap after a restart is shorter: at most one gap,
   * because it counts from `min(now, lastStart + sendTimeoutMs)`.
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
 * Merges overrides (an absent or undefined key keeps the default) and refuses an unknown key, a
 * null, any value that is not a safe integer in [1, MAX_TIMER_MS], that loosens a default, or that
 * would switch a limit off.
 */
export function resolveSendLimits(overrides: Partial<SendLimits> = {}): SendLimits {
  const limits: SendLimits = { ...DEFAULT_SEND_LIMITS };
  // Config comes from env/JSON: a misspelt key must not silently keep the looser default.
  for (const key of Object.keys(overrides)) {
    if (!Object.hasOwn(limits, key)) throw new RangeError(`unknown send limit ${key}`);
  }
  for (const key of Object.keys(limits) as (keyof SendLimits)[]) {
    // JSON has no undefined: a null is a broken config value, never "use the default".
    const value: unknown = overrides[key] === undefined ? DEFAULT_SEND_LIMITS[key] : overrides[key];
    if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > MAX_TIMER_MS) {
      throw new RangeError(`send limit ${key} must be an integer in [1, ${MAX_TIMER_MS}]`);
    }
    const n = value as number;
    const bound = TIGHTEN_ONLY[key];
    const fallback = DEFAULT_SEND_LIMITS[key];
    if ((bound === 'max' && n > fallback) || (bound === 'min' && n < fallback)) {
      throw new RangeError(`send limit ${key} may only be tightened until Q-01 is answered`);
    }
    limits[key] = n;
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
  bulk: number[];
  lookups: number[];
}

type QuotaList = keyof QuotaSnapshot;

const QUOTA_LISTS: Readonly<Record<QuotaKind, readonly QuotaList[]>> = {
  send: ['sends'],
  bulk: ['sends', 'bulk'],
  lookup: ['lookups'],
};

/** The snapshot lists a call of `kind` counts in: what the supervisor persists per reservation. */
export const quotaLists = (kind: QuotaKind): readonly QuotaList[] => QUOTA_LISTS[kind];

interface QuotaWindow {
  list: QuotaList;
  span: number;
  max: number;
}

/**
 * The one table of windows. A call of `kind` is refused by every window on its lists; each list is
 * pruned to its longest span and never holds more than its largest ceiling.
 */
const quotaWindows = (limits: SendLimits): readonly QuotaWindow[] => [
  { list: 'sends', span: HOUR_MS, max: limits.sendsPerHour },
  { list: 'sends', span: DAY_MS, max: limits.sendsPerDay },
  { list: 'bulk', span: HOUR_MS, max: bulkCeiling(limits.sendsPerHour) },
  { list: 'bulk', span: DAY_MS, max: bulkCeiling(limits.sendsPerDay) },
  { list: 'lookups', span: HOUR_MS, max: limits.lookupsPerHour },
];

/**
 * A restored list longer than this is not a snapshot this code wrote (start() never lets a list
 * exceed its ceiling): it is not scanned, and its window counts as full from the restart.
 */
export const MAX_RESTORED_STARTS = 1_000;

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

/** A clock threw or read a non-finite value; nothing changed. */
export class SendClockError extends RangeError {}

/** start() refused a call: it was not counted and nothing changed. `waitMs` > 0. */
export class QuotaRefusedError extends Error {
  constructor(
    readonly kind: QuotaKind,
    readonly waitMs: number,
  ) {
    super(`quota refused a ${kind} call for ${waitMs} ms`);
    this.name = 'QuotaRefusedError';
  }
}

export interface SendWindows {
  /** Ms until a call of `kind` may start (0: now), given the gap, a call in flight and every window. */
  wait(kind: QuotaKind): number;
  /**
   * Counts a provider call of `kind` starting now; it is in flight until `ended`. Throws
   * QuotaRefusedError, without counting it, if `wait(kind)` is not 0 (a gap, a call in flight or a
   * ceiling), and SendClockError on a broken clock.
   */
  start(kind: QuotaKind): void;
  /**
   * The call in flight ended now; the next gap is `minGapMs` + jitter from `random` in [0, 1). No
   * call in flight (start() refused or threw): nothing to end, nothing changes.
   */
  ended(random: number): void;
  /** Wall-clock copy for the supervisor to persist. */
  snapshot(): QuotaSnapshot;
}

/**
 * Rolling windows over call start times. `initial` is a restarted child's snapshot (wall clock). It
 * never throws (one bad snapshot must not crash-loop the child) and never under-counts: a malformed
 * entry counts as a start at the restart, a missing or malformed `sends`/`lookups` list or one
 * longer than MAX_RESTORED_STARTS fills its window from the restart, and a missing or malformed
 * `bulk` list is taken as every restored send (bulk is a subset of sends). The snapshot keeps start
 * times only, so the end of the previous child's last call is unknown: it ended within
 * `sendTimeoutMs` of its start or, if it outlived that, before this child started (a stall makes
 * the supervisor replace the child). The first gap (with jitter from `random`) therefore counts
 * from `min(now, lastStart + sendTimeoutMs)`.
 */
export function createSendWindows(
  limits: SendLimits,
  initial: QuotaSnapshot | undefined,
  clock: SendClock,
  random: number,
): SendWindows {
  let last = -Infinity;
  /** A clock that throws or reads non-finite is a SendClockError; nothing else is. */
  const read = (source: () => number, name: string) => {
    let t: number;
    try {
      t = source();
    } catch (cause) {
      throw new SendClockError(`${name} clock failed`, { cause });
    }
    if (!Number.isFinite(t)) throw new SendClockError(`${name} clock reading must be finite`);
    return t;
  };
  /** Monotonic reading, never moving back; a bad reading throws before any state changes. */
  const now = () => {
    const t = read(() => clock.now(), 'send');
    last = Math.max(last, t);
    // A call whose end could not be read: its gap counts from the first reading after it.
    if (pendingGap !== undefined) {
      notBefore = last + pendingGap;
      pendingGap = undefined;
    }
    return last;
  };
  const wallNow = () => read(() => clock.wall(), 'send wall');
  // A broken RNG reading takes the longest jitter (conservative) rather than throwing.
  const gap = (r: number) => {
    const clamped = Number.isFinite(r) ? Math.min(Math.max(r, 0), 1 - Number.EPSILON) : 1;
    return limits.minGapMs + Math.min(Math.floor(clamped * limits.jitterMs), limits.jitterMs - 1);
  };
  let pendingGap: number | undefined;
  let notBefore = -Infinity;
  let inFlight = false;

  const windows = quotaWindows(limits);
  const span = { sends: 0, bulk: 0, lookups: 0 };
  const cap = { sends: 0, bulk: 0, lookups: 0 };
  for (const w of windows) {
    span[w.list] = Math.max(span[w.list], w.span);
    cap[w.list] = Math.max(cap[w.list], w.max);
  }
  const ceilings = {} as Record<QuotaKind, readonly QuotaWindow[]>;
  for (const kind of Object.keys(QUOTA_LISTS) as QuotaKind[]) {
    ceilings[kind] = windows.filter((w) => QUOTA_LISTS[kind].includes(w.list));
  }

  const mono0 = now();
  const wall0 = wallNow();
  /** Wall time → monotonic, sorted, pruned and capped; undefined for an unusable list. */
  const restore = (list: QuotaList): number[] | undefined => {
    const times: unknown = initial?.[list];
    if (!Array.isArray(times) || times.length > MAX_RESTORED_STARTS) return undefined;
    return (
      // A malformed entry or hole counts as now; a time in the future (wall clock stepped back) too.
      Array.from(times, (t: unknown) =>
        Number.isSafeInteger(t) ? mono0 - Math.max(0, wall0 - (t as number)) : mono0,
      )
        .filter((t) => t > mono0 - span[list])
        .sort((a, b) => a - b)
        // Only the newest `cap` starts can ever decide a wait.
        .slice(-cap[list])
    );
  };
  const full = (list: QuotaList) => Array.from({ length: cap[list] }, () => mono0);
  const sends = initial === undefined ? [] : (restore('sends') ?? full('sends'));
  const lists: Record<QuotaList, number[]> = {
    sends,
    bulk: initial === undefined ? [] : (restore('bulk') ?? sends.slice(-cap.bulk)),
    lookups: initial === undefined ? [] : (restore('lookups') ?? full('lookups')),
  };
  const prune = (at: number) => {
    for (const key of Object.keys(lists) as QuotaList[]) {
      const fresh = lists[key].findIndex((t) => t > at - span[key]);
      lists[key].splice(0, fresh < 0 ? lists[key].length : fresh);
    }
  };
  let latest = -Infinity;
  for (const l of Object.values(lists)) latest = Math.max(latest, l.at(-1) ?? -Infinity);
  if (latest > -Infinity) notBefore = Math.min(mono0, latest + limits.sendTimeoutMs) + gap(random);

  const waitAt = (kind: QuotaKind, at: number) => {
    let t = Math.max(at, notBefore);
    // Its end is unknown, but no call starts sooner than one gap from now.
    if (inFlight) t = Math.max(t, at + limits.minGapMs);
    for (const { list, max, span: windowSpan } of ceilings[kind]) {
      const starts = lists[list];
      // Sorted: count back from the newest start still inside the window, at most `max` of them.
      let n = 0;
      while (n < max && n < starts.length && starts[starts.length - 1 - n]! > at - windowSpan) n++;
      // The oldest start still counted against the ceiling frees the next slot when it expires.
      if (n >= max) t = Math.max(t, starts[starts.length - max]! + windowSpan);
    }
    return t - at;
  };

  return {
    wait: (kind) => waitAt(kind, now()),
    start(kind) {
      const at = now();
      const wait = waitAt(kind, at);
      if (wait > 0) throw new QuotaRefusedError(kind, wait);
      for (const key of QUOTA_LISTS[kind]) lists[key].push(at);
      inFlight = true;
      prune(at);
    },
    ended(random) {
      if (!inFlight) return;
      inFlight = false;
      try {
        notBefore = now() + gap(random);
      } catch (error) {
        if (!(error instanceof SendClockError)) throw error;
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
