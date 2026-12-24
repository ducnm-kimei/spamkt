// Per-account send limits (CLAUDE.md invariant 6, ADR 0001 "Rate limit", A16, zalo-channel skill):
// a minimum gap plus random jitter between provider calls and hourly ceilings for lookups (zca
// `findUser`) and profile lookups (zca `getUserInfo`, S15-09). A16 has no general hour/day send
// ceiling and no campaign share; an override may re-impose a ceiling, which then counts every send
// alike (staff, campaign, reminder). Pure bookkeeping: no I/O, no timers, no SDK; the caller injects
// the clock and the RNG value. The send queue is the only user.
//
// The lower quota for customers who are not Zalo friends (UNFRIENDED_LIMIT, Q-49 (b)) is the
// core's: the gateway does not know friendship.
import { ZALO_SEND_LIMITS } from '@spamkt/shared';
import { z } from 'zod';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** Node clamps a longer timer delay to 1 ms, so no duration may exceed it. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * A16 defaults (ZALO_SEND_LIMITS); an override may only tighten them (see TIGHTEN_ONLY).
 */
export interface SendLimits {
  /**
   * Absent: no ceiling (A16). An override re-imposes one, counting every send alike, in
   * [1, ZALO_SEND_LIMITS.maxCeiling].
   */
  sendsPerHour?: number;
  sendsPerDay?: number;
  lookupsPerHour: number;
  /** zca `getUserInfo` calls (S15-09, ADR 0003 M14): their own window, separate from lookups. */
  profilesPerHour: number;
  /** Minimum time between the starts of two `getUserInfo` calls (kept across restarts). */
  profileGapMs: number;
  /** Minimum gap between the end of one provider call and the start of the next. */
  minGapMs: number;
  /** Extra random gap, uniform in [0, jitterMs), added to every `minGapMs`. */
  jitterMs: number;
  /**
   * Longest time a campaign, reminder or lookup may spend queued; one that would exceed it fails
   * `rate_limited` (retryable) without a call. Staff sends ignore it (only a re-imposed ceiling
   * refuses them). The lane runs one call at a time, so a command queued behind a call in flight
   * waits for that call (up to `sendTimeoutMs`, after which the lane stalls and refuses everything)
   * and then one gap (`minGapMs + jitterMs`). `maxWaitMs` covers that sum so the next command
   * behind one call is never refused for that alone. The first gap after a restart is shorter: at
   * most one gap, because it counts from `min(now, lastStart + sendTimeoutMs)`.
   */
  maxWaitMs: number;
  /** After this a call is reported ambiguous and the lane stalls; the call is never abandoned. */
  sendTimeoutMs: number;
}

/** No ceiling keys at all: A16 has no general hour/day send ceiling. */
export const DEFAULT_SEND_LIMITS: Readonly<SendLimits> = Object.freeze({
  lookupsPerHour: ZALO_SEND_LIMITS.lookupsPerHour,
  profilesPerHour: ZALO_SEND_LIMITS.profilesPerHour,
  profileGapMs: ZALO_SEND_LIMITS.profileGapMs,
  minGapMs: ZALO_SEND_LIMITS.minGapMs,
  jitterMs: ZALO_SEND_LIMITS.jitterMs,
  maxWaitMs: 60_000,
  sendTimeoutMs: 30_000,
});

/** The send ceilings an override may re-impose (A16: none by default). */
const CEILING_KEYS = ['sendsPerHour', 'sendsPerDay'] as const;
type CeilingKey = (typeof CEILING_KEYS)[number];
type DefaultKey = Exclude<keyof SendLimits, CeilingKey>;

/**
 * A16: lookups may only go down, spacing only up. A shorter `sendTimeoutMs` shortens the first gap
 * after a restart, so it is spacing too.
 */
const TIGHTEN_ONLY: Partial<Record<DefaultKey, 'max' | 'min'>> = {
  lookupsPerHour: 'max',
  profilesPerHour: 'max',
  profileGapMs: 'min',
  minGapMs: 'min',
  jitterMs: 'min',
  sendTimeoutMs: 'min',
};

/**
 * Merges overrides (an absent or undefined key keeps the default, or no ceiling) and refuses an
 * unknown key, a null, any value that is not a safe integer in [1, MAX_TIMER_MS] (a ceiling: in
 * [1, ZALO_SEND_LIMITS.maxCeiling]), that loosens a default, or that would switch a limit off.
 */
