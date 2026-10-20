import { sessionStatusSchema, type AccountScope, type SessionStatus } from '@spamkt/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CATCH_UP_DELAY_MS,
  PROBE_EVERY_MS,
  PROBE_TIMEOUT_MS,
  RECONNECT_TIMEOUT_MS,
  SessionLifecycle,
  systemScheduler,
  type LifecycleOutcome,
  type Scheduler,
  type SessionLifecycleOptions,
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
    expect(statuses).toHaveLength(2); // still connected: no new report
    expect(lifecycle.current()?.lastProbeAt).toBe(
      new Date(firstAt + PROBE_EVERY_MS + 5_000).toISOString(),
    );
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
    expect(t.states()).toEqual(['connecting', 'connected']);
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
    const { lifecycle, requestHistory, outcomes } = setup({ scheduler, now: () => clock });
    lifecycle.socketConnected();
    expect(pending.map((t) => t.ms)).toEqual([CATCH_UP_DELAY_MS]);
    pending[0]?.fn();
    expect(requestHistory).toHaveBeenCalledTimes(1);
    expect(pending[1]?.ms).toBe(PROBE_TIMEOUT_MS);
    clock += 3_000;
    lifecycle.historyReceived();
    expect(pending[1]?.cleared).toBe(true);
    expect(pending[2]?.ms).toBe(PROBE_EVERY_MS - 3_000);
    expect(lifecycle.current()?.lastProbeAt).toBe(new Date(4_000).toISOString());
    expect(outcomes).toEqual([]);
  });

  it('rejects inconsistent delays', () => {
    expect(() => setup({ probeTimeoutMs: PROBE_EVERY_MS })).toThrow(RangeError);
    expect(() => setup({ catchUpDelayMs: -1 })).toThrow(RangeError);
    expect(() => setup({ reconnectTimeoutMs: Number.NaN })).toThrow(RangeError);
  });
});
