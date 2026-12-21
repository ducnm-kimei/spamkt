'use client';

import type { StockBalance } from '@spamkt/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { INVENTORY_QUERY_KEY } from './queries';
import { useWarehouses, type Warehouse } from './warehouses';

export const STOCK_KEY = [...INVENTORY_QUERY_KEY, 'stock'] as const;
// Q-76 (2a): fallback for callers without settings; the stock page passes the configured
// expiryAlertDays and never falls back to this value silently.
export const EXPIRY_WARNING_DAYS = 30;
export type StockFilters = {
  warehouseId?: string;
  productId?: string;
  lotCode?: string;
  q?: string;
};
type StockPage = { items: StockBalance[]; nextCursor: string | null };

export function useStockBalances(filters: StockFilters, options?: { enabled?: boolean }) {
  const session = useAuthSession();
  return useInfiniteQuery({
    queryKey: [...STOCK_KEY, 'balances', filters],
    retry: false,
    enabled: options?.enabled ?? true,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }): Promise<StockPage> => {
      const query = { limit: 50, ...filters, ...(pageParam ? { cursor: pageParam } : {}) };
      return unwrap(session.api().GET('/inventory/balances', { params: { query }, signal }));
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
}

export function useAllWarehouses() {
  const list = useWarehouses({ status: 'all' });
  const { hasNextPage, isFetchingNextPage, isError, fetchNextPage } = list;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && !isError) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, isError, fetchNextPage]);
  const warehouses: Warehouse[] = list.data?.pages.flatMap((page) => page.items) ?? [];
  return { warehouses, isPending: list.isPending, isError };
}

export function expiryStatus(
  expiryDate: string | null,
  today: string,
  warnDays = EXPIRY_WARNING_DAYS,
): 'ok' | 'expiring' | 'expired' {
  if (expiryDate === null) return 'ok';
  if (expiryDate < today) return 'expired';
  const [year, month, day] = today.split('-');
  const warningDate = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day) + warnDays));
  return expiryDate <= warningDate.toISOString().slice(0, 10) ? 'expiring' : 'ok';
}

export function displayQuantity(q: string): string {
  const [integer = '', fraction = ''] = q.split('.');
  const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const decimal = fraction.replace(/0+$/, '');
  return decimal ? `${grouped},${decimal}` : grouped;
}
