'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { Me } from '@/lib/auth/use-me';
import { APPOINTMENTS_KEY } from '@/lib/appointments/queries';
import { useRealtimeSync } from '@/lib/realtime/realtime-provider';
import type { TimeOffItem } from './grid';

export const SHIFTS_KEY = ['shifts'] as const;
export const TIME_OFF_KEY = ['time-off'] as const;
export type DateRange = { from: string; to: string };

/** Branches where the user holds `shift.view` (display only: the API filters by access anyway). */
export function viewBranches(me: Pick<Me, 'permissions' | 'branches'>) {
  const scope = me.permissions['shift.view'];
  // An own grant covers the branches the user works at (`me.branches`); the API narrows the roster.
  return me.branches.filter(
    (branch) => scope && (scope.all || scope.own || scope.branchIds.includes(branch.id)),
  );
}

export function useBranchShifts(branchId: string, range: DateRange) {
  const session = useAuthSession();
  return useQuery({
    queryKey: [...SHIFTS_KEY, branchId, range.from, range.to],
    enabled: Boolean(branchId),
    queryFn: ({ signal }) =>
      unwrap(
        session.api().GET('/branches/{branchId}/shifts', {
          params: { path: { branchId }, query: range },
          signal,
        }),
      ),
  });
}

/** 403/404 (no right to see time off) is an empty list, not an error. */
export function useBranchTimeOff(branchId: string, range: DateRange) {
  const session = useAuthSession();
  return useQuery({
    queryKey: [...TIME_OFF_KEY, branchId, range.from, range.to],
    enabled: Boolean(branchId),
    retry: false,
    queryFn: async ({ signal }): Promise<{ items: TimeOffItem[] }> => {
      try {
        return await unwrap(
          session.api().GET('/branches/{branchId}/time-off', {
            params: { path: { branchId }, query: range },
            signal,
          }),
        );
      } catch (error) {
        if (error instanceof ApiError && (error.status === 403 || error.status === 404))
          return { items: [] };
        throw error;
      }
    },
  });
}

export function useScheduleRealtime() {
  const client = useQueryClient();
  useRealtimeSync(['shift.changed', 'time_off.changed', 'appointment.changed'], () => {
    void client.invalidateQueries({ queryKey: SHIFTS_KEY });
    void client.invalidateQueries({ queryKey: TIME_OFF_KEY });
    void client.invalidateQueries({ queryKey: APPOINTMENTS_KEY });
  });
}
