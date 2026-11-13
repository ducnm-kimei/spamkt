// S3-18m; US-CUS-03; brainstorm §3.16; invariants 2, 7: calls (only through session.api()) of the
// customer tag catalogue. The API checks tenant.settings on every write.
import { CUSTOMER_SETTINGS_ERROR_CODES } from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, unwrap } from '../api/client';
import { useAuthSession } from '../auth/auth-provider';
import type { components } from '../api/schema';

export type CustomerTagErrorKey = 'TAG_NAME_TAKEN' | 'TAG_LIMIT_REACHED' | 'generic';

export function customerTagErrorKey(error: unknown): CustomerTagErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  switch (error.code) {
    case CUSTOMER_SETTINGS_ERROR_CODES.TAG_NAME_TAKEN:
      return 'TAG_NAME_TAKEN';
    case CUSTOMER_SETTINGS_ERROR_CODES.TAG_LIMIT_REACHED:
      return 'TAG_LIMIT_REACHED';
    default:
      return 'generic';
  }
}

const TAG_CATALOG_KEY = ['customers', 'tag-catalog'] as const;
const FILTER_TAGS_KEY = ['inbox', 'filter-tags'] as const;

/** `GET /customer-tags`, archived tags included; `enabled` false makes no request. */
export function useCustomerTagCatalog(enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: TAG_CATALOG_KEY,
    queryFn: () => unwrap(session.api().GET('/customer-tags')),
    select: (page) => page.items,
    enabled,
  });
}

function useReloadTags() {
  const client = useQueryClient();
  return () =>
    Promise.all([
      client.invalidateQueries({ queryKey: TAG_CATALOG_KEY }),
      client.invalidateQueries({ queryKey: FILTER_TAGS_KEY }),
    ]);
}

export function useCreateCustomerTag() {
  const session = useAuthSession();
  const reload = useReloadTags();
  return useMutation({
    mutationFn: (body: components['schemas']['CreateCustomerTagBodyDto']) =>
      unwrap(session.api().POST('/customer-tags', { body })),
    onSuccess: reload,
  });
}

export function useUpdateCustomerTag() {
  const session = useAuthSession();
  const reload = useReloadTags();
  return useMutation({
    mutationFn: ({
      id,
      ...body
    }: components['schemas']['UpdateCustomerTagBodyDto'] & { id: string }) =>
      unwrap(session.api().PATCH('/customer-tags/{id}', { params: { path: { id } }, body })),
    onSuccess: reload,
  });
}
