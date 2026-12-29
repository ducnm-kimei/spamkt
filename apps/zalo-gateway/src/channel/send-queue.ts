// The only path from the core to a channel's `send` (CLAUDE.md invariant 6, ADR 0001): one serial
// lane per Zalo account, priority manual > verification > lookup > profile > reminder > campaign, send-limits.ts
// before every provider call. The child builds its channel inside `createQueuedChannel`, so the raw channel never
// leaves this module. Pure: clocks, sleep and RNG are injected. Not wired into main.ts yet.
import {
  accountScopeSchema,
  phoneLookupRequestSchema,
  phoneLookupResultSchema,
  sendCommandSchema,
  sendResultSchema,
  type AccountScope,
  type MessagingChannel,
  type PhoneLookupRequest,
  type PhoneLookupResult,
  type SendCommand,
  type SendErrorCode,
  type SendResult,
  ZALO_PROFILE_WAIT_MS,
  externalIdSchema,
  renderPortalCodeMessage,
} from '@spamkt/shared';
import { z } from 'zod';
import type { UidProfile, ZaloProfile } from './profile.js';
import {
  createSendWindows,
  QuotaRefusedError,
  quotaLists,
  resolveSendLimits,
  type QuotaKind,
  type QuotaSnapshot,
  type SendClock,
  type SendLimits,
} from './send-limits.js';

/**
 * Lets a restarted child resume its counts. `reserve` runs before every provider call and must
 * persist `at` in each of `lists` (a bulk call counts as a send too) before it resolves; if it throws
 * or outlives `sendTimeoutMs`, nothing is sent. `at` (epoch ms) is the latest the call may start, so
 * a persisted slot never expires before the real one. `release` (best effort) undoes a reservation
 * whose call was then refused. Storage is the supervisor's job (not this module's).
 */
export interface QuotaHooks {
  initial?: QuotaSnapshot;
  reserve?: (lists: readonly (keyof QuotaSnapshot)[], at: number) => void | Promise<void>;
  release?: (lists: readonly (keyof QuotaSnapshot)[], at: number) => void | Promise<void>;
}

/** `now` is monotonic (performance.now) and runs every window; `wall` only converts snapshots. */
export interface SendQueueDeps extends SendClock {
  /** May resolve or reject early once `signal` aborts (node:timers/promises does). */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Uniform in [0, 1), like Math.random. */
  random: () => number;
}

/**
 * The provider's profile by Zalo uid (zca `getUserInfo`, S15-09); null: no profile for that uid.
 * The answer carries the full phone (invariant 7): it only goes back to the caller.
 */
export interface ProfileSource {
  getProfile(uid: string): Promise<ZaloProfile | null>;
  /** S29-01: one provider call for several uids; only the uids Zalo showed are returned. */
  getProfiles(uids: string[]): Promise<UidProfile[]>;
}

/** Nothing reached Zalo, except `timeout` (the call may have). */
export type LookupError =
  'rate_limited' | 'quota_unavailable' | 'closed' | 'not_connected' | 'stalled';

/**
 * Thrown by `profile` when it did not get an answer; `failed` means `getProfile` threw.
 * Code only: the SDK's error may carry the full phone number (invariant 7), so
 * it never leaves this module.
 */
export class LookupRejectedError extends Error {
  // A plain field, not a parameter property: Node's type stripping (gateway dev) cannot run those.
  readonly code: LookupError | 'timeout' | 'failed';
  constructor(code: LookupError | 'timeout' | 'failed') {
    super(`lookup rejected: ${code}`);
    this.name = 'LookupRejectedError';
    this.code = code;
  }
}

/**
 * Thrown by `start` for the account scope it is given (the trusted start payload): deterministic, so
 * a session child blocks on it instead of restarting into the same fault (and another Zalo login).
 * The lifecycle re-checks the scope this already validated, so it never fails there first.
 */
export class AccountScopeError extends Error {
  readonly reason: 'config_invalid' | 'scope_mismatch';
  constructor(reason: 'config_invalid' | 'scope_mismatch', message: string) {
    super(message);
    this.name = 'AccountScopeError';
    this.reason = reason;
  }
}

/**
 * A portal verification code for one customer's Zalo uid (S11-04). The code is only ever rendered
 * into the fixed template here; `requestId` (the code id) keys the answer, never a message id.
 */
