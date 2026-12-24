'use client';
// S20-01b; invariants 2, 7: the read queries of the customer "Đơn & thu" tab. The API scopes and
// masks everything; amounts and reasons live only in the query cache.
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';

const ORDERS_PAGE = 30;
const PAYMENTS_PAGE = 50;
const RETURNS_PAGE = 50;

const all = (id: string) => ['customers', 'billing', id] as const;
export const BILLING_KEYS = {
  all,
  summary: (id: string) => [...all(id), 'summary'] as const,
  orders: (id: string) => [...all(id), 'orders'] as const,
  payments: (id: string) => [...all(id), 'payments'] as const,
  returns: (id: string, orderId: string) => [...all(id), 'returns', orderId] as const,
};

export function useCustomerBilling(id: string) {
  const session = useAuthSession();
  return useQuery({
    queryKey: BILLING_KEYS.summary(id),
    retry: false,
    queryFn: () =>
      unwrap(session.api().GET('/customers/{id}/billing', { params: { path: { id } } })),
  });
}

export function useCustomerOrders(id: string) {
  const session = useAuthSession();
  return useInfiniteQuery({
    queryKey: BILLING_KEYS.orders(id),
    retry: false,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      unwrap(
        session.api().GET('/customers/{id}/orders', {
          params: {
            path: { id },
            query: { limit: ORDERS_PAGE, ...(pageParam ? { cursor: pageParam } : {}) },
          },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor,
  });
}

/** Every payment page is read: per-order sums are only right over the whole ledger. */
export function useCustomerPayments(id: string) {
  const session = useAuthSession();
  const query = useInfiniteQuery({
    queryKey: BILLING_KEYS.payments(id),
    retry: false,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      unwrap(
        session.api().GET('/customers/{id}/payments', {
          params: {
            path: { id },
            query: { limit: PAYMENTS_PAGE, ...(pageParam ? { cursor: pageParam } : {}) },
          },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor,
  });
  const { hasNextPage, isFetchingNextPage, isError, fetchNextPage } = query;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && !isError) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, isError, fetchNextPage]);
  return { ...query, complete: query.isSuccess && !hasNextPage };
}

/** S33-05c: `returned` and `cancelBlockedBy` cover the whole order on every page. */
export function useOrderReturns(id: string, orderId: string, enabled: boolean) {
  const session = useAuthSession();
  return useInfiniteQuery({
    queryKey: BILLING_KEYS.returns(id, orderId),
    enabled,
    retry: false,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      unwrap(
        session.api().GET('/customers/{id}/orders/{oid}/returns', {
          params: {
            path: { id, oid: orderId },
            query: { limit: RETURNS_PAGE, ...(pageParam ? { cursor: pageParam } : {}) },
          },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor,
  });
}

const DEBTORS_PAGE = 30;

/** S20-01d; US-CUS-19: customers in debt, largest first. An empty `branchId` means every branch. */
export function useDebtors(branchId: string) {
  const session = useAuthSession();
  return useInfiniteQuery({
    // The billing mutations invalidate ['customers', 'debtors'].
    queryKey: ['customers', 'debtors', branchId] as const,
    retry: false,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      unwrap(
        session.api().GET('/reports/customer-debt', {
          params: {
            query: {
              limit: DEBTORS_PAGE,
              ...(pageParam ? { cursor: pageParam } : {}),
              ...(branchId ? { branchIds: branchId } : {}),
            },
          },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor,
  });
}
