// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, cleanup, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DASHBOARD_KEY, useDashboardRealtime } from '../lib/dashboard/queries';

const realtime = vi.hoisted(() => ({
  events: [] as string[],
  onSync: undefined as (() => void) | undefined,
}));
vi.mock('@/lib/realtime/realtime-provider', () => ({
  useRealtimeSync: (events: readonly string[], onSync: () => void) => {
    realtime.events = [...events];
    realtime.onSync = onSync;
  },
}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuthSession: () => ({}) }));

function Probe({ fetchDashboard }: { fetchDashboard: () => Promise<unknown> }) {
  useQuery({ queryKey: DASHBOARD_KEY, queryFn: fetchDashboard, staleTime: 30_000 });
  useDashboardRealtime();
  return null;
}

async function setup() {
  const fetchDashboard = vi.fn(async () => ({ cards: [] }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const view = render(<Probe fetchDashboard={fetchDashboard} />, { wrapper });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(fetchDashboard).toHaveBeenCalledTimes(1);
  return { fetchDashboard, view };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  realtime.events = [];
  realtime.onSync = undefined;
});

describe('dashboard realtime refresh', () => {
  it('listens to chat, channel, shift and appointment events', async () => {
    await setup();
    expect(realtime.events).toEqual(
      expect.arrayContaining([
        'appointment.changed',
        'appointments.pending_changed',
        'message.received',
        'conversation.updated',
        'conversation.assignees_changed',
        'conversation.access_revoked',
        'conversation.sla_overdue',
        'channel.health_changed',
        'channel.status_changed',
        'shift.changed',
        'time_off.changed',
      ]),
    );
  });

  it('refetches /dashboard after a message.received event', async () => {
    const { fetchDashboard } = await setup();
    expect(realtime.events).toContain('message.received');
    act(() => realtime.onSync?.());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(fetchDashboard).toHaveBeenCalledTimes(2);
  });

  it('coalesces a burst of events within 1000 ms into one refetch', async () => {
    const { fetchDashboard } = await setup();
    act(() => realtime.onSync?.());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    act(() => realtime.onSync?.());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    act(() => realtime.onSync?.());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    expect(fetchDashboard).toHaveBeenCalledTimes(2);
  });

  it('drops a pending refresh on unmount', async () => {
    const { fetchDashboard, view } = await setup();
    act(() => realtime.onSync?.());
    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(fetchDashboard).toHaveBeenCalledTimes(1);
  });
});