export interface VerificationSend {
  tenantId: string;
  channelAccountId: string;
  requestId: string;
  uid: string;
  code: string;
}
/** What the provider adapter gets: the rendered text, not the bare code. */
export type VerificationText = Omit<VerificationSend, 'code'> & { text: string };
/** The adapter side of a verification send; the result's `externalMessageId` is `requestId`. */
export interface VerificationSink {
  sendVerification(v: VerificationText): Promise<SendResult>;
}

/** `send` here is the queued one; the channel's own `send` stays inside this module. */
export interface QueuedChannel extends MessagingChannel {
  /**
   * Fixed-template code message on the `verification` lane (after manual sends, before lookups),
   * bounded by `maxWaitMs`. Never throws: every failure is a `SendResult`.
   */
  sendVerification(v: VerificationSend): Promise<SendResult>;
  /** `notAfter` (epoch ms): still queued then, it fails `timeout` without a quota slot or call. */
  lookup(request: PhoneLookupRequest, notAfter?: number): Promise<PhoneLookupResult>;
  /**
   * Rate-limited `getProfile(uid)` on the same serial lane: its own hourly window (`profiles`) and
   * lane, after lookups and before reminders; waits while a staff send is queued.
   */
  profile(uid: string): Promise<ZaloProfile | null>;
  /** S29-01: a batch `getProfile`; the whole batch takes one slot of the `profiles` window. */
  profiles(uids: string[]): Promise<UidProfile[]>;
  /** Provider sticker image lookup for inbound enrichment; channels without stickers omit it. */
  resolveStickerImage?(stickerId: number): Promise<string | null>;
  quota(): QuotaSnapshot;
  /**
   * True once a send/phone lookup outlived `sendTimeoutMs`. Terminal: the session is suspect, so this
   * queue never calls the provider again (even after that call ends) until the child is replaced.
   */
  stalled(): boolean;
  /**
   * Terminal: fails every waiting item without a provider call, refuses any later start(), unbinds
   * the account and stops the channel (resolves once it stopped; a stop failure is swallowed). The
   * in-flight call, if any, finishes.
   */
  close(): Promise<void>;
}

export interface SendQueueOptions {
  limits?: Partial<SendLimits>;
  quota?: QuotaHooks;
  /** Called once, on the stall: the supervisor must replace the child (the session is suspect). */
  onStall?: () => void;
}

type Outcome = { ok: unknown } | { err: unknown } | 'timeout';
type Timer = { fired: Promise<Outcome>; abort: AbortController };
type Lane = 'manual' | 'verification' | 'lookup' | 'profile' | 'reminder' | 'campaign';
/** Every item of a lane has the same kind, so a pass only looks at the head of each lane. */
const LANE_KIND: Record<Lane, QuotaKind> = {
  manual: 'send',
  verification: 'send',
  lookup: 'lookup',
  profile: 'profile',
  reminder: 'bulk',
  campaign: 'bulk',
};
/** `finish` and `refuse` settle a promise, so a second call is a no-op. */
type Item = {
  enqueuedAt: number;
  /** Epoch ms after which the caller no longer waits (lookups). */
  notAfter?: number | undefined;
  call: () => unknown;
  finish: (outcome: Outcome) => void;
  refuse: (error: LookupError) => void;
};

const PRIORITIES: readonly Lane[] = [
  'manual',
  'verification',
  'lookup',
  'profile',
  'reminder',
  'campaign',
];
// Nothing reached Zalo for any of these, so each is retryable.
const REFUSED: Record<LookupError, 'rate_limited' | 'temporary' | 'not_connected'> = {
  rate_limited: 'rate_limited',
  quota_unavailable: 'temporary',
  closed: 'not_connected',
  not_connected: 'not_connected',
  stalled: 'not_connected',
};

type Scoped = { tenantId: string; channelAccountId: string };
// Scope is always tenant + account (invariant 1), never the account id alone.
const sameScope = (a: Scoped, b: Scoped) =>
  a.tenantId === b.tenantId && a.channelAccountId === b.channelAccountId;

/** What a result is keyed by: a send command, or a verification's code id. */
export type ResultKey = Pick<SendCommand, 'tenantId' | 'channelAccountId' | 'externalMessageId'>;

