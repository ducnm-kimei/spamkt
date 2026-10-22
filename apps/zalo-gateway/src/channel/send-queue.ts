// The only path from the core to a channel's `send` (CLAUDE.md invariant 6, ADR 0001): one serial
// lane per Zalo account, priority manual > lookup > reminder > campaign, send-limits.ts before every
// provider call. The child builds its channel inside `createQueuedChannel`, so the raw channel never
// leaves this module. Pure: clocks, sleep and RNG are injected. Not wired into main.ts yet.
import {
  accountScopeSchema,
  sendCommandSchema,
  sendResultSchema,
  type AccountScope,
  type MessagingChannel,
  type SendCommand,
  type SendErrorCode,
  type SendResult,
} from '@spamkt/shared';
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

/** The provider's lookup by phone (zca `findUser`); the only part of the channel a lookup sees. */
export interface UserLookup<U> {
  findUser(phone: string): Promise<U>;
}

/** Nothing reached Zalo, except `timeout` (the call may have). */
export type LookupError =
  'rate_limited' | 'quota_unavailable' | 'closed' | 'not_connected' | 'stalled';

/**
 * Thrown by `lookup` when it did not get an answer; `failed` means `findUser` threw. Code only: the
 * SDK's error may carry the full phone number (invariant 7), so it never leaves this module.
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

/** `send` here is the queued one; the channel's own `send` stays inside this module. */
export interface QueuedChannel<U> extends MessagingChannel {
  /** Rate-limited `findUser(phone)` on the same serial lane: its own hourly window and lane. */
  lookup(phone: string): Promise<U>;
  quota(): QuotaSnapshot;
  /** True while a timed-out provider call is still running: every command fails fast meanwhile. */
  stalled(): boolean;
  /** Fails every waiting item without a provider call. The in-flight call, if any, finishes. */
  close(): void;
}

export interface SendQueueOptions {
  limits?: Partial<SendLimits>;
  quota?: QuotaHooks;
  /** Called once per stall: the supervisor should restart the child (the session is suspect). */
  onStall?: () => void;
}

type Outcome = { ok: unknown } | { err: unknown } | 'timeout';
type Timer = { fired: Promise<Outcome>; abort: AbortController };
type Lane = 'manual' | 'lookup' | 'reminder' | 'campaign';
/** `finish` and `refuse` settle a promise, so a second call is a no-op. */
type Item = {
  kind: QuotaKind;
  enqueuedAt: number;
  call: () => unknown;
  finish: (outcome: Outcome) => void;
  refuse: (error: LookupError) => void;
};

const PRIORITIES: readonly Lane[] = ['manual', 'lookup', 'reminder', 'campaign'];
const KINDS: readonly QuotaKind[] = ['send', 'bulk', 'lookup'];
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

/** The channel's result, only when it is valid and about this very command. */
const resultFor = (command: SendCommand, raw: unknown): SendResult | undefined => {
  const parsed = sendResultSchema.safeParse(raw);
  return parsed.success &&
    sameScope(parsed.data, command) &&
    parsed.data.externalMessageId === command.externalMessageId
    ? parsed.data
    : undefined;
};

