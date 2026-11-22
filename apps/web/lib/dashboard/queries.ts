'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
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

export function useDashboardRealtime() {
  const client = useQueryClient();
  useRealtimeSync(['appointment.changed', 'appointments.pending_changed'], () => {
    void client.invalidateQueries({ queryKey: DASHBOARD_KEY });
  });
}