export function resolveSendLimits(overrides: Partial<SendLimits> = {}): SendLimits {
  const limits: SendLimits = { ...DEFAULT_SEND_LIMITS };
  // Config comes from env/JSON: a misspelt key must not silently keep the looser default.
  for (const key of Object.keys(overrides)) {
    const known =
      Object.hasOwn(DEFAULT_SEND_LIMITS, key) || (CEILING_KEYS as readonly string[]).includes(key);
    if (!known) throw new RangeError(`unknown send limit ${key}`);
  }
  for (const key of CEILING_KEYS) {
    // Absent or undefined: no ceiling, and no key in the result. JSON null is a broken value.
    const value: unknown = overrides[key];
    if (value === undefined) continue;
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value > ZALO_SEND_LIMITS.maxCeiling
    ) {
      throw new RangeError(
        `send limit ${key} must be an integer in [1, ${ZALO_SEND_LIMITS.maxCeiling}]`,
      );
    }
    limits[key] = value;
  }
  for (const key of Object.keys(DEFAULT_SEND_LIMITS) as DefaultKey[]) {
    // JSON has no undefined: a null is a broken config value, never "use the default".
    const value: unknown = overrides[key] === undefined ? DEFAULT_SEND_LIMITS[key] : overrides[key];
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value > MAX_TIMER_MS
    ) {
      throw new RangeError(`send limit ${key} must be an integer in [1, ${MAX_TIMER_MS}]`);
    }
    const bound = TIGHTEN_ONLY[key];
    const fallback = DEFAULT_SEND_LIMITS[key];
    if ((bound === 'max' && value > fallback) || (bound === 'min' && value < fallback)) {
      throw new RangeError(`send limit ${key} may only be tightened (A16)`);
    }
    limits[key] = value;
  }
  if (limits.maxWaitMs < limits.sendTimeoutMs + limits.minGapMs + limits.jitterMs) {
    throw new RangeError('send limit maxWaitMs must be >= sendTimeoutMs + minGapMs + jitterMs');
  }
  return limits;
}

/**
 * `send` is a staff (manual) send; `bulk` a campaign or reminder send, which is also a send;
 * `lookup` a `findUser`; `profile` a `getUserInfo` (S15-09).
 */
export const quotaKindSchema = z.enum(['send', 'bulk', 'lookup', 'profile']);
export type QuotaKind = z.infer<typeof quotaKindSchema>;

/**
 * Wall-clock (epoch ms) start times: every send, the bulk subset of them, lookups, profile lookups.
 * `profiles` came with S15-09: a snapshot written before it has none, which means no profile call
 * (never "unknown": see listOf). Every snapshot this code writes has it.
 */
export interface QuotaSnapshot {
  sends: number[];
  bulk: number[];
  lookups: number[];
  profiles?: number[];
}

type QuotaList = keyof QuotaSnapshot;

/**
 * The stored value of `list` (undefined: no snapshot). A snapshot without `profiles` predates it
 * (S15-09), so its profile list is empty; any other missing or malformed list stays as it is (the
 * caller never under-counts it).
 */
const listOf = (stored: Partial<Record<QuotaList, unknown>> | null | undefined, list: QuotaList) =>
  stored == null
    ? undefined
    : list === 'profiles' && stored.profiles === undefined
      ? []
      : stored[list];

const QUOTA_LISTS: Readonly<Record<QuotaKind, readonly QuotaList[]>> = {
  send: ['sends'],
  bulk: ['sends', 'bulk'],
  lookup: ['lookups'],
  profile: ['profiles'],
};

/** The snapshot lists a call of `kind` counts in: what the supervisor persists per reservation. */
export const quotaLists = (kind: QuotaKind): readonly QuotaList[] => QUOTA_LISTS[kind];

const LIST_NAMES: readonly QuotaList[] = [...new Set(Object.values(QUOTA_LISTS).flat())];

/** One value per snapshot list, built from the table (never from a second list of names). */
const perList = <T>(f: (list: QuotaList) => T) =>
  Object.fromEntries(LIST_NAMES.map((list) => [list, f(list)])) as Record<QuotaList, T>;

