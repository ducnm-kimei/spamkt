// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  APPOINTMENTS_KEY,
  pendingCountKey,
  useAppointmentsRealtime,
} from '../lib/appointments/queries';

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

function Probe() {
  useAppointmentsRealtime();
  return null;
}

afterEach(() => {
  cleanup();
  realtime.events = [];
  realtime.onSync = undefined;
});

describe('appointment realtime invalidation', () => {
  it('refreshes appointment lists and the pending count for either event', () => {
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    render(<Probe />, { wrapper });
    client.setQueryData([...APPOINTMENTS_KEY, 'sample'], { items: [] });
    client.setQueryData(pendingCountKey, { count: 1 });
    expect(realtime.events).toEqual(['appointment.changed', 'appointments.pending_changed']);
    act(() => realtime.onSync?.());
    expect(client.getQueryState([...APPOINTMENTS_KEY, 'sample'])?.isInvalidated).toBe(true);
    expect(client.getQueryState(pendingCountKey)?.isInvalidated).toBe(true);
  });
});
