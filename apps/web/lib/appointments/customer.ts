'use client';

import { useQuery } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { APPOINTMENTS_KEY } from './queries';

export const customerAppointmentsKey = (id: string) =>
  [...APPOINTMENTS_KEY, 'customer', id] as const;
export const OPEN_STATUSES = [
  'pending',
  'proposed',
  'confirmed',
  'checked_in',
  'in_progress',
] as const;

export function upcomingOf<
  T extends { startsAt: string; endsAt: string; status: string; id: string },
>(items: readonly T[], now: number, max = 3): T[] {
  return items
    .filter(
      (item) =>
        Date.parse(item.endsAt) > now && OPEN_STATUSES.some((status) => status === item.status),
    )
    .sort(
      (a, b) =>
        Date.parse(a.startsAt) - Date.parse(b.startsAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
    .slice(0, max);
}

export function useCustomerUpcoming(customerId: string, enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: customerAppointmentsKey(customerId),
    enabled,
    retry: false,
    queryFn: ({ signal }) =>
      unwrap(
        session.api().GET('/customers/{id}/appointments', {
          params: { path: { id: customerId }, query: { limit: 50 } },
          signal,
        }),
      ),
    select: (page) => page.items,
  });
}