export const failed = (
  c: ResultKey,
  error: SendErrorCode,
  retryable: boolean,
  sdkCode?: number,
): SendResult => {
  const { tenantId, channelAccountId, externalMessageId } = c;
  const scope = { tenantId, channelAccountId, externalMessageId };
  const code = sdkCode === undefined ? {} : { sdkCode };
  return { status: 'failed', ...scope, error, retryable, ...code };
};

/** The channel's result, only when it is valid and about this very command. */
const resultFor = (command: ResultKey, raw: unknown): SendResult | undefined => {
  const parsed = sendResultSchema.safeParse(raw);
  return parsed.success &&
    sameScope(parsed.data, command) &&
    parsed.data.externalMessageId === command.externalMessageId
    ? parsed.data
    : undefined;
};

/** Sends staff/campaign messages for one account through one serial, rate-limited lane. */
type StickerLookup = { resolveStickerImage?(stickerId: number): Promise<string | null> };

export function createQueuedChannel(
  create: () => MessagingChannel & ProfileSource & StickerLookup & VerificationSink,
  deps: SendQueueDeps,
  options: SendQueueOptions = {},
): QueuedChannel {
  const limits = resolveSendLimits(options.limits);
  // A throwing RNG reads as NaN, which the windows turn into the longest jitter (conservative).
  const random = () => {
    try {
      return deps.random();
    } catch {
      return Number.NaN;
    }
  };
  const windows = createSendWindows(limits, options.quota?.initial, deps, random());
  const inner = create();
  const lanes = new Map<Lane, Item[]>(PRIORITIES.map((p) => [p, []]));
  let running = false;
  let closed = false;
  let stalled = false;
  let wake: AbortController | undefined;
  let current: Item | undefined;
  let account: AccountScope | undefined;
  // Set before `inner.start` resolves, so two concurrent start() calls cannot bind two accounts;
  // `starting` is that one inner.start, shared by every start() for the same scope.
  let binding: AccountScope | undefined;
  let starting: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;

  const queued = () => {
    let n = 0;
    for (const lane of lanes.values()) n += lane.length;
    return n;
  };
  const refuseAll = (error: LookupError) => {
    for (const lane of lanes.values()) for (const item of lane.splice(0)) item.refuse(error);
  };
  // A status() that throws (session being torn down) counts as not connected: nothing is sent.
  const connected = () => {
    try {
      return inner.status()?.state === 'connected';
    } catch {
      return false;
    }
  };

  const giveBack = async (kind: QuotaKind, at: number) => {
    try {
      await options.quota?.release?.(quotaLists(kind), at);
    } catch {
      // Best effort: a failed release of an unused slot only over-counts.
    }
  };

  /**
   * A provider/reservation timer, or undefined if the sleep throws (not armed: nothing starts).
   * A rejected sleep counts as a timeout: sends/phone lookups stall permanently, while profiles
   * release the lane after their own timeout. No
   * tick counting: node:timers/promises never rejects for our valid delay and fresh signal.
   */
  const arm = (ms = limits.sendTimeoutMs): Timer | undefined => {
    const abort = new AbortController();
    try {
      const fired = Promise.resolve(deps.sleep(ms, abort.signal)).then(
        (): Outcome => 'timeout',
        (): Outcome => 'timeout',
      );
      return { fired, abort };
    } catch {
      abort.abort();
      return undefined;
    }
  };

  /** Starts `task` under an armed timer; a late settlement of `task` is ignored (never rejects). */
  const race = async (timer: Timer, task: () => unknown, immediate = false): Promise<Outcome> => {
    // Invoke synchronously after the final live check and quota count: no microtask may disconnect
    // the session between counting a profile call and getProfile refusing it as not_connected.
    const call = (immediate ? Promise.try(task) : Promise.resolve().then(task)).then(
      (ok): Outcome => ({ ok }),
      (err: unknown): Outcome => ({ err }),
    );
    const first = await Promise.race([call, timer.fired]);
    timer.abort.abort();
    return first;
  };

  /** One provider call; only a send/phone lookup timeout stalls the lane for good. */
  const execute = async (timer: Timer, item: Item, kind: QuotaKind, stamp?: number) => {
    try {
      try {
        // The start is counted the moment the provider call is made, never earlier.
        windows.start(kind);
      } catch (error) {
        if (!(error instanceof QuotaRefusedError)) throw error;
        // Not counted and nothing sent (the pass saw wait 0, so only a clock oddity gets here):
        // only this item fails, and its persisted slot is given back.
        if (stamp !== undefined) void giveBack(kind, stamp);
        return item.refuse('rate_limited');
      }
      const first = await race(timer, item.call, kind === 'profile');
      item.finish(first);
      if (first !== 'timeout' || kind === 'profile') return; // read-only lookup: release the lane
      // The call may still reach Zalo, and its late end proves nothing about the session: never
      // call the provider again on it. Fail everything fast; the supervisor replaces the child.
      stalled = true;
      refuseAll('stalled');
      try {
        options.onStall?.();
      } catch {
        // The supervisor's own failure changes nothing: the lane stays stalled.
      }
    } finally {
      timer.abort.abort();
      // Never throws: an unreadable clock or RNG gives the longest gap, never none.
      windows.ended(random());
    }
  };

  /** Resolves on the sleep or on `signal`, whichever first, even if the sleep ignores the signal. */
  const nap = (ms: number, signal: AbortSignal) => {
    const woken = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
    return Promise.race([deps.sleep(ms, signal).catch(() => undefined), woken]);
  };

  /**
   * One pass, O(lanes + refused): drops items that would wait too long, then runs the first ready
   * item or sleeps. A lane is FIFO with one kind (LANE_KIND), so only its head can be ready and
   * its expired items are a prefix (`enqueuedAt` reads the monotonic clock).
   */
  const step = async () => {
    current = undefined;
    const at = deps.now();
    const wait = {
      send: windows.wait('send'),
      bulk: windows.wait('bulk'),
      lookup: windows.wait('lookup'),
      profile: windows.wait('profile'),
    };
    for (const [lane, items] of lanes) {
      // Staff sends are refused only by a ceiling (all of them at once, so FIFO holds), never for
      // queueing behind each other. Other lanes: maxWaitMs bounds the whole stay in the queue.
      while (items.length > 0) {
        const waited = lane === 'manual' ? 0 : at - items[0]!.enqueuedAt;
        // The core stops waiting for a profile after ZALO_PROFILE_WAIT_MS: a later call would reach
        // Zalo and be thrown away.
        const maxWait =
          LANE_KIND[lane] === 'profile'
            ? Math.min(limits.maxWaitMs, ZALO_PROFILE_WAIT_MS)
            : limits.maxWaitMs;
        if (waited + wait[LANE_KIND[lane]] <= maxWait) break;
        items.shift()!.refuse('rate_limited');
      }
    }
    // First ready lane by priority; lookups and profile lookups wait while a staff send is queued
    // (never take its gap).
    const staff = lanes.get('manual')!.length > 0 || lanes.get('verification')!.length > 0;
    let ready: Lane | undefined;
    let sleep = Infinity;
    for (const lane of PRIORITIES) {
      const yields = lane === 'lookup' || lane === 'profile';
      if (lanes.get(lane)!.length === 0 || (yields && staff)) continue;
      const w = wait[LANE_KIND[lane]];
      if (w <= 0) {
        ready = lane;
        break;
      }
      sleep = Math.min(sleep, w);
    }
    if (!ready) {
      if (sleep === Infinity) return;
      // Re-pick after the sleep, or at once when a command arrives or close() runs.
      wake = new AbortController();
      await nap(sleep, wake.signal);
      return;
    }
    const kind = LANE_KIND[ready];
    const item = lanes.get(ready)!.shift()!;
    current = item;
    // The caller gave up: no quota slot or provider call for an answer nobody takes.
    if (item.notAfter !== undefined && deps.wall() >= item.notAfter) return item.finish('timeout');
    // Checked before the reservation (no slot spent on a dead session) and right before the call.
    if (closed || !connected()) return item.refuse(closed ? 'closed' : 'not_connected');
    const reserve = options.quota?.reserve;
    // Latest wall time the call may start: a reservation that takes longer is refused below.
    const reservedAt = deps.now();
    const stamp = deps.wall() + limits.sendTimeoutMs;
    if (reserve) {
      const reserving = arm();
      // close() during the arm ticks: never reserve (a release might fail and over-count).
      const task = () => (closed ? Promise.reject() : reserve(quotaLists(kind), stamp));
      const reserved = reserving && (await race(reserving, task));
      // Unbounded, hung or failed: nothing sent, retryable (a hung one landing later over-counts).
      if (typeof reserved !== 'object' || 'err' in reserved)
        return item.refuse(closed ? 'closed' : 'quota_unavailable');
    }
    // The call's timer before the final checks, so nothing runs between them and the call.
    const timer = arm(kind === 'profile' ? ZALO_PROFILE_WAIT_MS : limits.sendTimeoutMs);
    // close() or a disconnect may have come during the reservation: nothing reached Zalo yet.
    const live = !closed && connected();
    // Not redundant with the reservation's own timer: timers fire late, never early, so a reserve
    // can resolve after sendTimeoutMs of monotonic time with its timer not yet run, leaving `stamp`
    // earlier than the real start (a persisted slot expiring before the real one).
    if (!live || !timer || (reserve && deps.now() - reservedAt > limits.sendTimeoutMs)) {
      timer?.abort.abort();
      if (reserve) void giveBack(kind, stamp);
      return item.refuse(closed ? 'closed' : live ? 'quota_unavailable' : 'not_connected');
    }
    await execute(timer, item, kind, reserve ? stamp : undefined);
  };

  const pump = async () => {
    if (running) return;
    running = true;
    try {
      while (!closed && !stalled && queued() > 0) await step();
    } catch {
      // A throwing clock or sleep: settle everything, so no promise hangs; the next command restarts.
      current?.refuse('quota_unavailable');
      refuseAll('quota_unavailable');
    } finally {
      running = false;
    }
  };

  const enqueue = (lane: Lane, item: Omit<Item, 'enqueuedAt'>) => {
    if (closed) return item.refuse('closed');
    if (!account) return item.refuse('not_connected');
    if (stalled) return item.refuse('stalled');
    lanes.get(lane)!.push({ ...item, enqueuedAt: deps.now() });
    wake?.abort();
    void pump();
  };

  const send = async (raw: SendCommand): Promise<SendResult> => {
    const command = sendCommandSchema.parse(raw);
    if (account && !sameScope(command, account)) {
      // A caller bug, never a send: this lane and its limits belong to one account only.
      throw new Error('send command is for another account');
    }
    // The lane follows the origin: campaign traffic always rides the campaign lane (invariant 6).
    const lane = command.origin === 'campaign' ? 'campaign' : command.priority;
    return new Promise<SendResult>((resolve) => {
      // Lane order puts staff replies first (A16: no share, no general ceiling).
      enqueue(lane, {
        call: () => inner.send(command),
        // Thrown, timed out, invalid or about another message: ambiguous, never retried (#51 Q).
        finish: (o) =>
          resolve(
            (typeof o === 'object' && 'ok' in o && resultFor(command, o.ok)) ||
              failed(command, 'unknown', false),
          ),
        refuse: (e) => resolve(failed(command, REFUSED[e], true)),
      });
    });
  };

  const sendVerification = async (v: VerificationSend): Promise<SendResult> => {
    const { tenantId, channelAccountId, requestId, code } = v;
    const uidChecked = externalIdSchema.safeParse(v.uid);
    const id: ResultKey = { tenantId, channelAccountId, externalMessageId: requestId };
    // Checked before any queue state: a bad id, uid or code never reaches the provider.
    if (
      !z.uuid().safeParse(requestId).success ||
      !uidChecked.success ||
      typeof code !== 'string' ||
      !/^\d{6}$/.test(code) ||
      (account && !sameScope(v, account))
    )
      return failed(id, 'invalid_command', false);
    return new Promise<SendResult>((resolve) => {
      enqueue('verification', {
        call: () =>
          inner.sendVerification({
            tenantId,
            channelAccountId,
            requestId,
            uid: uidChecked.data,
            text: renderPortalCodeMessage(code),
          }),
        // Thrown, timed out, invalid or about another code: ambiguous, never retried.
        finish: (o) =>
          resolve(
            (typeof o === 'object' && 'ok' in o && resultFor(id, o.ok)) ||
              failed(id, 'unknown', false),
          ),
        refuse: (e) => resolve(failed(id, REFUSED[e], true)),
      });
    });
  };

  const lookup = async (raw: PhoneLookupRequest, notAfter?: number): Promise<PhoneLookupResult> => {
    // Invalid phones are validation rejections, before reservation, windows or provider access.
    const request = phoneLookupRequestSchema.parse(raw);
    if ((binding || account) && !sameScope(request, (binding || account)!)) {
      throw new Error('lookup request is for another account');
    }
    const failure = (
      reason: Extract<PhoneLookupResult, { status: 'failed' }>['reason'],
    ): PhoneLookupResult => ({ ...request, status: 'failed', reason });
    return new Promise<PhoneLookupResult>((resolve) => {
      enqueue('lookup', {
        notAfter,
        call: () => inner.lookup(request),
        finish: (o) => {
          if (o === 'timeout') return resolve(failure('timeout'));
          if ('err' in o) return resolve(failure('provider_error'));
          const parsed = phoneLookupResultSchema.safeParse(o.ok);
          resolve(
            parsed.success && sameScope(parsed.data, request) && parsed.data.phone === request.phone
              ? parsed.data
              : failure('malformed_result'),
          );
        },
        refuse: (e) =>
          resolve(
            e === 'quota_unavailable'
              ? failure('quota_unavailable')
              : { ...request, status: e === 'rate_limited' ? 'rate_limited' : 'not_connected' },
          ),
      });
    });
  };

  const profileCall = <T>(call: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      enqueue('profile', {
        call,
        // The SDK's error never leaves (it may quote the phone): a code only.
        finish: (o) =>
          o === 'timeout'
            ? reject(new LookupRejectedError('timeout'))
            : 'ok' in o
              ? resolve(o.ok as T)
              : reject(new LookupRejectedError('failed')),
        refuse: (e) => reject(new LookupRejectedError(e)),
      });
    });
  const profile = (uid: string): Promise<ZaloProfile | null> =>
    profileCall(() => inner.getProfile(uid));
  const profiles = (uids: string[]): Promise<UidProfile[]> =>
    profileCall(() => inner.getProfiles(uids));

  return {
    kind: inner.kind,
    start: async (scope) => {
      const checked = accountScopeSchema.safeParse(scope); // the ZodError's input never leaves
      if (!checked.success) throw new AccountScopeError('config_invalid', 'invalid account scope');
      const parsed = checked.data;
      // Both terminal: a closed or stalled queue never binds again; the child is replaced.
      if (closed || stalled) throw new Error(`queue is ${closed ? 'closed' : 'stalled'}`);
      // Same tenant, account and kind (this lane's limits are for this channel kind only).
      if (parsed.kind !== inner.kind || (binding && !sameScope(binding, parsed))) {
        throw new AccountScopeError('scope_mismatch', 'queue is bound to another account');
      }
      // A concurrent or repeated start() for the same scope shares the one inner.start.
      if (!starting) {
        binding = parsed;
        const attempt = Promise.resolve()
          .then(() => inner.start(parsed))
          .then(() => {
            // close() during the start: the channel is being stopped, so nothing is bound.
            if (closed) throw new Error('queue is closed');
            // Bound only once the channel started: commands before that fail not_connected.
            account = parsed;
          });
        starting = attempt;
        // A failed start may be retried; one that lost to close() stays unbound for good.
        attempt.catch(() => {
          if (starting !== attempt) return;
          starting = undefined;
          binding = undefined;
        });
      }
      await starting;
    },
    stop: () => inner.stop(),
    onEvent: (listener) => inner.onEvent(listener),
    downloadMedia: (ref, opts) => inner.downloadMedia(ref, opts),
    status: () => inner.status(),
    send,
    sendVerification,
    lookup,
    profile,
    profiles,
    ...(inner.resolveStickerImage
      ? { resolveStickerImage: (id: number) => inner.resolveStickerImage!(id) }
      : {}),
    quota: () => windows.snapshot(),
    stalled: () => stalled,
    close: () => {
      if (!stopping) {
        closed = true;
        account = undefined;
        binding = undefined;
        wake?.abort();
        refuseAll('closed');
        // Stopped even if start() never ran: the channel was built here, so it is ours to stop.
        stopping = Promise.resolve()
          .then(() => inner.stop())
          .catch(() => undefined);
      }
      return stopping;
    },
  };
}