interface QuotaWindow {
  list: QuotaList;
  span: number;
  max: number;
}

/**
 * The one table of windows. A call of `kind` is refused by every window on its lists; each list is
 * pruned to its longest span and never holds more than its largest ceiling. A16: the `sends`
 * windows exist only when an override set a ceiling (counting staff and bulk sends alike); `bulk`
 * has none (no campaign share).
 */
const quotaWindows = (limits: SendLimits): readonly QuotaWindow[] => [
  ...(limits.sendsPerHour === undefined
    ? []
    : [{ list: 'sends' as const, span: HOUR_MS, max: limits.sendsPerHour }]),
  ...(limits.sendsPerDay === undefined
    ? []
    : [{ list: 'sends' as const, span: DAY_MS, max: limits.sendsPerDay }]),
  { list: 'lookups', span: HOUR_MS, max: limits.lookupsPerHour },
  { list: 'profiles', span: HOUR_MS, max: limits.profilesPerHour },
  { list: 'profiles', span: limits.profileGapMs, max: 1 },
];

/** How long a list keeps a start (its longest span) and how many (its largest ceiling). */
interface ListBound {
  span: number;
  cap: number;
}

/**
 * A list with no window keeps only its newest start for an hour: the anchor of the first gap after
 * a restart (createSendWindows). Never cap 0: `slice(-0)` keeps everything.
 */
const ANCHOR_ONLY: ListBound = { span: HOUR_MS, cap: 1 };

/** Everything derived from the table: the windows and each list's bound. */
const quotaBounds = (limits: SendLimits) => {
  const windows = quotaWindows(limits);
  const bounds = perList((list): ListBound => {
    const own = windows.filter((w) => w.list === list);
    if (own.length === 0) return ANCHOR_ONLY;
    return { span: Math.max(...own.map((w) => w.span)), cap: Math.max(...own.map((w) => w.max)) };
  });
  return { windows, bounds };
};

/**
 * A restored list longer than this is not a snapshot this code wrote: snapshot() and
 * withReservation() never write more than a list's cap (by default 1 for `sends` and `bulk`, 30
 * for `lookups`, 20 for `profiles`; at most ZALO_SEND_LIMITS.maxCeiling with a re-imposed
 * ceiling, which must not exceed this; withReservation() trims the stored list to its newest MAX_RESTORED_STARTS - 1 starts
 * before adding its reservation). An older snapshot (up to 150 sends) still loads and is cut to the cap.
 * It is not scanned, and its window counts as full from the restart.
 */
export const MAX_RESTORED_STARTS = 1_000;

/**
 * A snapshot as it crosses the session IPC (start message): exactly the lists of the table, each of
 * at most MAX_RESTORED_STARTS wall-clock starts (non-negative safe integers). Strict, unlike a
 * restore (createSendWindows, which never under-counts what it cannot read): what the supervisor
 * sends was written by withReservation(), so anything else is a bug and is refused.
 */
export const quotaSnapshotSchema = z.strictObject({
  ...perList(() => z.array(z.int().nonnegative()).max(MAX_RESTORED_STARTS)),
  // Absent in a snapshot stored before S15-09 (no profile call yet); never null.
  profiles: z.array(z.int().nonnegative()).max(MAX_RESTORED_STARTS).optional(),
});

/**
 * Supervisor side, before spawning a child: the stored snapshot (null/undefined: none yet) or
 * `malformed`. Fail-closed (#109): a malformed one blocks the account instead of being sent, so a
 * child is never spawned, and never respawned in a loop, with it (h2).
 */
export function parseQuotaSnapshot(
  stored: unknown,
): { ok: true; snapshot: QuotaSnapshot | null } | { ok: false; code: 'QUOTA_SNAPSHOT_MALFORMED' } {
  if (stored == null) return { ok: true, snapshot: null };
  const parsed = quotaSnapshotSchema.safeParse(stored);
  return parsed.success
    ? { ok: true, snapshot: parsed.data }
    : { ok: false, code: 'QUOTA_SNAPSHOT_MALFORMED' };
}

/**
 * Wall-clock times of one list, sorted, pruned to its span at `now` and capped to the newest `cap`
 * (only those can ever decide a wait). A malformed entry or hole counts as `now`, never as none; one
 * after `latest` counts as `latest`. Undefined for a list that is not an array or is longer than
 * MAX_RESTORED_STARTS (not scanned).
 */