/** Sends staff/campaign messages for one account through one serial, rate-limited lane. */
export function createQueuedChannel<U>(
  create: () => MessagingChannel & UserLookup<U>,
  deps: SendQueueDeps,
  options: SendQueueOptions = {},
): QueuedChannel<U> {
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
  // Set before `inner.start` resolves, so two concurrent start() calls cannot bind two accounts.
  let binding: AccountScope | undefined;

  const queued = () => PRIORITIES.flatMap((p) => lanes.get(p)!);
  const remove = (item: Item) => {
    for (const lane of lanes.values()) {
      const i = lane.indexOf(item);
      if (i >= 0) lane.splice(i, 1);
    }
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

  /** A `sendTimeoutMs` timer, or undefined if the sleep throws or rejects at once (not armed). */
  const arm = async (): Promise<Timer | undefined> => {
    const abort = new AbortController();
    let broken = false;
    try {
      const fired = deps.sleep(limits.sendTimeoutMs, abort.signal).then(
        (): Outcome => 'timeout',
        (): Outcome => {
          broken ||= !abort.signal.aborted;
          return 'timeout';
        },
      );
      // A sleep that rejects at once (bad options or signal) has run its handler after these ticks.
      for (let i = 0; i < 3; i++) await Promise.resolve();
      if (!broken) return { fired, abort };
    } catch {
      // Not armed: the caller starts nothing.
    }
    abort.abort();
    return undefined;
  };

  /** Starts `task` under an armed timer; a timer that fails later counts as a timeout. */
  const race = async (timer: Timer, task: () => unknown) => {
    const call = Promise.resolve()
      .then(task)
      .then(
        (ok): Outcome => ({ ok }),
        (err: unknown): Outcome => ({ err }),
      );
    const first = await Promise.race([call, timer.fired]);
    timer.abort.abort();
    return { first, call };
  };

  /** One provider call; a call that outlives the timeout stalls the lane until it ends. */
  const execute = async (timer: Timer, item: Item, stamp?: number) => {
    try {
      try {
        // The start is counted the moment the provider call is made, never earlier.
        windows.start(item.kind);
      } catch (error) {
        if (!(error instanceof QuotaRefusedError)) throw error;
        // Not counted and nothing sent (the pass saw wait 0, so only a clock oddity gets here):
        // only this item fails, and its persisted slot is given back.
        if (stamp !== undefined) void giveBack(item.kind, stamp);
        return item.refuse('rate_limited');
      }
      const { first, call } = await race(timer, item.call);
      item.finish(first);
      if (first !== 'timeout') return;
      // Never a second call while this one may still reach Zalo: fail everything fast instead.
      stalled = true;
      refuseAll('stalled');
      try {
        options.onStall?.();
      } catch {
        // The supervisor's own failure must not keep the lane stalled once the call ends.
      }
      await call;
      stalled = false;
    } finally {
      timer.abort.abort();
      // Never throws: an unreadable clock or RNG gives the longest gap, never none.
      windows.ended(random());
    }
  };

  /** One pass: drops items that would wait too long, then runs the first ready item or sleeps. */
  const step = async () => {
    current = undefined;
    const at = deps.now();
    const wait = {
      send: windows.wait('send'),
      bulk: windows.wait('bulk'),
      lookup: windows.wait('lookup'),
    };
    for (const lane of PRIORITIES) {
      for (const item of [...lanes.get(lane)!]) {
        // Staff sends are refused only by a ceiling (all of them at once, so FIFO holds), never for
        // queueing behind each other. Other lanes: maxWaitMs bounds the whole stay in the queue.
        const waited = lane === 'manual' ? 0 : at - item.enqueuedAt;
        if (waited + wait[item.kind] > limits.maxWaitMs) {
          remove(item);
          item.refuse('rate_limited');
        }
      }
    }
    // First ready item by priority; lookups wait while a staff send is queued (never take its gap).
    const pending = queued();
    const staff = lanes.get('manual')!.length > 0;
    const eligible = pending.filter((i) => i.kind !== 'lookup' || !staff);
    const item = eligible.find((i) => wait[i.kind] <= 0);
    if (!item) {
      if (pending.length === 0) return;
      // Re-pick after the sleep, or once a command arrives or close() runs.
      const kinds = KINDS.filter((k) => eligible.some((i) => i.kind === k));
      wake = new AbortController();
      await deps.sleep(Math.min(...kinds.map((k) => wait[k])), wake.signal).catch(() => undefined);
      return;
    }
    remove(item);
    current = item;
    // Checked before the reservation (no slot spent on a dead session) and right before the call.
    if (closed || !connected()) return item.refuse(closed ? 'closed' : 'not_connected');
    const reserve = options.quota?.reserve;
    // Latest wall time the call may start: a reservation that takes longer is refused below.
    const reservedAt = deps.now();
    const stamp = deps.wall() + limits.sendTimeoutMs;
    if (reserve) {
      const reserving = await arm();
      // close() during the arm ticks: never reserve (a release might fail and over-count).
      const task = () => (closed ? Promise.reject() : reserve(quotaLists(item.kind), stamp));
      const reserved = reserving && (await race(reserving, task)).first;
      // Unbounded, hung or failed: nothing sent, retryable (a hung one landing later over-counts).
      if (typeof reserved !== 'object' || 'err' in reserved)
        return item.refuse(closed ? 'closed' : 'quota_unavailable');
    }
    // The call's timer before the final checks, so nothing runs between them and the call.
    const timer = await arm();
    // close() or a disconnect may have come during the reservation: nothing reached Zalo yet.
    const live = !closed && connected();
    if (!live || !timer || (reserve && deps.now() - reservedAt > limits.sendTimeoutMs)) {
      timer?.abort.abort();
      if (reserve) void giveBack(item.kind, stamp);
      return item.refuse(closed ? 'closed' : live ? 'quota_unavailable' : 'not_connected');
    }
    await execute(timer, item, reserve ? stamp : undefined);
  };

  const pump = async () => {
    if (running) return;
    running = true;
    try {
      while (!closed && queued().length > 0) await step();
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

  const failed = (c: SendCommand, error: SendErrorCode, retryable: boolean): SendResult => {
    const { tenantId, channelAccountId, externalMessageId } = c;
    return { status: 'failed', tenantId, channelAccountId, externalMessageId, error, retryable };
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
      enqueue(lane, {
        // Only staff replies may use the reserved 30% of each window.
        kind: lane === 'manual' ? 'send' : 'bulk',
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

  const lookup = (phone: string): Promise<U> =>
    new Promise<U>((resolve, reject) => {
      enqueue('lookup', {
        kind: 'lookup',
        call: () => inner.findUser(phone),
        finish: (o) =>
          o === 'timeout'
            ? reject(new LookupRejectedError('timeout'))
            : 'ok' in o
              ? resolve(o.ok as U)
              : reject(new LookupRejectedError('failed')),
        refuse: (e) => reject(new LookupRejectedError(e)),
      });
    });

  return {
    kind: inner.kind,
    start: async (scope) => {
      const parsed = accountScopeSchema.parse(scope);
      // Same tenant, account and kind (this lane's limits are for this channel kind only).
      if (parsed.kind !== inner.kind || (binding && !sameScope(binding, parsed))) {
        throw new Error('queue is bound to another account');
      }
      binding = parsed;
      try {
        await inner.start(parsed);
      } catch (error) {
        if (!account) binding = undefined;
        throw error;
      }
      // Bound only once the channel started: commands before that fail not_connected.
      account = parsed;
    },
    stop: () => inner.stop(),
    onEvent: (listener) => inner.onEvent(listener),
    downloadMedia: (ref, opts) => inner.downloadMedia(ref, opts),
    status: () => inner.status(),
    send,
    lookup,
    quota: () => windows.snapshot(),
    stalled: () => stalled,
    close: () => {
      closed = true;
      wake?.abort();
      refuseAll('closed');
    },
  };
}
