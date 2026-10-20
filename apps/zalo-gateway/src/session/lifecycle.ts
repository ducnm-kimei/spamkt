// Session lifecycle of one Zalo account (invariant 5, ADR 0001, spike items 1, 8, 9). It ports the
// spike's three liveness rules without importing zca-js: the child process feeds it listener events
// (`connected`, `disconnected`, `closed`, `old_messages`) and injects the history request, the clock
// and the timers. Not wired to any SDK yet; the session child activates it later in S0-10.
//
// - After every (re)connection: request history (catch-up). `connected` is reported only once the
//   socket answered that request, never on the SDK's own `connected` event (a dead socket can look
//   open, spike item 8).
// - Liveness probe every 60 s through the same socket; no answer within 20 s → the session failed.
// - Close 3000/3003 (Zalo Web opened elsewhere) is terminal `taken_over`: never restarted. Any other
//   close (1006 seen after 35 min – 7 h) is a failure: the child exits and the supervisor restarts it.
// - Every waiting state has a deadline: begin → first `connected`, `disconnected` → `connected`,
//   history request → answer. Missing it is a failure, so a session never hangs in `connecting`.
//
// Statuses carry only stable reason codes and close codes, never SDK error text or payloads.
import {
  accountScopeSchema,
  sessionStatusSchema,
  type AccountScope,
  type SessionStatus,
} from '@spamkt/shared';

/** Seen in the spike: another web session took this account over. Restarting would fight it. */
export const TAKEN_OVER_CLOSE_CODES: readonly number[] = [3000, 3003];

export const PROBE_EVERY_MS = 60_000;
export const PROBE_TIMEOUT_MS = 20_000;
/** The spike waited 2 s after `connected` before asking for history. */
export const CATCH_UP_DELAY_MS = 2_000;
/** A `disconnected` without a new `connected` within this time is a failure, like a close. */
export const RECONNECT_TIMEOUT_MS = 120_000;
/**
 * From `begin()` to the first `connected`. A saved session logged in within ~11 s in the spike. It
 * also bounds a QR login: a child that waits for a scan passes a longer `connectTimeoutMs`.
 */
export const CONNECT_TIMEOUT_MS = 120_000;

/** Timer surface injected so tests drive time; `systemScheduler` is the real one. */
export interface Scheduler {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemScheduler: Scheduler = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Why the session ended. `restart`: the child exits non-zero and the supervisor restarts it with
 * backoff (a saved session logs back in without a QR). `terminal`: the supervisor must not restart;
 * the owner has to act (taken over by another device).
 */
export type LifecycleOutcome =
  | { kind: 'restart'; reason: FailureReason; closeCode: number | null }
  | { kind: 'terminal'; reason: 'taken_over'; closeCode: number };

export type FailureReason =
  | 'listener_closed'
  | 'probe_timeout'
  | 'probe_failed'
  | 'catch_up_timeout'
  | 'reconnect_timeout'
  | 'connect_timeout';

export interface SessionLifecycleOptions {
  account: AccountScope;
  /**
   * Asks the provider for recent history through the live socket (zca `requestOldMessages`). The
   * answer arrives later and must be passed to `historyReceived()`. Must not throw secrets.
   */
  requestHistory: () => void;
  /** Receives every status change, already validated against the shared schema. */
  report: (status: SessionStatus) => void;
  /** Called exactly once when the session ends, even if `report` threw; maps to the exit code. */
  end: (outcome: LifecycleOutcome) => void;
  now: () => number; // epoch milliseconds, UTC
  scheduler: Scheduler;
  /** Delays: `undefined` (unset config) keeps the default. */
  probeEveryMs?: number | undefined;
  probeTimeoutMs?: number | undefined;
  catchUpDelayMs?: number | undefined;
  reconnectTimeoutMs?: number | undefined;
  connectTimeoutMs?: number | undefined;
}

type Phase = 'idle' | 'starting' | 'awaiting_socket' | 'connected' | 'reconnecting' | 'ended';

/** Close codes come from the SDK: anything but an integer (e.g. `undefined`) is "no code". */
function toCloseCode(code: unknown): number | null {
  return typeof code === 'number' && Number.isInteger(code) ? code : null;
}

export class SessionLifecycle {
  private readonly o: Required<Omit<SessionLifecycleOptions, 'account'>>;
  private readonly account: AccountScope;
  private phase: Phase = 'idle';
  private status: SessionStatus | null = null;
  private lastProbeAt: number | null = null;
  /** Time of the history request still waiting for an answer, or null. */
  private pendingSince: number | null = null;
  /** Last close code of a `disconnected` still waiting for `connected`. */
  private lastCloseCode: number | null = null;
  private timers = new Set<unknown>();