const boundList = (times: unknown, { span, cap }: ListBound, now: number, latest = Infinity) => {
  if (!Array.isArray(times) || times.length > MAX_RESTORED_STARTS) return undefined;
  return Array.from(times, (t: unknown) =>
    typeof t === 'number' && Number.isSafeInteger(t) ? Math.min(t, latest) : now,
  )
    .filter((t) => t > now - span)
    .sort((a, b) => a - b)
    .slice(-cap);
};

/**
 * The supervisor's writer for `reserve`: `stored` (null or undefined: nothing stored yet) plus a
 * reservation at `at` in each of `lists`, every list pruned at `wallNow` and capped to its ceiling.
 * A reservation that is never released (its call refused, the release lost) therefore cannot grow
 * a persisted list past its ceiling, and a restart never sees more than MAX_RESTORED_STARTS from
 * it. Never under-counts: an unusable stored list is filled from `at`, as a restore would.
 */
export function withReservation(
  limits: SendLimits,
  stored: QuotaSnapshot | null | undefined,
  lists: readonly QuotaList[],
  at: number,
  wallNow: number,
): QuotaSnapshot {
  const { bounds } = quotaBounds(limits);
  return perList((list) => {
    const times: unknown = stored == null ? [] : listOf(stored, list);
    // Only the newest `cap` (<= MAX_RESTORED_STARTS) can decide a wait: keep the newest
    // MAX_RESTORED_STARTS - 1 stored starts (sorted, malformed ones as `wallNow`) before appending,
    // so a full list plus this reservation is still scanned, never filled from `at`. An unusable
    // stored list stays undefined and is filled below.
    const kept = lists.includes(list)
      ? boundList(times, { ...bounds[list], cap: MAX_RESTORED_STARTS - 1 }, wallNow)
      : times;
    const added = Array.isArray(kept) && lists.includes(list) ? [...kept, at] : kept;
    return (
      boundList(added, bounds[list], wallNow) ??
      Array.from({ length: bounds[list].cap }, () => Math.max(at, wallNow))
    );
  });
}

/** Whether a call of `kind` at `at` exceeds a ceiling of `stored` (supervisor: report only). */
export function quotaWindowFull(
  limits: SendLimits,
  stored: QuotaSnapshot | null,
  kind: QuotaKind,
  at: number,
): boolean {
  if (stored == null) return false;
  const { windows, bounds } = quotaBounds(limits);
  return windows.some(({ list, span, max }) => {
    if (!QUOTA_LISTS[kind].includes(list)) return false;
    const times = boundList(listOf(stored, list), bounds[list], at, at);
    return times === undefined || times.filter((t) => t > at - span).length >= max;
  });
}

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
export class SendClockError extends RangeError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SendClockError';
  }
}

