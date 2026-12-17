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

const SESSION_PAGE_LIMIT = 50;
/** Guards a cursor that never ends: 20 pages of 50 are far more than a customer has. */
const SESSION_PAGE_CAP = 20;

/**
 * S13-03c: every appointment of the customer (all pages, newest first as the API orders them), for
 * the screens that pick a started session (metrics forms, photo upload). A separate key from the
 * appointments card, which only needs the first page.
 */
export function useCustomerSessions(customerId: string, enabled: boolean) {
  const session = useAuthSession();
  const listPage = (cursor: string | undefined, signal: AbortSignal) =>
    unwrap(
      session.api().GET('/customers/{id}/appointments', {
        params: {
          path: { id: customerId },
          query: { limit: SESSION_PAGE_LIMIT, ...(cursor === undefined ? {} : { cursor }) },
        },
        signal,
      }),
    );
  return useQuery({
    queryKey: [...customerAppointmentsKey(customerId), 'sessions'] as const,
    enabled,
    retry: false,
    queryFn: async ({ signal }) => {
      const items: Awaited<ReturnType<typeof listPage>>['items'] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < SESSION_PAGE_CAP; page += 1) {
        const result = await listPage(cursor, signal);
        for (const item of result.items) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          items.push(item);
        }
        if (result.nextCursor === null || result.nextCursor === undefined) break;
        cursor = result.nextCursor;
      }
      return items;
    },
  });
}
