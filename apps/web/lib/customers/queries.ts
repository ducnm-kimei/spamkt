'use client';
// S3-18a; US-CUS-01; brainstorm §3.2; invariants 2, 7: the customer list query. The filters only
// become query parameters; the API scopes the list and masks every phone. Nothing but ids and
// enums is kept in the key: the search text is the one free value and lives in memory only.
import type { CustomerListQuery } from '@spamkt/shared';
import { CUSTOMER_PAGE_DEFAULT, CUSTOMER_SEARCH_MAX, CUSTOMER_SEARCH_MIN } from '@spamkt/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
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
  duplicates: (customerId: string | null) =>
    ['customers', 'duplicates', customerId ?? '*'] as const,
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

/** S3-18b; `POST /customers`. Success refreshes the lists; the body is never kept anywhere else. */
export function useCreateCustomer() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { fullName: string; primaryBranchId: string; phone?: string }) =>
      unwrap(session.api().POST('/customers', { body })),
    onSuccess: () => client.invalidateQueries({ queryKey: ['customers', 'list'] }),
  });
}

/** S3-18b; `GET /customers/duplicates`: phone pairs (never by Zalo id), already scoped and masked. */
export function useCustomerDuplicates(customerId: string | null, enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: CUSTOMERS_KEYS.duplicates(customerId),
    enabled,
    retry: false,
    queryFn: () =>
      unwrap(
        session.api().GET('/customers/duplicates', {
          params: { query: customerId ? { customerId } : {} },
        }),
      ),
  });
}

/** S3-18c; `GET /customer-fields`: the definitions that label and order the profile's custom values. */
export function useCustomerFieldDefs(enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: ['customers', 'field-defs'] as const,
    enabled,
    retry: false,
    staleTime: 300_000,
    queryFn: async () => (await unwrap(session.api().GET('/customer-fields'))).items,
  });
}
