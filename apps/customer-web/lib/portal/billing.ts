'use client';
// The signed-in "Đơn hàng" data: the customer's own orders and payments, read page by page. Both
// keys live under ME_KEY so signing out (removeQueries on ME_KEY) drops them with the session.
import { useInfiniteQuery } from '@tanstack/react-query';
import { vnDate } from '../booking/time';
import { ME_KEY } from './booking';
import { call, portalClient } from './public';

export type OrderTab = 'treatment' | 'product';
export const ORDERS_KEY = [...ME_KEY, 'orders'] as const;
export const PAYMENTS_KEY = [...ME_KEY, 'payments'] as const;

export function useMyOrders(tab: OrderTab) {
  return useInfiniteQuery({
    queryKey: [...ORDERS_KEY, tab],
    queryFn: ({ pageParam }) =>
      call(() =>
        portalClient().GET('/portal/me/orders', {
          params: { query: { limit: 20, cursor: pageParam, tab } },
        }),
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchOnWindowFocus: true,
  });
}

export function useMyPayments(enabled = true) {
  return useInfiniteQuery({
    queryKey: PAYMENTS_KEY,
    enabled,
    queryFn: ({ pageParam }) =>
      call(() =>
        portalClient().GET('/portal/me/payments', {
          params: { query: { limit: 20, cursor: pageParam } },
        }),
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchOnWindowFocus: true,
  });
}

/** dd/mm/yyyy of an instant in Vietnam time. */
export function orderDate(iso: string): string {
  const [y, m, d] = vnDate(iso).split('-');
  return `${d}/${m}/${y}`;
}
