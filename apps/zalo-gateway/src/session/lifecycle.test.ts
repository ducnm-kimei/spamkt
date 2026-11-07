import { sessionStatusSchema, type AccountScope, type SessionStatus } from '@spamkt/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CATCH_UP_DELAY_MS,
  CONNECT_TIMEOUT_MS,
  PROBE_EVERY_MS,
  PROBE_TIMEOUT_MS,
  QR_TIMEOUT_MS,
  RECONNECT_TIMEOUT_MS,
  SessionLifecycle,
  systemScheduler,
  type LifecycleOutcome,
  type Scheduler,
  type SessionLifecycleOptions,
  toCloseCode,
} from './lifecycle.js';

const account: AccountScope = {
  tenantId: '0190f5c1-0000-7000-8000-000000000001',
  channelAccountId: '0190f5c1-0000-7000-8000-000000000002',
  kind: 'zalo_personal',
  selfUid: '1234567890',
};

const T0 = Date.UTC(2026, 9, 20, 1, 0, 0);

function setup(overrides: Partial<SessionLifecycleOptions> = {}) {
  const statuses: SessionStatus[] = [];
  const outcomes: LifecycleOutcome[] = [];
  const requestHistory = vi.fn<() => void>();
  const lifecycle = new SessionLifecycle({
    account,
    requestHistory,
    report: (s) => statuses.push(s),
    end: (o) => outcomes.push(o),
    now: () => Date.now(),
    monotonicNow: () => Date.now(),
    scheduler: systemScheduler,
    ...overrides,
  });
  const states = () => statuses.map((s) => s.state);
  /** Connects and answers the catch-up request, leaving the session `connected`. */
  const connect = () => {
    lifecycle.socketConnected();
    vi.advanceTimersByTime(CATCH_UP_DELAY_MS);
    lifecycle.historyReceived();
  };
  return { lifecycle, statuses, outcomes, requestHistory, states, connect };
}

