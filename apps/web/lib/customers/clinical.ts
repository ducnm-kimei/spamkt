'use client';
// S3-18i; US-CUS-09; brainstorm §3.11; invariants 2, 7, 8: the skin/health read. Loaded only while
// its tab is open, never kept (gcTime 0), never refetched behind the user (each read is an audit
// row) and removed from the cache when the tab closes. The cache is memory-only (query-provider).
import { DISPLAY_TIME_ZONE, type CustomerConsents } from '@spamkt/shared';
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, type Me } from '@/lib/auth/use-me';

export const CLINICAL_KEY = (id: string) => ['customers', 'clinical', id] as const;

export const CLINICAL_QUERY_OPTIONS = {
  gcTime: 0,
  staleTime: Infinity,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
  retry: false,
} as const;

export type ClinicalGate = 'no_permission' | 'loading' | 'no_consent' | 'ready';

/** Permission first (display only; the API checks again), then a consent in force. */
export function clinicalGate(
  me: Pick<Me, 'permissions'> | undefined,
  consents: Pick<CustomerConsents, 'effective'> | undefined,
): ClinicalGate {
  if (me === undefined) return 'loading';
  if (!can(me, 'customer.clinical.view')) return 'no_permission';
  if (consents === undefined) return 'loading';
  return consents.effective?.status === 'granted' ? 'ready' : 'no_consent';
}

/** `GET /customers/{id}/clinical`: one audited view per request; `enabled` false asks nothing. */
export function useCustomerClinical(id: string, enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: [...CLINICAL_KEY(id), 'record'] as const,
    queryFn: () =>
      unwrap(session.api().GET('/customers/{id}/clinical', { params: { path: { id } } })),
    enabled,
    ...CLINICAL_QUERY_OPTIONS,
  });
}

function forgetClinical(client: QueryClient, id: string) {
  void client.cancelQueries({ queryKey: CLINICAL_KEY(id) });
  client.removeQueries({ queryKey: CLINICAL_KEY(id) });
}

/**
 * Drops every skin/health query of the customer when the caller unmounts (tab left, page closed) and
 * whenever `keep` turns false (the gate left 'ready', e.g. a withdrawn consent seen on refetch), so a
 * consent granted again later reads (and audits) anew instead of showing the old record.
 */
export function useForgetClinical(id: string, keep = true) {
  const client = useQueryClient();
  useEffect(() => {
    if (!keep) forgetClinical(client, id);
  }, [client, id, keep]);
  useEffect(() => () => forgetClinical(client, id), [client, id]);
}

/** dd/MM/yyyy (or dd/MM) in Asia/Ho_Chi_Minh. */
export const clinicalDay = (iso: string, withYear = true) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: DISPLAY_TIME_ZONE,
    day: '2-digit',
    month: '2-digit',
    ...(withYear ? { year: 'numeric' } : {}),
  }).format(new Date(iso));
