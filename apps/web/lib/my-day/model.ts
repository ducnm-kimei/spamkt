'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { useMe } from '@/lib/auth/use-me';
import { useRealtimeSync } from '@/lib/realtime/realtime-provider';
import { UUID } from '@/lib/uuid';

export type MyToday = components['schemas']['MeTodayDto'];
export type MyDayAppointment = MyToday['appointments'][number];
type Shift = MyToday['shifts'][number];

export const myDayKey = (userId: string | undefined) => ['my-day', userId] as const;

export function splitShifts(shifts: readonly Shift[], date: string) {
  return {
    today: shifts.filter((shift) => shift.workDate === date),
    tomorrow: shifts.filter((shift) => shift.workDate !== date),
  };
}

export function emptyState(input: { offToday: MyToday['offToday']; hasAppointments: boolean }): {
  shift: 'timeOff' | 'noShift' | null;
  appointments: 'none' | null;
} {
  return {
    shift:
      input.offToday === 'time_off' ? 'timeOff' : input.offToday === 'no_shift' ? 'noShift' : null,
    appointments: input.hasAppointments ? null : 'none',
  };
}

export function canAck(appointment: Pick<MyDayAppointment, 'status' | 'performerAckAt'>) {
  return appointment.status === 'confirmed' && appointment.performerAckAt === null;
}

/** The `?appointment=` value: an id in the list, 'missing' (valid id, not listed), or null (ignore). */
export function focusTarget(
  param: string | null,
  appointments: readonly Pick<MyDayAppointment, 'id'>[],
): string | null {
  if (!param || !UUID.test(param)) return null;
  return appointments.some((item) => item.id === param) ? param : 'missing';
}

export function useMyToday(enabled = true) {
  const session = useAuthSession();
  const me = useMe();
  const userId = me.data?.user.id;
  const query = useQuery({
    queryKey: myDayKey(userId),
    enabled: userId !== undefined && enabled,
    queryFn: () => unwrap(session.api().GET('/me/today')),
  });
  const { refetch } = query;
  useRealtimeSync(['appointment.changed', 'shift.changed', 'time_off.changed'], () => {
    void refetch();
  });
  return query;
}

export function useAckAppointment() {
  const session = useAuthSession();
  const client = useQueryClient();
  const userId = useMe().data?.user.id;
  return useMutation({
    mutationFn: (id: string) =>
      unwrap(session.api().POST('/appointments/{id}/ack', { params: { path: { id } } })),
    onSuccess: ({ id, performerAckAt }) => {
      client.setQueryData<MyToday>(myDayKey(userId), (old) =>
        old
          ? {
              ...old,
              appointments: old.appointments.map((item) =>
                item.id === id ? { ...item, performerAckAt } : item,
              ),
            }
          : old,
      );
    },
  });
}
