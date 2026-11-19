'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { useRealtimeSync } from '@/lib/realtime/realtime-provider';

export type AppointmentList = components['schemas']['AppointmentListDto'];
export type AppointmentRange = { from: string; to: string };
export const APPOINTMENTS_KEY = ['appointments'] as const;
export const appointmentsKey = (range: AppointmentRange) => [...APPOINTMENTS_KEY, range] as const;
export const pendingAppointmentsKey = [...APPOINTMENTS_KEY, 'pending'] as const;
export const pendingCountKey = [...APPOINTMENTS_KEY, 'pending-count'] as const;

export function useAppointments(range: AppointmentRange, enabled = true) {
  const session = useAuthSession();
  return useQuery({
    queryKey: appointmentsKey(range),
    enabled,
    queryFn: () => unwrap(session.api().GET('/appointments', { params: { query: range } })),
  });
}

export function usePendingAppointments(enabled = true) {
  const session = useAuthSession();
  return useQuery({
    queryKey: pendingAppointmentsKey,
    enabled,
    queryFn: () =>
      unwrap(session.api().GET('/appointments', { params: { query: { tab: 'pending' } } })),
  });
}

export function usePendingAppointmentCount(enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: pendingCountKey,
    enabled,
    queryFn: () => unwrap(session.api().GET('/appointments/pending-count')),
  });
}

export function useAppointmentsRealtime() {
  const client = useQueryClient();
  useRealtimeSync(['appointment.changed', 'appointments.pending_changed'], () => {
    void client.invalidateQueries({ queryKey: APPOINTMENTS_KEY });
    void client.invalidateQueries({ queryKey: pendingCountKey });
  });
}