describe('SessionLifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports connecting and qr_required during login', () => {
    const { lifecycle, states, statuses } = setup();
    expect(lifecycle.current()).toBeNull();
    lifecycle.begin();
    lifecycle.qrRequired();
    expect(states()).toEqual(['connecting', 'qr_required']);
    expect(statuses[1]).toMatchObject({
      reason: 'qr_required',
      closeCode: null,
      lastProbeAt: null,
    });
  });

  it('requests history after connecting and claims connected only after the socket answers', () => {
    const { lifecycle, requestHistory, states, statuses } = setup();
    lifecycle.socketConnected();
    expect(states()).toEqual(['connecting']);
    expect(requestHistory).not.toHaveBeenCalled();

    vi.advanceTimersByTime(CATCH_UP_DELAY_MS);
    expect(requestHistory).toHaveBeenCalledTimes(1);
    expect(states()).toEqual(['connecting']); // asked, but no answer yet

    lifecycle.historyReceived();
    expect(states()).toEqual(['connecting', 'connected']);
    expect(statuses[1]).toEqual({
      tenantId: account.tenantId,
      channelAccountId: account.channelAccountId,
      state: 'connected',
      selfUid: account.selfUid,
      reason: null,
      closeCode: null,
      lastProbeAt: new Date(T0 + CATCH_UP_DELAY_MS).toISOString(),
      at: new Date(T0 + CATCH_UP_DELAY_MS).toISOString(),
    });
  });

  it('ignores an answer that no request of this connection asked for', () => {
    const { lifecycle, states } = setup();
    lifecycle.historyReceived(); // before any connection
    lifecycle.socketConnected();
    lifecycle.historyReceived(); // catch-up not sent yet
    expect(states()).toEqual(['connecting']);
  });

  it('fails when the catch-up request gets no answer', () => {
    const { lifecycle, outcomes, states } = setup();
    lifecycle.socketConnected();
    vi.advanceTimersByTime(CATCH_UP_DELAY_MS + PROBE_TIMEOUT_MS - 1);
    expect(outcomes).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(outcomes).toEqual([{ kind: 'restart', reason: 'catch_up_timeout', closeCode: null }]);
    expect(states()).toEqual(['connecting', 'disconnected']);
  });

  it('probes every 60 s through the socket and refreshes lastProbeAt', () => {
    const { lifecycle, requestHistory, connect, statuses } = setup();
    connect();
    const firstAt = T0 + CATCH_UP_DELAY_MS;
    vi.advanceTimersByTime(PROBE_EVERY_MS - 1);
    expect(requestHistory).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(requestHistory).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(5_000);
    lifecycle.historyReceived();
    // Every answered probe is reported (heartbeat) with a fresh lastProbeAt.
    expect(statuses).toHaveLength(3);
    expect(statuses[2]).toBe(lifecycle.current());
    expect(statuses[2]?.state).toBe('connected');
    expect(lifecycle.current()?.lastProbeAt).toBe(
      new Date(firstAt + PROBE_EVERY_MS + 5_000).toISOString(),
    );
    // `at` moves with the probe: the snapshot never looks older than its last probe.
    expect(lifecycle.current()?.at).toBe(lifecycle.current()?.lastProbeAt);
    expect(sessionStatusSchema.safeParse(lifecycle.current()).success).toBe(true);

    // Steady cadence from the previous request, not from the answer.
    vi.advanceTimersByTime(PROBE_EVERY_MS - 5_000);
    expect(requestHistory).toHaveBeenCalledTimes(3);
  });

  it('fails after 20 s without an answer to a probe (dead socket still looking open)', () => {
    const { connect, outcomes, states, requestHistory } = setup();
    connect();
    vi.advanceTimersByTime(PROBE_EVERY_MS + PROBE_TIMEOUT_MS - 1);
    expect(outcomes).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(outcomes).toEqual([{ kind: 'restart', reason: 'probe_timeout', closeCode: null }]);
    expect(states()).toEqual(['connecting', 'connected', 'disconnected']);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10 * PROBE_EVERY_MS);
    expect(requestHistory).toHaveBeenCalledTimes(2);
  });

  it('fails with a stable code, not the SDK error, when the history request throws', () => {
    const requestHistory = vi.fn(() => {
      throw new Error('cookie=secret-value');
    });
    const { lifecycle, outcomes, statuses } = setup({ requestHistory });
    lifecycle.socketConnected();
    vi.advanceTimersByTime(CATCH_UP_DELAY_MS);
    expect(outcomes).toEqual([{ kind: 'restart', reason: 'probe_failed', closeCode: null }]);
    expect(JSON.stringify(statuses)).not.toContain('secret');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('handles an answer delivered synchronously by the request', () => {
    const ref: { current?: SessionLifecycle } = {};
    const t = setup({ requestHistory: () => ref.current?.historyReceived() });
    ref.current = t.lifecycle;
    t.lifecycle.socketConnected();
    vi.advanceTimersByTime(CATCH_UP_DELAY_MS + 5 * PROBE_EVERY_MS);
    expect(t.outcomes).toEqual([]);
    expect(t.states()).toEqual(['connecting', ...Array<string>(6).fill('connected')]);
  });

  it('requests history again after every reconnection', () => {
    const { lifecycle, requestHistory, connect, states } = setup();
    connect();
    lifecycle.socketDisconnected(1006);
    expect(lifecycle.current()).toMatchObject({
      state: 'disconnected',
      reason: 'listener_disconnected',
      closeCode: 1006,
    });
    // No probe while disconnected.
    vi.advanceTimersByTime(PROBE_EVERY_MS);
    expect(requestHistory).toHaveBeenCalledTimes(1);

    lifecycle.socketConnected();
    vi.advanceTimersByTime(CATCH_UP_DELAY_MS);
    expect(requestHistory).toHaveBeenCalledTimes(2);
    expect(states().at(-1)).toBe('connecting');
    lifecycle.historyReceived();
    expect(states()).toEqual([
      'connecting',
      'connected',
      'disconnected',
      'connecting',
      'connected',
    ]);
  });

  it('fails when the SDK does not reconnect in time', () => {
    const { lifecycle, connect, outcomes } = setup();
    connect();
    lifecycle.socketDisconnected(null);
    vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS);
    expect(outcomes).toEqual([{ kind: 'restart', reason: 'reconnect_timeout', closeCode: null }]);
  });

  it.each([1006, 1000, 4000, null])('close %s → failure so the supervisor restarts', (code) => {
    const { lifecycle, connect, outcomes, statuses } = setup();
    connect();
    lifecycle.socketClosed(code);
    expect(outcomes).toEqual([{ kind: 'restart', reason: 'listener_closed', closeCode: code }]);
    expect(statuses.at(-1)).toMatchObject({
      state: 'disconnected',
      reason: 'listener_closed',
      closeCode: code,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  // The core stores close codes under CHECK 1000-4999: anything else would dead-letter the status.
  it.each([0, 1, 999, 5000, 65_535, -1006, 1006.5, Number.NaN])(
    'close code %s outside 1000-4999 → no code',
    (code) => {
      expect(toCloseCode(code)).toBeNull();
      const { lifecycle, connect, outcomes, statuses } = setup();
      connect();
      lifecycle.socketClosed(code);
      expect(outcomes).toEqual([{ kind: 'restart', reason: 'listener_closed', closeCode: null }]);
      expect(statuses.at(-1)).toMatchObject({ state: 'disconnected', closeCode: null });
    },
  );

  it.each([1000, 1006, 3000, 4999])('close code %s is kept', (code) => {
    expect(toCloseCode(code)).toBe(code);
  });

  it.each([3000, 3003])('close %s → terminal taken_over, never reconnects', (code) => {
    const { lifecycle, connect, outcomes, statuses, requestHistory } = setup();
    connect();
    lifecycle.socketClosed(code);
    expect(outcomes).toEqual([{ kind: 'terminal', reason: 'taken_over', closeCode: code }]);
    expect(statuses.at(-1)).toMatchObject({
      state: 'taken_over',
      reason: 'taken_over',
      closeCode: code,
    });
    expect(lifecycle.ended).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    // A late reconnect from the SDK must not start a fight with the other device.
    lifecycle.socketConnected();
    lifecycle.socketClosed(1006);
    vi.advanceTimersByTime(10 * PROBE_EVERY_MS);
    expect(requestHistory).toHaveBeenCalledTimes(1);
    expect(outcomes).toHaveLength(1);
    expect(statuses.at(-1)?.state).toBe('taken_over');
  });

  it.each([3000, 3003])('disconnect %s is treated as a takeover too', (code) => {
    const { lifecycle, connect, outcomes } = setup();
    connect();
    lifecycle.socketDisconnected(code);
    expect(outcomes).toEqual([{ kind: 'terminal', reason: 'taken_over', closeCode: code }]);
  });

  it('ends only once', () => {
    const { lifecycle, connect, outcomes } = setup();
    connect();
    lifecycle.socketClosed(1006);
    lifecycle.socketClosed(3000);
    lifecycle.socketDisconnected(1006);
    expect(outcomes).toHaveLength(1);
  });

  it('stop clears every timer and silences later events', () => {
    const { lifecycle, connect, outcomes, statuses, requestHistory } = setup();
    connect();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    lifecycle.stop();
    expect(vi.getTimerCount()).toBe(0);
    lifecycle.socketClosed(1006);
    lifecycle.socketConnected();
    vi.advanceTimersByTime(10 * PROBE_EVERY_MS);
    expect(outcomes).toEqual([]);
    expect(statuses).toHaveLength(2);
    expect(requestHistory).toHaveBeenCalledTimes(1);
  });

  it('reports schema-valid statuses only', () => {
    const { lifecycle, connect, statuses } = setup();
    lifecycle.begin();
    connect();
    lifecycle.socketDisconnected(1006);
    lifecycle.socketClosed(3003);
    expect(statuses.length).toBe(5);
    for (const s of statuses) expect(sessionStatusSchema.safeParse(s).success).toBe(true);
  });

  it('uses the injected scheduler and clock', () => {
    const pending: { fn: () => void; ms: number; cleared: boolean }[] = [];
    const scheduler: Scheduler = {
      setTimeout: (fn, ms) => {
        const t = { fn, ms, cleared: false };
        pending.push(t);
        return t;
      },
      clearTimeout: (h) => {
        (h as { cleared: boolean }).cleared = true;
      },
    };
    let clock = 1_000;
    let mono = 50;
    const { lifecycle, requestHistory, outcomes } = setup({
      scheduler,
      now: () => clock,
      monotonicNow: () => mono,
    });
    lifecycle.socketConnected();
    // The first event starts the login: connect deadline, then the catch-up.
    expect(pending.map((t) => t.ms)).toEqual([CONNECT_TIMEOUT_MS, CATCH_UP_DELAY_MS]);
    pending[1]?.fn();
    expect(requestHistory).toHaveBeenCalledTimes(1);
    expect(pending[2]?.ms).toBe(PROBE_TIMEOUT_MS);
    clock += 3_000;
    mono += 3_000;
    lifecycle.historyReceived();
    expect(pending[0]?.cleared).toBe(true);
    expect(pending[2]?.cleared).toBe(true);
    expect(pending[3]?.ms).toBe(PROBE_EVERY_MS - 3_000);
    expect(lifecycle.current()?.lastProbeAt).toBe(new Date(4_000).toISOString());
    expect(outcomes).toEqual([]);
  });

  it('schedules probes on the monotonic clock: a wall-clock step back does not delay them', () => {
    let wall = T0;
    let mono = 0;
    const { lifecycle, requestHistory } = setup({ now: () => wall, monotonicNow: () => mono });
    lifecycle.socketConnected();
    vi.advanceTimersByTime(CATCH_UP_DELAY_MS);
    expect(requestHistory).toHaveBeenCalledTimes(1);
    wall -= 60 * 60_000; // NTP steps the wall clock back 1 h while the answer is in flight
    mono += 3_000;
    lifecycle.historyReceived();
    expect(lifecycle.current()?.lastProbeAt).toBe(new Date(wall).toISOString());
    vi.advanceTimersByTime(PROBE_EVERY_MS - 3_000);
    expect(requestHistory).toHaveBeenCalledTimes(2);
  });

  it('rejects inconsistent delays', () => {
    expect(() => setup({ probeTimeoutMs: PROBE_EVERY_MS })).toThrow(RangeError);
    expect(() => setup({ catchUpDelayMs: -1 })).toThrow(RangeError);
    expect(() => setup({ reconnectTimeoutMs: Number.NaN })).toThrow(RangeError);
    // setTimeout clamps anything above 2^31-1 ms to 1 ms; 0 would fire at once.
    expect(() => setup({ qrTimeoutMs: 2 ** 31 })).toThrow(RangeError);
    expect(() => setup({ connectTimeoutMs: 3_000_000_000 })).toThrow(RangeError);
    expect(() => setup({ connectTimeoutMs: 0 })).toThrow(RangeError);
    expect(() => setup({ catchUpDelayMs: 0 })).toThrow(RangeError);
    expect(() => setup({ reconnectTimeoutMs: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(() => setup({ qrTimeoutMs: 2 ** 31 - 1 })).not.toThrow();
  });
  describe('deadlines', () => {
    it('repeated disconnects do not extend the reconnect deadline or repeat the status', () => {
      const { lifecycle, connect, outcomes, statuses } = setup();
      connect();
      lifecycle.socketDisconnected(1006);
      const reported = statuses.length;
      // zca retries and fails every 30 s: the deadline still counts from the first disconnect.
      for (let i = 0; i < 3; i++) {
        vi.advanceTimersByTime(30_000);
        lifecycle.socketDisconnected(1006);
      }
      expect(statuses).toHaveLength(reported);
      vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS - 90_000 - 1);
      expect(outcomes).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(outcomes).toEqual([{ kind: 'restart', reason: 'reconnect_timeout', closeCode: 1006 }]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('reports a changed close code while reconnecting without re-arming the deadline', () => {
      const { lifecycle, connect, outcomes, statuses } = setup();
      connect();
      lifecycle.socketDisconnected(1006);
      vi.advanceTimersByTime(60_000);
      lifecycle.socketDisconnected(1001);
      expect(statuses.at(-1)).toMatchObject({ state: 'disconnected', closeCode: 1001 });
      vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS - 60_000);
      expect(outcomes).toEqual([{ kind: 'restart', reason: 'reconnect_timeout', closeCode: 1001 }]);
    });

    it('fails when the first connection never comes after begin', () => {
      const { lifecycle, outcomes, states } = setup();
      lifecycle.begin();
      // The first handshake keeps failing: zca emits disconnected and retries.
      lifecycle.socketDisconnected(1006);
      vi.advanceTimersByTime(60_000);
      lifecycle.socketDisconnected(1006);
      expect(states()).toEqual(['connecting']);
      vi.advanceTimersByTime(CONNECT_TIMEOUT_MS - 60_000 - 1);
      expect(outcomes).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(outcomes).toEqual([{ kind: 'restart', reason: 'connect_timeout', closeCode: 1006 }]);
      expect(states()).toEqual(['connecting', 'disconnected']);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('a socket that flaps open/close after begin still hits the connect deadline', () => {
      const { lifecycle, outcomes, requestHistory } = setup();
      lifecycle.begin();
      // zca opens the socket, the server drops it before the catch-up is even sent, zca retries.
      // The SDK's own `connected` each time must not clear (or restart) the deadline.
      for (let t = 0; t < CONNECT_TIMEOUT_MS - 10_000; t += 10_000) {
        lifecycle.socketConnected();
        vi.advanceTimersByTime(1_000);
        lifecycle.socketDisconnected(1006);
        vi.advanceTimersByTime(9_000);
      }
      expect(outcomes).toEqual([]);
      lifecycle.socketConnected();
      vi.advanceTimersByTime(1_000);
      lifecycle.socketDisconnected(1006);
      vi.advanceTimersByTime(9_000 - 1);
      expect(outcomes).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(requestHistory).not.toHaveBeenCalled();
      expect(outcomes).toEqual([{ kind: 'restart', reason: 'connect_timeout', closeCode: 1006 }]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('a flapping socket after a drop still hits the reconnect deadline', () => {
      const { lifecycle, connect, outcomes } = setup();
      connect();
      lifecycle.socketDisconnected(1006);
      for (let i = 0; i < 4; i++) {
        vi.advanceTimersByTime(29_000);
        lifecycle.socketConnected();
        vi.advanceTimersByTime(1_000);
        lifecycle.socketDisconnected(1006);
      }
      expect(outcomes).toEqual([{ kind: 'restart', reason: 'reconnect_timeout', closeCode: 1006 }]);
    });

    it('the reconnect deadline is cleared only by a confirming history answer', () => {
      const { lifecycle, connect, outcomes } = setup();
      connect();
      lifecycle.socketDisconnected(1006);
      vi.advanceTimersByTime(RECONNECT_TIMEOUT_MS - 10_000);
      connect(); // confirmed 2 s before the deadline
      vi.advanceTimersByTime(10_000);
      expect(outcomes).toEqual([]);
      expect(lifecycle.current()?.state).toBe('connected');
    });

    it('qrRequired switches to the longer QR deadline, once', () => {
      const { lifecycle, outcomes, states } = setup();
      lifecycle.begin();
      vi.advanceTimersByTime(10_000);
      lifecycle.qrRequired();
      vi.advanceTimersByTime(CONNECT_TIMEOUT_MS); // past the saved-session deadline
      expect(outcomes).toEqual([]);
      lifecycle.qrRequired(); // a refreshed QR does not extend it
      vi.advanceTimersByTime(QR_TIMEOUT_MS - CONNECT_TIMEOUT_MS - 1);
      expect(outcomes).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(outcomes).toEqual([{ kind: 'restart', reason: 'qr_timeout', closeCode: null }]);
      expect(states()).toEqual(['connecting', 'qr_required', 'qr_required', 'disconnected']);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('qrRequired before begin keeps the QR deadline and status; begin changes nothing', () => {
      const { lifecycle, outcomes, states } = setup();
      lifecycle.qrRequired();
      lifecycle.begin();
      expect(states()).toEqual(['qr_required']);
      vi.advanceTimersByTime(CONNECT_TIMEOUT_MS + 60_000); // the owner is still scanning
      expect(outcomes).toEqual([]);
      expect(lifecycle.current()?.state).toBe('qr_required');
      vi.advanceTimersByTime(QR_TIMEOUT_MS - CONNECT_TIMEOUT_MS - 60_000 - 1);
      expect(outcomes).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(outcomes).toEqual([{ kind: 'restart', reason: 'qr_timeout', closeCode: null }]);
    });

    it('a QR login without begin records drops like one with begin', () => {
      const { lifecycle, outcomes, states } = setup();
      lifecycle.qrRequired();
      lifecycle.socketDisconnected(1006);
      expect(states()).toEqual(['qr_required']);
      vi.advanceTimersByTime(QR_TIMEOUT_MS);
      expect(outcomes).toEqual([{ kind: 'restart', reason: 'qr_timeout', closeCode: 1006 }]);
    });

    it('a drop before begin starts the connect deadline and keeps its close code', () => {
      const { lifecycle, outcomes, states } = setup();
      lifecycle.socketDisconnected(1006);
      lifecycle.begin(); // no-op: the login already started
      vi.advanceTimersByTime(CONNECT_TIMEOUT_MS - 1);
      expect(outcomes).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(outcomes).toEqual([{ kind: 'restart', reason: 'connect_timeout', closeCode: 1006 }]);
      expect(states()).toEqual(['disconnected']);
    });

    it('repeated SDK connected events on a confirmed session still time out', () => {
      const { lifecycle, connect, outcomes, requestHistory } = setup();
      connect();
      requestHistory.mockClear();
      // A duplicate/flapping `connected` every second, never a `disconnected`: each one cancels
      // the pending catch-up, so the session must still fail on the reconnect deadline.
      for (let t = 0; t < RECONNECT_TIMEOUT_MS - 1_000; t += 1_000) {
        lifecycle.socketConnected();
        vi.advanceTimersByTime(1_000);
      }
      expect(outcomes).toEqual([]);
      lifecycle.socketConnected();
      vi.advanceTimersByTime(999);
      expect(outcomes).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(requestHistory).not.toHaveBeenCalled();
      expect(outcomes).toEqual([{ kind: 'restart', reason: 'reconnect_timeout', closeCode: null }]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('a socketConnected before begin is bounded by the connect deadline', () => {
      const { lifecycle, outcomes } = setup();
      for (let t = 0; t < CONNECT_TIMEOUT_MS; t += 1_000) {
        lifecycle.socketConnected();
        vi.advanceTimersByTime(1_000);
      }
      expect(outcomes).toEqual([{ kind: 'restart', reason: 'connect_timeout', closeCode: null }]);
    });

    it('a scanned QR confirmed by history clears the QR deadline', () => {
      const { lifecycle, connect, outcomes } = setup({ qrTimeoutMs: 30_000 });
      lifecycle.begin();
      lifecycle.qrRequired();
      vi.advanceTimersByTime(20_000);
      connect();
      vi.advanceTimersByTime(30_000);
      expect(outcomes).toEqual([]);
      expect(() => setup({ qrTimeoutMs: -1 })).toThrow(RangeError);
    });

    it('the first confirmed connection disarms the connect deadline', () => {
      const { lifecycle, connect, outcomes } = setup();
      lifecycle.begin();
      // Confirmed (connected + catch-up answered) 1 ms before the deadline.
      vi.advanceTimersByTime(CONNECT_TIMEOUT_MS - CATCH_UP_DELAY_MS - 1);
      connect();
      vi.advanceTimersByTime(1); // past the original connect deadline
      expect(outcomes).toEqual([]);
      expect(lifecycle.current()?.state).toBe('connected');
    });

    it.each([
      ['before begin', false],
      ['after begin', true],
    ])('disconnect 3000 %s is a takeover', (_label, started) => {
      const { lifecycle, outcomes, statuses } = setup();
      if (started) lifecycle.begin();
      lifecycle.socketDisconnected(3000);
      expect(outcomes).toEqual([{ kind: 'terminal', reason: 'taken_over', closeCode: 3000 }]);
      expect(statuses.at(-1)?.state).toBe('taken_over');
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('robustness', () => {
    it('always delivers the outcome even when report throws, without rethrowing', () => {
      const outcomes: LifecycleOutcome[] = [];
      const names: string[] = [];
      const t = setup({
        report: (s) => {
          if (s.state !== 'connected' && s.state !== 'connecting') throw new Error('ipc down');
        },
        end: (o) => outcomes.push(o),
        onError: (name) => names.push(name),
      });
      t.connect();
      expect(() => t.lifecycle.socketClosed(3003)).not.toThrow();
      expect(outcomes).toEqual([{ kind: 'terminal', reason: 'taken_over', closeCode: 3003 }]);
      expect(names).toEqual(['Error']);
      expect(t.lifecycle.ended).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('a final report failing inside a timer is not thrown out of the timer', () => {
      const outcomes: LifecycleOutcome[] = [];
      const names: string[] = [];
      const t = setup({
        report: (s) => {
          if (s.state === 'disconnected') throw new RangeError('ipc closed: secret');
        },
        end: (o) => outcomes.push(o),
        onError: (name) => names.push(name),
      });
      t.connect();
      // Probe sent at +60 s, no answer within 20 s: probe_timeout fires from a timer.
      expect(() => vi.advanceTimersByTime(PROBE_EVERY_MS + PROBE_TIMEOUT_MS)).not.toThrow();
      expect(outcomes).toEqual([{ kind: 'restart', reason: 'probe_timeout', closeCode: null }]);
      expect(names).toEqual(['RangeError']);
    });

    it('a final report failing without a diagnostic hook is still swallowed', () => {
      const outcomes: LifecycleOutcome[] = [];
      const t = setup({
        report: () => {
          throw new Error('ipc down');
        },
        end: (o) => outcomes.push(o),
      });
      expect(() => t.lifecycle.socketClosed(1006)).not.toThrow();
      expect(outcomes).toEqual([{ kind: 'restart', reason: 'listener_closed', closeCode: 1006 }]);
    });

    it('a lost connected report is repaired by the next probe heartbeat', () => {
      let failNext = true;
      const reported: SessionStatus[] = [];
      const t = setup({
        report: (s) => {
          if (s.state === 'connected' && failNext) {
            failNext = false;
            throw new Error('ipc down');
          }
          reported.push(s);
        },
      });
      t.lifecycle.socketConnected();
      vi.advanceTimersByTime(CATCH_UP_DELAY_MS);
      expect(() => t.lifecycle.historyReceived()).toThrow('ipc down');
      expect(reported.map((s) => s.state)).toEqual(['connecting']);
      vi.advanceTimersByTime(PROBE_EVERY_MS);
      t.lifecycle.historyReceived();
      expect(reported.at(-1)).toMatchObject({
        state: 'connected',
        lastProbeAt: new Date(T0 + CATCH_UP_DELAY_MS + PROBE_EVERY_MS).toISOString(),
      });
    });

    it('re-reports an identical disconnected status whose report failed', () => {
      let fail = true;
      const reported: SessionStatus[] = [];
      const t = setup({
        report: (s) => {
          if (s.state === 'disconnected' && fail) throw new Error('ipc down');
          reported.push(s);
        },
      });
      t.connect();
      expect(() => t.lifecycle.socketDisconnected(1006)).toThrow('ipc down');
      fail = false;
      t.lifecycle.socketDisconnected(1006);
      expect(reported.at(-1)).toMatchObject({ state: 'disconnected', closeCode: 1006 });
      t.lifecycle.socketDisconnected(1006);
      expect(reported.filter((s) => s.state === 'disconnected')).toHaveLength(1);
    });

    it('works with a synchronous scheduler (no TDZ on the timer handle)', () => {
      const sync: Scheduler = {
        setTimeout: (fn) => {
          fn();
          return 0;
        },
        clearTimeout: () => undefined,
      };
      const { lifecycle, outcomes, states } = setup({ scheduler: sync });
      expect(() => lifecycle.begin()).not.toThrow();
      expect(outcomes).toEqual([{ kind: 'restart', reason: 'connect_timeout', closeCode: null }]);
      expect(lifecycle.ended).toBe(true);
      // Nothing is reported after the end: the last status stays the final one.
      expect(states()).toEqual(['disconnected']);
      expect(lifecycle.current()?.state).toBe('disconnected');
      for (const act of [
        () => lifecycle.begin(),
        () => lifecycle.qrRequired(),
        () => lifecycle.socketConnected(),
        () => lifecycle.socketDisconnected(1006),
        () => lifecycle.historyReceived(),
      ]) {
        act();
      }
      expect(states()).toEqual(['disconnected']);
      expect(outcomes).toHaveLength(1);
    });

    it.each([
      ['qrRequired', (l: SessionLifecycle) => l.qrRequired()],
      ['socketConnected', (l: SessionLifecycle) => l.socketConnected()],
      ['socketDisconnected', (l: SessionLifecycle) => l.socketDisconnected(1006)],
    ] as const)('with a synchronous scheduler, %s first ends cleanly', (_label, act) => {
      const sync: Scheduler = {
        setTimeout: (fn) => {
          fn();
          return 0;
        },
        clearTimeout: () => undefined,
      };
      const { lifecycle, outcomes, states } = setup({ scheduler: sync });
      act(lifecycle);
      expect(outcomes).toEqual([{ kind: 'restart', reason: 'connect_timeout', closeCode: null }]);
      expect(states()).toEqual(['disconnected']);
      expect(lifecycle.ended).toBe(true);
    });

    it('a probe that runs synchronously and fails is not followed by a connected status', () => {
      // Real timers for every delay except a probe that is already due (delay 0): it runs inline.
      const zeroSync: Scheduler = {
        setTimeout: (fn, ms) => (ms === 0 ? (fn(), 0) : systemScheduler.setTimeout(fn, ms)),
        clearTimeout: (h) => systemScheduler.clearTimeout(h),
      };
      let mono = 0;
      let calls = 0;
      const { lifecycle, outcomes, states } = setup({
        scheduler: zeroSync,
        monotonicNow: () => mono,
        requestHistory: () => {
          calls += 1;
          if (calls === 2) throw new Error('socket gone');
        },
      });
      lifecycle.socketConnected();
      vi.advanceTimersByTime(CATCH_UP_DELAY_MS); // catch-up sent at mono 0
      mono = PROBE_EVERY_MS; // the answer comes when the next probe is already due
      lifecycle.historyReceived();
      expect(outcomes).toEqual([{ kind: 'restart', reason: 'probe_failed', closeCode: null }]);
      expect(states()).toEqual(['connecting', 'disconnected']);
      expect(lifecycle.ended).toBe(true);
      expect(lifecycle.current()?.state).toBe('disconnected');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('gives the diagnostic hook only the error name when the request throws', () => {
      const names: string[] = [];
      const { lifecycle, outcomes } = setup({
        requestHistory: () => {
          throw new TypeError('cookie=secret-value');
        },
        onError: (name) => names.push(name),
      });
      lifecycle.socketConnected();
      vi.advanceTimersByTime(CATCH_UP_DELAY_MS);
      expect(names).toEqual(['TypeError']);
      expect(outcomes).toEqual([{ kind: 'restart', reason: 'probe_failed', closeCode: null }]);
    });

    it('still fails, without throwing, when the diagnostic hook throws', () => {
      const { lifecycle, outcomes } = setup({
        requestHistory: () => {
          throw new Error('x');
        },
        onError: () => {
          throw new Error('hook');
        },
      });
      lifecycle.socketConnected();
      expect(() => vi.advanceTimersByTime(CATCH_UP_DELAY_MS)).not.toThrow();
      expect(outcomes).toEqual([{ kind: 'restart', reason: 'probe_failed', closeCode: null }]);
    });

    it('rejects an invalid account scope at construction', () => {
      expect(() => setup({ account: { ...account, tenantId: 'not-a-uuid' } })).toThrow();
    });

    it.each([undefined, Number.NaN, 1006.5])('normalizes close code %s to null', (code) => {
      const { lifecycle, connect, outcomes, statuses } = setup();
      connect();
      lifecycle.socketDisconnected(code as number | null | undefined);
      expect(statuses.at(-1)).toMatchObject({ state: 'disconnected', closeCode: null });
      lifecycle.socketClosed(code as number | null | undefined);
      expect(outcomes).toEqual([{ kind: 'restart', reason: 'listener_closed', closeCode: null }]);
    });

    it.each([
      ['begin', 'connecting', (t: ReturnType<typeof setup>) => t.lifecycle.begin()],
      ['first answer', 'connected', (t: ReturnType<typeof setup>) => t.connect()],
      [
        'disconnect',
        'disconnected',
        (t: ReturnType<typeof setup>) => {
          t.connect();
          t.lifecycle.socketDisconnected(1006);
        },
      ],
    ] as const)('a report that stops the lifecycle on %s leaves no timer armed', (_l, on, act) => {
      const ref: { current?: SessionLifecycle } = {};
      const t = setup({
        report: (s) => {
          if (s.state === on) ref.current?.stop();
        },
      });
      ref.current = t.lifecycle;
      act(t);
      expect(t.lifecycle.ended).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('a report that stops the lifecycle on socketConnected leaves no timer armed', () => {
      const ref: { current?: SessionLifecycle } = {};
      const t = setup({ report: () => ref.current?.stop() });
      ref.current = t.lifecycle;
      t.lifecycle.socketConnected();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('keeps the default for a delay passed explicitly as undefined', () => {
      const { lifecycle, requestHistory, outcomes } = setup({
        probeEveryMs: undefined,
        probeTimeoutMs: undefined,
        catchUpDelayMs: undefined,
        reconnectTimeoutMs: undefined,
        connectTimeoutMs: undefined,
        qrTimeoutMs: undefined,
        monotonicNow: undefined,
      });
      lifecycle.begin();
      lifecycle.socketConnected();
      vi.advanceTimersByTime(CATCH_UP_DELAY_MS);
      expect(requestHistory).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(PROBE_TIMEOUT_MS);
      expect(outcomes).toEqual([{ kind: 'restart', reason: 'catch_up_timeout', closeCode: null }]);
    });
  });
});
