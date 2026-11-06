// @vitest-environment jsdom
// S2-16d: the owner's Zalo alerts: the pure rule (US-CH-07) and the app-wide bar. The API is a
// scripted fetch; the realtime hooks are stand-ins, so a sync is fired by hand.
import { CHANNEL_DEGRADED_AFTER_MS, SESSION_STATES } from '@spamkt/shared';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChannelAlertBar } from '../components/channel/channel-alert-bar';
import { alertKey, ownerAlertsOf } from '../lib/channel/alerts';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

const realtime = vi.hoisted(() => ({ sync: null as null | (() => void) }));
vi.mock('@/lib/realtime/realtime-provider', () => ({
  useRealtimeSync: (_events: unknown, onSync: () => void) => {
    realtime.sync = onSync;
  },
  useRealtimeEvent: () => undefined,
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  realtime.sync = null;
});

const NOW = new Date('2026-11-06T03:00:00.000Z');
const MINUTE = 60_000;
const ago = (ms: number, from = NOW.getTime()) => new Date(from - ms).toISOString();
const item = (sessionState: string, statusChangedAt: string, n = 1) => ({
  id: uid(40 + n),
  branchId: uid(1 + n),
  branchName: `Cơ sở Q${n}`,
  displayName: null,
  sessionState: sessionState as (typeof SESSION_STATES)[number],
  statusReason: null,
  statusChangedAt,
  lastEventAt: null,
  lastProbeAt: null,
  lastConnectedAt: null,
  drops24h: 0,
  unconfirmed: false,
});

describe('ownerAlertsOf', () => {
  const expected: Record<(typeof SESSION_STATES)[number], [boolean, boolean]> = {
    connected: [false, false],
    connecting: [false, false],
    disconnected: [false, true],
    qr_required: [true, true],
    taken_over: [true, true],
    blocked: [true, true],
  };
  it.each(SESSION_STATES)('%s: changed 1 min / 6 min ago', (state) => {
    const [oneMinute, sixMinutes] = expected[state];
    expect(ownerAlertsOf([item(state, ago(MINUTE))], NOW)).toHaveLength(oneMinute ? 1 : 0);
    expect(ownerAlertsOf([item(state, ago(6 * MINUTE))], NOW)).toHaveLength(sixMinutes ? 1 : 0);
  });

  it('does not alert at exactly the threshold, and alerts on an unparsable date', () => {
    expect(ownerAlertsOf([item('disconnected', ago(CHANNEL_DEGRADED_AFTER_MS))], NOW)).toEqual([]);
    expect(ownerAlertsOf([item('disconnected', 'not a date')], NOW)).toHaveLength(1);
  });

  it('keeps the input order and keys an alert by account and state change', () => {
    const items = [item('blocked', ago(MINUTE), 2), item('taken_over', ago(MINUTE), 1)];
    expect(ownerAlertsOf(items, NOW).map((i) => i.branchName)).toEqual(['Cơ sở Q2', 'Cơ sở Q1']);
    expect(alertKey(items[1] ?? item('blocked', ''))).toBe(`${uid(41)}:${ago(MINUTE)}`);
  });
});

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'channel.view': ALL, 'channel.connect': ALL },
};
const manager = { ...managerMe, permissions: { ...managerMe.permissions, 'channel.view': ALL } };

function healthApi(items: () => unknown[]) {
  return mockApi((c: Call) =>
    c.path === '/channel-accounts/health'
      ? json({ items: items(), nextCursor: null, asOf: new Date().toISOString() })
      : undefined,
  );
}
const healthCalls = (calls: Call[]) => calls.filter((c) => c.path === '/channel-accounts/health');
const BAR_TEXT = 'Zalo cơ sở Cơ sở Q1: Bị ngắt (Zalo Web mở ở nơi khác)';

