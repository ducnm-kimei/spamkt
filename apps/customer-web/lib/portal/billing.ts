'use client';
// The signed-in "Đơn hàng" data: the customer's own treatment history, orders and payments, read
// page by page. All keys live under ME_KEY so signing out (removeQueries on ME_KEY) drops them.
import { useInfiniteQuery } from '@tanstack/react-query';
import type { paths } from '../api/schema';
import { vnDate } from '../booking/time';
import { ME_KEY } from './booking';
import { call, portalClient } from './public';

export type OrderTab = 'treatment' | 'product';
export type MyOrder =
  paths['/portal/me/orders']['get']['responses'][200]['content']['application/json']['items'][number];
export type MyPayment =
  paths['/portal/me/payments']['get']['responses'][200]['content']['application/json']['items'][number];
export type MyTreatmentEntry =
  paths['/portal/me/treatment-history']['get']['responses'][200]['content']['application/json']['items'][number];
export type MyBalanceEntry =
  paths['/portal/me/balance-history']['get']['responses'][200]['content']['application/json']['items'][number];
export const ORDERS_KEY = [...ME_KEY, 'orders'] as const;
export const PAYMENTS_KEY = [...ME_KEY, 'payments'] as const;
export const TREATMENT_HISTORY_KEY = [...ME_KEY, 'treatment-history'] as const;
export const BALANCE_HISTORY_KEY = [...ME_KEY, 'balance-history'] as const;

export function useMyTreatmentHistory(enabled = true) {
  return useInfiniteQuery({
    queryKey: TREATMENT_HISTORY_KEY,
    enabled,
    queryFn: ({ pageParam }) =>
      call(() =>
        portalClient().GET('/portal/me/treatment-history', {
          params: { query: { limit: 20, cursor: pageParam } },
        }),
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchOnWindowFocus: true,
  });
}

export function useMyOrders(tab: OrderTab | undefined, enabled = true) {
  return useInfiniteQuery({
    queryKey: [...ORDERS_KEY, tab ?? 'all'],
    enabled,
    queryFn: ({ pageParam }) =>
      call(() =>
        portalClient().GET('/portal/me/orders', {
          params: {
            query: { limit: 20, cursor: pageParam, ...(tab === undefined ? {} : { tab }) },
          },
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

export function useMyBalanceHistory(enabled = true) {
  return useInfiniteQuery({
    queryKey: BALANCE_HISTORY_KEY,
    enabled,
    queryFn: ({ pageParam }) =>
      call(() =>
        portalClient().GET('/portal/me/balance-history', {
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