/** start() refused a call: it was not counted and nothing changed. `waitMs` > 0. */
export class QuotaRefusedError extends Error {
  // Plain fields, not parameter properties: Node's type stripping (gateway dev) cannot run those.
  readonly kind: QuotaKind;
  readonly waitMs: number;
  constructor(kind: QuotaKind, waitMs: number) {
    super(`quota refused a ${kind} call for ${waitMs} ms`);
    this.name = 'QuotaRefusedError';
    this.kind = kind;
    this.waitMs = waitMs;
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
   * call in flight (start() refused or threw): nothing to end, nothing changes. Never throws (the
   * queue calls it in a `finally`): an end it cannot record gives the longest gap from the next
   * good clock reading, and a failure other than a broken clock also goes to `onError`.
   */
  ended(random: number): void;
  /** Wall-clock copy for the supervisor to persist, pruned and capped like withReservation(). */
  snapshot(): QuotaSnapshot;
}

/**
 * Rolling windows over call start times. `initial` is a restarted child's snapshot (wall clock);
 * null or undefined means there is none (a fresh account), so nothing is restored. It never throws
 * (one bad snapshot must not crash-loop the child) and never under-counts: a malformed entry counts
 * as a start at the restart, a missing or malformed `sends`/`lookups` list (or a malformed
 * `profiles` one) or one longer than MAX_RESTORED_STARTS fills its window from the restart, a missing `profiles`
 * list (a snapshot from before S15-09) is empty, and a missing or malformed `bulk` list is
 * taken as every restored send (bulk is a subset of sends). The snapshot keeps start times only, so
 * the end of the previous child's last call is unknown: it ended within `sendTimeoutMs` of its
 * start or, if it outlived that, before this child started (a stall makes the supervisor replace
 * the child). The first gap (with jitter from `random`) therefore counts from
 * `min(now, lastStart + sendTimeoutMs)`. `onError` gets an unexpected failure inside `ended()` (a
 * bug, never a clock failure); if it throws, that is swallowed too.
 */
export function createSendWindows(
  limits: SendLimits,
  initial: QuotaSnapshot | null | undefined,
  clock: SendClock,
  random: number,
  onError?: (error: unknown) => void,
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
  // Read once from validated limits, so ended() can fall back to it without touching anything else.
  const longestGap = limits.minGapMs + limits.jitterMs - 1;
  // A broken RNG reading takes the longest jitter (conservative) rather than throwing.
  const gap = (r: number) => {
    if (!Number.isFinite(r)) return longestGap;
    const clamped = Math.min(Math.max(r, 0), 1 - Number.EPSILON);
    return limits.minGapMs + Math.min(Math.floor(clamped * limits.jitterMs), limits.jitterMs - 1);
  };
  let pendingGap: number | undefined;
  let notBefore = -Infinity;
  let inFlight = false;

  const { windows, bounds } = quotaBounds(limits);
  const mono0 = now();
  const wall0 = wallNow();
  /** Wall time → monotonic, sorted, pruned and capped; undefined for an unusable list. */
  const restore = (list: QuotaList) =>
    boundList(listOf(initial, list), bounds[list], wall0, wall0)?.map((t) => mono0 - (wall0 - t));
  const full = (list: QuotaList) => Array.from({ length: bounds[list].cap }, () => mono0);
  const sends = initial == null ? [] : (restore('sends') ?? full('sends'));
  const lists = perList((list) => {
    if (list === 'sends') return sends;
    if (initial == null) return [];
    // Bulk is a subset of sends: an unusable bulk list is every restored send, never none.
    return restore(list) ?? (list === 'bulk' ? sends.slice(-bounds[list].cap) : full(list));
  });
  const prune = (at: number) => {
    for (const list of LIST_NAMES) {
      const fresh = lists[list].findIndex((t) => t > at - bounds[list].span);
      lists[list].splice(0, fresh < 0 ? lists[list].length : fresh);
      // Memory stays bounded: only the newest `cap` starts can ever decide a wait.
      const extra = lists[list].length - bounds[list].cap;
      if (extra > 0) lists[list].splice(0, extra);
    }
  };
  let latest = -Infinity;
  for (const l of Object.values(lists)) latest = Math.max(latest, l.at(-1) ?? -Infinity);
  if (latest > -Infinity) notBefore = Math.min(mono0, latest + limits.sendTimeoutMs) + gap(random);

  const waitAt = (kind: QuotaKind, at: number) => {
    let t = Math.max(at, notBefore);
    // Its end is unknown, but no call starts sooner than one gap from now.
    if (inFlight) t = Math.max(t, at + limits.minGapMs);
    for (const { list, max, span } of windows) {
      if (!QUOTA_LISTS[kind].includes(list)) continue;
      const starts = lists[list];
      // Sorted: count back from the newest start still inside the window, at most `max` of them.
      let n = 0;
      while (n < max && n < starts.length && starts[starts.length - 1 - n]! > at - span) n++;
      // The oldest start still counted against the ceiling frees the next slot when it expires.
      if (n >= max) t = Math.max(t, starts[starts.length - max]! + span);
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
        // Unreadable end (or a bug): the longest gap counts from the next good reading.
        pendingGap = longestGap;
        if (error instanceof SendClockError) return;
        try {
          onError?.(error);
        } catch {
          // Nothing may escape: the queue calls ended() in a finally.
        }
      }
    },
    snapshot() {
      const offset = wallNow() - now();
      // Rounded up: a persisted start never expires earlier than the real one. Pruned and capped
      // at save time too, like withReservation().
      return perList((list) =>
        boundList(
          lists[list].map((t) => Math.ceil(t + offset)),
          bounds[list],
          Math.ceil(last + offset),
        )!,
      );
    },
  };
}
