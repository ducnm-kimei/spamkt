'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { useRealtimeSync } from '@/lib/realtime/realtime-provider';

export const DASHBOARD_KEY = ['dashboard'] as const;

export function useDashboard(permissionsKey?: string) {
  const session = useAuthSession();
  return useQuery({
    // A narrowed/revoked grant must not render numbers cached under the old scope.
    // The prefix stays stable for realtime and explicit invalidation.
    queryKey: permissionsKey === undefined ? DASHBOARD_KEY : [...DASHBOARD_KEY, permissionsKey],
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    queryFn: () => unwrap(session.api().GET('/dashboard')),
  });
}

/** Events that can change any Overview card (chats, SLA, Zalo, shifts, appointments). */
const DASHBOARD_EVENTS = [
  'appointment.changed',
  'campaign.changed',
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

/**
 * Trailing throttle: the first event schedules one GET /dashboard this long
 * later; events arriving while it is pending are covered by it. Not a debounce,
 * so a steady stream of events (busy inbox) still refreshes every window.
 */
const DASHBOARD_REFRESH_THROTTLE_MS = 1_000;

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
    if (timer.current !== undefined) return;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      void client.invalidateQueries({ queryKey: DASHBOARD_KEY });
    }, DASHBOARD_REFRESH_THROTTLE_MS);
  });
}
