'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { APPOINTMENTS_KEY } from '@/lib/appointments/queries';
import { movePatch, type MovableAppointment, type MoveTarget } from './move';

export type MoveInput = {
  appt: MovableAppointment;
  target: MoveTarget;
  performerName: string;
};
export type MoveErrorKey =
  | 'offShift'
  | 'offStep'
  | 'slotTaken'
  | 'invalidState'
  | 'conflict'
  | 'forbidden'
  | 'gone'
  | 'generic';

/** Which message a failed move shows (never the server detail: it may echo customer data). */
export function moveErrorKey(error: unknown): MoveErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  if (error.status === 403) return 'forbidden';
  if (error.status === 404) return 'gone';
  const code: string = error.code;
  if (code === 'PERFORMER_OFF_SHIFT') return 'offShift';
  if (code === 'START_NOT_ON_STEP') return 'offStep';
  if (code === 'SLOT_TAKEN') return 'slotTaken';
  if (code === 'INVALID_STATE') return 'invalidState';
  if (code === 'VERSION_CONFLICT') return 'conflict';
  return 'generic';
}

type Cached = { items?: Array<Record<string, unknown> & { id: string }> } | undefined;

/**
 * PATCH /appointments/{id} with an optimistic cache update. A failure restores every snapshot of
 * the appointment lists; the settle always refetches, so a realtime invalidate that raced the
 * request cannot leave the card at the optimistic place.
 */
export function useMoveAppointment() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ appt, target }: MoveInput) =>
      unwrap(
        session.api().PATCH('/appointments/{id}', {
          params: { path: { id: appt.id } },
          body: movePatch(appt, target),
        }),
      ),
    onMutate: async ({ appt, target, performerName }) => {
      await client.cancelQueries({ queryKey: APPOINTMENTS_KEY });
      const snapshots = client.getQueriesData<Cached>({ queryKey: APPOINTMENTS_KEY });
      const { startsAt } = movePatch(appt, target);
      const endsAt = new Date(
        new Date(startsAt).valueOf() +
          (new Date(appt.endsAt).valueOf() - new Date(appt.startsAt).valueOf()),
      ).toISOString();
      client.setQueriesData<Cached>({ queryKey: APPOINTMENTS_KEY }, (old) =>
        old && Array.isArray(old.items)
          ? {
              ...old,
              items: old.items.map((item) =>
                item.id === appt.id
                  ? {
                      ...item,
                      startsAt,
                      endsAt,
                      performerUserId: target.userId,
                      performerName,
                      version: appt.version + 1,
                    }
                  : item,
              ),
            }
          : old,
      );
      return { snapshots };
    },
    onError: (_error, _input, context) => {
      for (const [key, data] of context?.snapshots ?? []) client.setQueryData(key, data);
    },
    // Returned so the mutate-level callbacks (focus return) run after the refetch.
    onSettled: () => client.invalidateQueries({ queryKey: APPOINTMENTS_KEY }),
  });
}