  constructor(options: SessionLifecycleOptions) {
    // A bad scope would only surface later, when a status fails the schema inside finish().
    this.account = accountScopeSchema.parse(options.account);
    this.o = {
      requestHistory: options.requestHistory,
      report: options.report,
      end: options.end,
      now: options.now,
      scheduler: options.scheduler,
      probeEveryMs: options.probeEveryMs ?? PROBE_EVERY_MS,
      probeTimeoutMs: options.probeTimeoutMs ?? PROBE_TIMEOUT_MS,
      catchUpDelayMs: options.catchUpDelayMs ?? CATCH_UP_DELAY_MS,
      reconnectTimeoutMs: options.reconnectTimeoutMs ?? RECONNECT_TIMEOUT_MS,
      connectTimeoutMs: options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
    };
    for (const ms of [
      this.o.probeEveryMs,
      this.o.probeTimeoutMs,
      this.o.catchUpDelayMs,
      this.o.reconnectTimeoutMs,
      this.o.connectTimeoutMs,
    ]) {
      if (!Number.isFinite(ms) || ms < 0) throw new RangeError('lifecycle delays must be >= 0');
    }
    if (this.o.probeTimeoutMs >= this.o.probeEveryMs) {
      throw new RangeError('probe timeout must be shorter than the probe interval');
    }
  }

  /** The last reported status, or null before `begin`. */
  current(): SessionStatus | null {
    return this.status;
  }

  get ended(): boolean {
    return this.phase === 'ended';
  }

  /** Login has started (saved session or QR); the first `connected` must follow in time. */
  begin(): void {
    if (this.phase !== 'idle') return;
    this.phase = 'starting';
    // Timers are armed before reporting: a re-entrant `report` that stops us then clears them.
    this.after(this.o.connectTimeoutMs, () => this.fail('connect_timeout', this.lastCloseCode));
    this.emit('connecting', null, null);
  }

  /** No usable saved session: the owner must scan a QR. */
  qrRequired(): void {
    if (this.phase !== 'idle' && this.phase !== 'starting') return;
    this.emit('qr_required', 'qr_required', null);
  }

  /** The SDK listener reports `connected` (first time or after its own reconnect). */
  socketConnected(): void {
    if (this.phase === 'ended') return;
    this.clearTimers();
    this.phase = 'awaiting_socket';
    this.lastProbeAt = null;
    this.pendingSince = null;
    this.lastCloseCode = null;
    // Catch-up after EVERY connection: messages from the gap must not be lost (invariant 4).
    this.after(this.o.catchUpDelayMs, () => this.request('catch_up_timeout'));
    this.emit('connecting', null, null);
  }

  /**
   * The socket answered a history request (zca `old_messages`). Only an answer to a request made in
   * the current connection counts; the messages themselves go to the event pipeline, not here.
   */
  historyReceived(): void {
    if (this.pendingSince === null) return;
    if (this.phase !== 'awaiting_socket' && this.phase !== 'connected') return;
    const sentAt = this.pendingSince;
    this.pendingSince = null;
    this.clearTimers();
    const now = this.o.now();
    this.lastProbeAt = now;
    // Keep a steady cadence from the previous request, not from the answer.
    this.after(Math.max(0, sentAt + this.o.probeEveryMs - now), () =>
      this.request('probe_timeout'),
    );
    if (this.phase === 'awaiting_socket') {
      this.phase = 'connected';
      this.emit('connected', null, null);
    } else if (this.status) {
      // Later answers refresh `current()` without a report (statuses are emitted on change only);
      // `at` moves with `lastProbeAt` so the snapshot never looks older than its last probe.
      const iso = new Date(now).toISOString();
      this.status = { ...this.status, lastProbeAt: iso, at: iso };
    }
  }

