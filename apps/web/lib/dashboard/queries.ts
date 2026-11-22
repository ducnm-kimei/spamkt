'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { useRealtimeSync } from '@/lib/realtime/realtime-provider';

export const DASHBOARD_KEY = ['dashboard'] as const;

export function useDashboard() {
  const session = useAuthSession();
  return useQuery({
    queryKey: DASHBOARD_KEY,
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    queryFn: () => unwrap(session.api().GET('/dashboard')),
  });
}

/** Events that can change any Overview card (chats, SLA, Zalo, shifts, appointments). */
const DASHBOARD_EVENTS = [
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
] as const;

/** A burst of events within this window triggers a single GET /dashboard. */
const DASHBOARD_REFRESH_DEBOUNCE_MS = 1_000;

export function useDashboardRealtime() {
  const client = useQueryClient();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      if (timer.current !== undefined) clearTimeout(timer.current);
      timer.current = undefined;
    },
    [],
  );
  useRealtimeSync(DASHBOARD_EVENTS, () => {
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = undefined;
      void client.invalidateQueries({ queryKey: DASHBOARD_KEY });
    }, DASHBOARD_REFRESH_DEBOUNCE_MS);
  });
}
