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
//
// Statuses carry only stable reason codes and close codes, never SDK error text or payloads.
import { sessionStatusSchema, type AccountScope, type SessionStatus } from '@spamkt/shared';

/** Seen in the spike: another web session took this account over. Restarting would fight it. */
export const TAKEN_OVER_CLOSE_CODES: readonly number[] = [3000, 3003];

export const PROBE_EVERY_MS = 60_000;
export const PROBE_TIMEOUT_MS = 20_000;
/** The spike waited 2 s after `connected` before asking for history. */
export const CATCH_UP_DELAY_MS = 2_000;
/** A `disconnected` without a new `connected` within this time is a failure, like a close. */
export const RECONNECT_TIMEOUT_MS = 120_000;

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
  'listener_closed' | 'probe_timeout' | 'probe_failed' | 'catch_up_timeout' | 'reconnect_timeout';

export interface SessionLifecycleOptions {
  account: AccountScope;
  /**
   * Asks the provider for recent history through the live socket (zca `requestOldMessages`). The
   * answer arrives later and must be passed to `historyReceived()`. Must not throw secrets.
   */
  requestHistory: () => void;
  /** Receives every status change, already validated against the shared schema. */
  report: (status: SessionStatus) => void;
  /** Called once when the session ends; the child maps it to its exit code. */
  end: (outcome: LifecycleOutcome) => void;
  now: () => number; // epoch milliseconds, UTC
  scheduler: Scheduler;
  probeEveryMs?: number;
  probeTimeoutMs?: number;
  catchUpDelayMs?: number;
  reconnectTimeoutMs?: number;
}

type Phase = 'idle' | 'awaiting_socket' | 'connected' | 'reconnecting' | 'ended';

export class SessionLifecycle {
  private readonly o: Required<SessionLifecycleOptions>;
  private phase: Phase = 'idle';
  private status: SessionStatus | null = null;
  private lastProbeAt: number | null = null;
  /** Time of the history request still waiting for an answer, or null. */
  private pendingSince: number | null = null;
  private timers = new Set<unknown>();

  constructor(options: SessionLifecycleOptions) {
    this.o = {
      probeEveryMs: PROBE_EVERY_MS,
      probeTimeoutMs: PROBE_TIMEOUT_MS,
      catchUpDelayMs: CATCH_UP_DELAY_MS,
      reconnectTimeoutMs: RECONNECT_TIMEOUT_MS,
      ...options,
    };
    for (const ms of [
      this.o.probeEveryMs,
      this.o.probeTimeoutMs,
      this.o.catchUpDelayMs,
      this.o.reconnectTimeoutMs,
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

  /** Login has started (saved session or QR). */
  begin(): void {
    if (this.phase !== 'idle') return;
    this.emit('connecting', null, null);
  }

  /** No usable saved session: the owner must scan a QR. */
  qrRequired(): void {
    if (this.phase !== 'idle') return;
    this.emit('qr_required', 'qr_required', null);
  }

  /** The SDK listener reports `connected` (first time or after its own reconnect). */
  socketConnected(): void {
    if (this.phase === 'ended') return;
    this.clearTimers();
    this.phase = 'awaiting_socket';
    this.lastProbeAt = null;
    this.pendingSince = null;
    this.emit('connecting', null, null);
    // Catch-up after EVERY connection: messages from the gap must not be lost (invariant 4).
    this.after(this.o.catchUpDelayMs, () => this.request('catch_up_timeout'));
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
    this.lastProbeAt = this.o.now();
    if (this.phase === 'awaiting_socket') {
      this.phase = 'connected';
      this.emit('connected', null, null);
    } else if (this.status) {
      // Later answers refresh `current()` without a report: statuses are emitted on change only.
      this.status = { ...this.status, lastProbeAt: new Date(this.lastProbeAt).toISOString() };
    }
    // Keep a steady cadence from the previous request, not from the answer.
    this.after(Math.max(0, sentAt + this.o.probeEveryMs - this.o.now()), () =>
      this.request('probe_timeout'),
    );
  }

  /** The SDK listener lost its socket but may reconnect by itself (zca `disconnected`). */
  socketDisconnected(closeCode: number | null): void {
    if (this.phase === 'ended' || this.phase === 'idle') return;
    if (this.isTakenOver(closeCode)) {
      this.socketClosed(closeCode);
      return;
    }
    this.clearTimers();
    this.pendingSince = null;
    this.phase = 'reconnecting';
    this.emit('disconnected', 'listener_disconnected', closeCode);
    this.after(this.o.reconnectTimeoutMs, () => this.fail('reconnect_timeout', closeCode));
  }

  /** The SDK listener closed for good (zca `closed`); it never comes back by itself. */
  socketClosed(closeCode: number | null): void {
    if (this.phase === 'ended') return;
    if (this.isTakenOver(closeCode)) {
      this.finish('taken_over', 'taken_over', closeCode, {
        kind: 'terminal',
        reason: 'taken_over',
        closeCode,
      });
      return;
    }
    this.fail('listener_closed', closeCode);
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
    this.emit(state, reason, closeCode);
    this.o.end(outcome);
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
    const { tenantId, channelAccountId, selfUid } = this.o.account;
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
