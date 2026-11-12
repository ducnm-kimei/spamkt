'use client';
// S3-18a; US-CUS-01; brainstorm §3.2; invariants 2, 7: the customer list query. The filters only
// become query parameters; the API scopes the list and masks every phone. Nothing but ids and
// enums is kept in the key: the search text is the one free value and lives in memory only.
import type { CustomerListQuery } from '@spamkt/shared';
import { CUSTOMER_PAGE_DEFAULT, CUSTOMER_SEARCH_MAX, CUSTOMER_SEARCH_MIN } from '@spamkt/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';

export interface CustomerListFilters {
  q?: string;
  tagId?: string;
  source?: CustomerListQuery['source'] | '';
  tier?: CustomerListQuery['tier'] | '';
  stage?: CustomerListQuery['stage'] | '';
  assigneeUserId?: string;
}

export const CUSTOMERS_KEYS = {
  list: (filters: CustomerListFilters) => ['customers', 'list', filters] as const,
} as const;

/** The `GET /customers` query: empty keys dropped, a search of 2..100 code points, 30 per page. */
export function customerListQuery(filters: CustomerListFilters, cursor?: string | null) {
  const q = filters.q?.trim() ?? '';
  const length = Array.from(q).length;
  return {
    limit: CUSTOMER_PAGE_DEFAULT,
    ...(length >= CUSTOMER_SEARCH_MIN && length <= CUSTOMER_SEARCH_MAX ? { q } : {}),
    ...(filters.tagId ? { tagId: [filters.tagId] } : {}),
    ...(filters.source ? { source: filters.source } : {}),
    ...(filters.tier ? { tier: filters.tier } : {}),
    ...(filters.stage ? { stage: filters.stage } : {}),
    ...(filters.assigneeUserId ? { assigneeUserId: filters.assigneeUserId } : {}),
    ...(cursor ? { cursor } : {}),
  };
}

export function useCustomerList(filters: CustomerListFilters) {
  const session = useAuthSession();
  return useInfiniteQuery({
    queryKey: CUSTOMERS_KEYS.list(filters),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      unwrap(
        session.api().GET('/customers', {
          params: { query: customerListQuery(filters, pageParam) },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor,
  });
}
