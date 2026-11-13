'use client';
// S3-18a; US-CUS-01; brainstorm §3.2; invariants 2, 7: the customer list query. The filters only
// become query parameters; the API scopes the list and masks every phone. Nothing but ids and
// enums is kept in the key: the search text is the one free value and lives in memory only.
import type { CustomerListQuery } from '@spamkt/shared';
import { CUSTOMER_PAGE_DEFAULT, CUSTOMER_SEARCH_MAX, CUSTOMER_SEARCH_MIN } from '@spamkt/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { CUSTOMER_KEYS } from '@/lib/inbox/customer';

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

/** S3-18d; `PATCH /customers/{id}`. Success reloads the profile (cached under `summaryId`) and the
 * lists; the body (personal data) is never put into an error or kept after the call. */
export function useUpdateCustomer(profileId: string, summaryId: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: components['schemas']['UpdateCustomerBodyDto']) =>
      unwrap(session.api().PATCH('/customers/{id}', { params: { path: { id: profileId } }, body })),
    onSuccess: async () => {
      void client.invalidateQueries({ queryKey: ['customers', 'list'] });
      await client.invalidateQueries({ queryKey: CUSTOMER_KEYS.summary(summaryId) });
    },
  });
}