describe('ChannelAlertBar', () => {
  it('shows the owner a taken-over account, with a link to the Kênh Zalo page', async () => {
    healthApi(() => [
      { ...item('taken_over', ago(MINUTE, Date.now())), statusReason: 'taken_over' },
      item('blocked', ago(MINUTE, Date.now()), 2),
    ]);
    renderScreen(<ChannelAlertBar me={owner} />);
    // The reason repeats the state's own words: said once.
    expect(await screen.findByText(`${BAR_TEXT} và 1 cơ sở khác`)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Mở Kênh Zalo' }).getAttribute('href')).toBe(
      '/cai-dat/kenh-zalo',
    );
  });

  it('shows nothing to a manager and asks nothing', async () => {
    const calls = healthApi(() => [item('taken_over', ago(MINUTE, Date.now()))]);
    renderScreen(<ChannelAlertBar me={manager} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole('status')).toBeNull();
    expect(healthCalls(calls)).toHaveLength(0);
  });

  it('hides on [✕] and comes back when the same account changes state again', async () => {
    let changedAt = ago(MINUTE, Date.now());
    const calls = healthApi(() => [item('taken_over', changedAt)]);
    renderScreen(<ChannelAlertBar me={owner} />);
    expect(await screen.findByText(BAR_TEXT)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Ẩn cảnh báo' }));
    expect(screen.queryByText(BAR_TEXT)).toBeNull();

    act(() => realtime.sync?.()); // same answer: stays hidden
    await waitFor(() => expect(healthCalls(calls)).toHaveLength(2));
    expect(screen.queryByText(BAR_TEXT)).toBeNull();

    changedAt = new Date().toISOString();
    act(() => realtime.sync?.());
    expect(await screen.findByText(BAR_TEXT)).toBeTruthy();
  });

  it('shows a disconnection once it passes 5 minutes, without a new request', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const changedAt = ago(4 * MINUTE, Date.now());
    const calls = healthApi(() => [item('disconnected', changedAt)]);
    renderScreen(<ChannelAlertBar me={owner} />);
    await waitFor(() => expect(healthCalls(calls)).toHaveLength(1));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.queryByText(/Zalo cơ sở/)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(2 * MINUTE));
    expect(await screen.findByText('Zalo cơ sở Cơ sở Q1: Mất kết nối, đang thử lại')).toBeTruthy();
    expect(healthCalls(calls)).toHaveLength(1);
  });

  it('measures the 5 minutes on the server clock (asOf), not the device clock', async () => {
    // The device runs 10 minutes fast: by its clock the disconnection is 14 minutes old.
    const serverNow = Date.now() - 10 * MINUTE;
    const calls = mockApi((c: Call) =>
      c.path === '/channel-accounts/health'
        ? json({
            items: [item('disconnected', ago(4 * MINUTE, serverNow))],
            nextCursor: null,
            asOf: new Date(serverNow).toISOString(),
          })
        : undefined,
    );
    renderScreen(<ChannelAlertBar me={owner} />);
    await waitFor(() => expect(healthCalls(calls)).toHaveLength(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.queryByText(/Zalo cơ sở/)).toBeNull();
    // Control: a disconnection 6 minutes old on the server clock does alert.
    cleanup();
    mockApi((c: Call) =>
      c.path === '/channel-accounts/health'
        ? json({
            items: [item('disconnected', ago(6 * MINUTE, serverNow))],
            nextCursor: null,
            asOf: new Date(serverNow).toISOString(),
          })
        : undefined,
    );
    renderScreen(<ChannelAlertBar me={owner} />);
    expect(await screen.findByText('Zalo cơ sở Cơ sở Q1: Mất kết nối, đang thử lại')).toBeTruthy();
  });

  it('adds a known reason that is not the state itself', async () => {
    healthApi(() => [
      { ...item('blocked', ago(MINUTE, Date.now())), statusReason: 'probe_timeout' },
    ]);
    renderScreen(<ChannelAlertBar me={owner} />);
    expect(
      await screen.findByText(
        'Zalo cơ sở Cơ sở Q1: Đã dừng, cần quét lại (Không phản hồi dò sống)',
      ),
    ).toBeTruthy();
  });

  it('keeps the bar when a background reload fails', async () => {
    let fail = false;
    const calls = mockApi((c: Call) => {
      if (c.path !== '/channel-accounts/health') return undefined;
      if (fail) return problem(503, 'SERVICE_UNAVAILABLE');
      return json({
        items: [item('taken_over', ago(MINUTE, Date.now()))],
        nextCursor: null,
        asOf: new Date().toISOString(),
      });
    });
    renderScreen(<ChannelAlertBar me={owner} />);
    expect(await screen.findByText(BAR_TEXT)).toBeTruthy();
    fail = true;
    act(() => realtime.sync?.());
    await waitFor(() => expect(healthCalls(calls)).toHaveLength(2));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.getByText(BAR_TEXT)).toBeTruthy();
  });
});
