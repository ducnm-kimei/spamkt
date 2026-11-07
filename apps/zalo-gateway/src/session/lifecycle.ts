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
// - One "unconfirmed since" deadline, armed by the first event (begin, QR, SDK connected/drop) or
//   when a confirmed session drops or reconnects, cleared only by a history answer: an SDK
//   `connected` never clears it, so a flapping socket still times out. The first qrRequired()
//   swaps it for the longer QR deadline; begin() after it changes nothing. A history request has
//   its own deadline. Every answered probe is reported (heartbeat). After the end nothing is
//   reported except the final status; a failing final report goes to `onError`, never thrown.
//
// Statuses carry only stable reason codes and close codes, never SDK error text or payloads.
import {
  accountScopeSchema,
  sessionStatusSchema,
  type AccountScope,
  type SessionStatus,
} from '@spamkt/shared';

/** Another web session took this account over (spike). Restarting would fight it. */
export const TAKEN_OVER_CLOSE_CODES: readonly number[] = [3000, 3003];

export const PROBE_EVERY_MS = 60_000;
export const PROBE_TIMEOUT_MS = 20_000;
export const CATCH_UP_DELAY_MS = 2_000;
export const RECONNECT_TIMEOUT_MS = 120_000;
/** From `begin()` to the first confirmed connection (a saved session took ~11 s in the spike). */
export const CONNECT_TIMEOUT_MS = 120_000;
/** From the first `qrRequired()` to a confirmed connection: the owner opens Zalo and scans. */
export const QR_TIMEOUT_MS = 5 * 60_000;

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
  | 'connect_timeout'
  | 'qr_timeout';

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
  now: () => number; // epoch milliseconds, UTC: only for the reported ISO timestamps
  /** Monotonic milliseconds for scheduling (a wall-clock step must not move a probe). */
  monotonicNow?: (() => number) | undefined;
  scheduler: Scheduler;
  /** `requestHistory` or the final report threw: gets only the error's name, never its message. */
  onError?: ((errorName: string) => void) | undefined;
  /** Delays in ms, 1 .. 2^31-1 (setTimeout's range); `undefined` keeps the default. */
  probeEveryMs?: number | undefined;
  probeTimeoutMs?: number | undefined;
  catchUpDelayMs?: number | undefined;
  reconnectTimeoutMs?: number | undefined;
  connectTimeoutMs?: number | undefined;
  qrTimeoutMs?: number | undefined;
}

/** Created before `setTimeout`, so a synchronous scheduler finds it (no TDZ). */
interface Timer {
  handle?: unknown;
}

type Phase = 'idle' | 'starting' | 'awaiting_socket' | 'connected' | 'reconnecting' | 'ended';

/** WebSocket close codes the core stores (its DB CHECK); the gateway and the shared schema agree. */
export const CLOSE_CODE_MIN = 1000;
export const CLOSE_CODE_MAX = 4999;

/** Anything but an integer close code in 1000-4999 from the SDK (`undefined`, 1, 5000) is "no code". */
export function toCloseCode(code: unknown): number | null {
  return typeof code === 'number' &&
    Number.isInteger(code) &&
    code >= CLOSE_CODE_MIN &&
    code <= CLOSE_CODE_MAX
    ? code
    : null;
}

export class SessionLifecycle {
  private readonly o: Required<
    Omit<SessionLifecycleOptions, 'account' | 'monotonicNow' | 'onError'>
  >;
  private readonly mono: () => number;
  private readonly onError: ((errorName: string) => void) | undefined;
  private readonly account: AccountScope;
  private phase: Phase = 'idle';
  private status: SessionStatus | null = null;
  private lastProbeAt: number | null = null;
  /** Monotonic time of the history request still waiting for an answer, or null. */
  private pendingSince: number | null = null;
  /** Last close code seen while the connection is unconfirmed. */
  private lastCloseCode: number | null = null;
  private timers = new Set<Timer>();
  /** The "unconfirmed since" deadline; only a confirming history answer (or the end) clears it. */
  private deadline: Timer | null = null;
  private qrDeadline = false;
  /** The last status has not reached `report` successfully: never deduplicate against it. */
  private unreported = false;

  constructor(options: SessionLifecycleOptions) {
    this.account = accountScopeSchema.parse(options.account); // fail now, not inside finish()
    // Node clamps a delay above 2^31-1 to 1 ms: a "disabled" timeout would fire at once, in a loop.
    const delay = (ms: number | undefined, fallback: number) => {
      const v = ms ?? fallback;
      if (!(v >= 1 && v <= 2_147_483_647)) throw new RangeError('lifecycle delay out of range');
      return v;
    };
    this.o = {
      requestHistory: options.requestHistory,
      report: options.report,
      end: options.end,
      now: options.now,
      scheduler: options.scheduler,
      probeEveryMs: delay(options.probeEveryMs, PROBE_EVERY_MS),
      probeTimeoutMs: delay(options.probeTimeoutMs, PROBE_TIMEOUT_MS),
      catchUpDelayMs: delay(options.catchUpDelayMs, CATCH_UP_DELAY_MS),
      reconnectTimeoutMs: delay(options.reconnectTimeoutMs, RECONNECT_TIMEOUT_MS),
      connectTimeoutMs: delay(options.connectTimeoutMs, CONNECT_TIMEOUT_MS),
      qrTimeoutMs: delay(options.qrTimeoutMs, QR_TIMEOUT_MS),
    };
    this.mono = options.monotonicNow ?? (() => performance.now());
    this.onError = options.onError;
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
    this.start();
    // Timers are armed before reporting: a re-entrant `report` that stops us then clears them.
    this.emit('connecting', null, null);
  }