  /** The SDK listener lost its socket but may reconnect by itself (zca `disconnected`). */
  socketDisconnected(closeCode?: number | null): void {
    const code = toCloseCode(closeCode);
    if (this.phase === 'ended') return;
    // Before the idle/starting checks: a takeover during login is terminal too.
    if (this.isTakenOver(code)) {
      this.socketClosed(code);
      return;
    }
    if (this.phase === 'idle') return;
    this.lastCloseCode = code;
    // During login the connect deadline keeps running; the session is still `connecting`.
    if (this.phase === 'starting') return;
    if (this.phase !== 'reconnecting') {
      // Only the transition arms the deadline: zca re-emits `disconnected` after each failed retry,
      // and re-arming would push the deadline out forever.
      this.clearTimers();
      this.pendingSince = null;
      this.phase = 'reconnecting';
      this.after(this.o.reconnectTimeoutMs, () =>
        this.fail('reconnect_timeout', this.lastCloseCode),
      );
    } else if (this.status?.state === 'disconnected' && this.status.closeCode === code) {
      return; // same status again: nothing new to report
    }
    this.emit('disconnected', 'listener_disconnected', code);
  }

  /** The SDK listener closed for good (zca `closed`); it never comes back by itself. */
  socketClosed(closeCode?: number | null): void {
    const code = toCloseCode(closeCode);
    if (this.phase === 'ended') return;
    if (this.isTakenOver(code)) {
      this.finish('taken_over', 'taken_over', code, {
        kind: 'terminal',
        reason: 'taken_over',
        closeCode: code,
      });
      return;
    }
    this.fail('listener_closed', code);
  }

  /** Planned shutdown: clears every timer; later events are ignored and nothing is reported. */
  stop(): void {
    this.clearTimers();
    this.pendingSince = null;
    this.phase = 'ended';
  }

  private isTakenOver(code: number | null): code is number {
    return code !== null && TAKEN_OVER_CLOSE_CODES.includes(code);
  }

  /** Sends one history request and arms its timeout. */
  private request(onTimeout: 'catch_up_timeout' | 'probe_timeout'): void {
    if (this.phase !== 'awaiting_socket' && this.phase !== 'connected') return;
    const sentAt = this.o.now();
    this.pendingSince = sentAt;
    try {
      this.o.requestHistory();
    } catch {
      // The SDK error text may hold request details: only the stable code leaves this module.
      this.fail('probe_failed', null);
      return;
    }
    // The SDK may answer (or close) synchronously: arm the timeout only if still waiting.
    if (this.ended || this.pendingSince !== sentAt) return;
    this.after(this.o.probeTimeoutMs, () => this.fail(onTimeout, null));
  }

  private fail(reason: FailureReason, closeCode: number | null): void {
    this.finish('disconnected', reason, closeCode, { kind: 'restart', reason, closeCode });
  }

  private finish(
    state: 'disconnected' | 'taken_over',
    reason: string,
    closeCode: number | null,
    outcome: LifecycleOutcome,
  ): void {
    if (this.phase === 'ended') return;
    this.stop();
    try {
      this.emit(state, reason, closeCode);
    } finally {
      // The outcome must reach the child even if reporting failed, or the session hangs offline.
      this.o.end(outcome);
    }
  }

  private after(ms: number, fn: () => void): void {
    const handle = this.o.scheduler.setTimeout(() => {
      this.timers.delete(handle);
      fn();
    }, ms);
    this.timers.add(handle);
  }

  private clearTimers(): void {
    for (const handle of this.timers) this.o.scheduler.clearTimeout(handle);
    this.timers.clear();
  }

  private emit(state: SessionStatus['state'], reason: string | null, closeCode: number | null) {
    const { tenantId, channelAccountId, selfUid } = this.account;
    const iso = (ms: number) => new Date(ms).toISOString();
    // A schema violation here is a lifecycle bug: throwing beats reporting a wrong state.
    this.status = sessionStatusSchema.parse({
      tenantId,
      channelAccountId,
      state,
      selfUid: selfUid ?? null,
      reason,
      closeCode,
      lastProbeAt: this.lastProbeAt === null ? null : iso(this.lastProbeAt),
      at: iso(this.o.now()),
    });
    this.o.report(this.status);
  }
}