  /** No usable saved session: the owner must scan a QR. The first call starts the QR deadline. */
  qrRequired(): void {
    this.start();
    if (this.phase !== 'starting') return;
    if (!this.qrDeadline) {
      this.qrDeadline = true;
      this.armDeadline(this.o.qrTimeoutMs, 'qr_timeout');
    }
    this.emit('qr_required', 'qr_required', null);
  }

  /** The SDK listener reports `connected` (first time or after its own reconnect). */
  socketConnected(): void {
    this.start();
    if (this.ended) return;
    // The unconfirmed deadline keeps running: only a history answer proves this socket works.
    this.clearTimers(false);
    // A confirmed session reconnecting without a drop (duplicate or flapping emit) is unconfirmed.
    if (!this.deadline) this.armDeadline(this.o.reconnectTimeoutMs, 'reconnect_timeout');
    if (this.ended) return;
    this.phase = 'awaiting_socket';
    this.lastProbeAt = null;
    this.pendingSince = null;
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
    this.clearTimers(); // confirmed: the unconfirmed deadline goes too
    this.lastCloseCode = null;
    this.qrDeadline = false;
    this.lastProbeAt = this.o.now();
    this.phase = 'connected'; // before scheduling: a synchronous probe may end the session
    // Keep a steady cadence from the previous request, not from the answer.
    this.after(Math.max(0, sentAt + this.o.probeEveryMs - this.mono()), () =>
      this.request('probe_timeout'),
    );
    // Every answer is reported (heartbeat): fresh `lastProbeAt`, and a lost report is repaired.
    this.emit('connected', null, null);
  }

  /** The SDK listener lost its socket but may reconnect by itself (zca `disconnected`). */
  socketDisconnected(closeCode?: number | null): void {
    const code = toCloseCode(closeCode);
    if (this.phase === 'ended') return;
    // First: a takeover during login is terminal too.
    if (this.isTakenOver(code)) {
      this.socketClosed(code);
      return;
    }
    this.start();
    if (this.ended) return;
    this.lastCloseCode = code;
    // During login the connect deadline keeps running; the session is still `connecting`.
    if (this.phase === 'starting') return;
    if (this.phase !== 'reconnecting') {
      this.clearTimers(false);
      this.pendingSince = null;
      this.phase = 'reconnecting';
      // Never re-armed while unconfirmed: zca re-emits `disconnected` after each failed retry and
      // a flapping socket re-emits `connected`; either would push the deadline out forever.
      if (!this.deadline) this.armDeadline(this.o.reconnectTimeoutMs, 'reconnect_timeout');
    } else if (
      !this.unreported &&
      this.status?.state === 'disconnected' &&
      this.status.closeCode === code
    ) {
      return; // same status again, already reported: nothing new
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
    this.clearTimers(true);
    this.pendingSince = null;
    this.phase = 'ended';
  }

  private isTakenOver(code: number | null): code is number {
    return code !== null && TAKEN_OVER_CLOSE_CODES.includes(code);
  }

  /** Sends one history request and arms its timeout. */
  private request(onTimeout: 'catch_up_timeout' | 'probe_timeout'): void {
    if (this.phase !== 'awaiting_socket' && this.phase !== 'connected') return;
    const sentAt = this.mono();
    this.pendingSince = sentAt;
    try {
      this.o.requestHistory();
    } catch (err) {
      // The SDK error text may hold request details: only its name and a stable code leave here.
      this.diagnose(err);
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
    // Never thrown into a timer or the SDK listener: the child must still exit through `end`.
    try {
      this.emit(state, reason, closeCode, true);
    } catch (err) {
      this.diagnose(err);
    }
    this.o.end(outcome);
  }

  /** Only the error's name leaves: SDK/report error text may hold request details. */
  private diagnose(err: unknown): void {
    try {
      this.onError?.(err instanceof Error ? err.name : typeof err);
    } catch {
      // A broken diagnostics hook must not stop the lifecycle.
    }
  }

  /** Any first event starts the login: the connect deadline applies with or without begin(). */
  private start(): void {
    if (this.phase !== 'idle') return;
    this.phase = 'starting';
    this.armDeadline(this.o.connectTimeoutMs, 'connect_timeout');
  }

  private armDeadline(ms: number, reason: FailureReason): void {
    if (this.deadline) this.cancel(this.deadline);
    const timer = this.after(ms, () => this.fail(reason, this.lastCloseCode));
    if (this.timers.has(timer)) this.deadline = timer; // not already fired by a sync scheduler
  }

  private after(ms: number, fn: () => void): Timer {
    const timer: Timer = {};
    this.timers.add(timer); // before scheduling: a synchronous scheduler fires immediately
    timer.handle = this.o.scheduler.setTimeout(() => {
      if (!this.timers.delete(timer)) return; // cleared meanwhile
      if (timer === this.deadline) this.deadline = null;
      fn();
    }, ms);
    return timer;
  }

  private cancel(timer: Timer): void {
    if (this.timers.delete(timer)) this.o.scheduler.clearTimeout(timer.handle);
    if (timer === this.deadline) this.deadline = null;
  }

  /** `includeDeadline: false` keeps the unconfirmed deadline running. */
  private clearTimers(includeDeadline = true): void {
    for (const timer of [...this.timers]) {
      if (includeDeadline || timer !== this.deadline) this.cancel(timer);
    }
  }

  private emit(
    state: SessionStatus['state'],
    reason: string | null,
    closeCode: number | null,
    final = false,
  ) {
    if (this.ended && !final) return; // ended meanwhile (synchronous timer or re-entrant report)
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
    this.unreported = true;
    this.o.report(this.status);
    this.unreported = false;
  }
}
