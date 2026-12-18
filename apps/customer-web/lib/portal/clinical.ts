'use client';
// Consent hooks for the customer's clinical view (skin photos and metrics). Nothing here touches
// browser storage or logs; clinical data lives only in the query cache and is purged on withdrawal.
import type { PortalConsentBody } from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { call, portalClient } from './public';

export const CLINICAL_KEY = ['portal', 'me', 'clinical'] as const;
export const CONSENTS_KEY = [...CLINICAL_KEY, 'consents'] as const;
export const CLINICAL_VIEWS_KEY = [...CLINICAL_KEY, 'view'] as const;
export const clinicalViewKey = (id: string) => [...CLINICAL_KEY, 'view', id] as const;

export function useConsents() {
  return useQuery({
    queryKey: CONSENTS_KEY,
    queryFn: () => call(() => portalClient().GET('/portal/me/consents')),
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
}

export function useRecordConsent() {
  const qc = useQueryClient();
  return useMutation({
    retry: false,
    mutationFn: (body: PortalConsentBody) =>
      call(() => portalClient().POST('/portal/me/consents', { body })),
    onSuccess: (data, body) => {
      qc.setQueryData(CONSENTS_KEY, data);
      if (body.status === 'withdrawn') void purgeClinicalViews(qc);
    },
  });
}

/** Drops every cached clinical view (not the consents). */
export async function purgeClinicalViews(qc: QueryClient) {
  await qc.cancelQueries({ queryKey: CLINICAL_VIEWS_KEY });
  qc.removeQueries({ queryKey: CLINICAL_VIEWS_KEY });
}

/** Drops all clinical cache, consents included. S13-07 hooks this to the sign-out button (not built yet). */
export async function purgeClinicalCache(qc: QueryClient) {
  await qc.cancelQueries({ queryKey: CLINICAL_KEY });
  qc.removeQueries({ queryKey: CLINICAL_KEY });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Where the consent screen returns to: a package page for a well-formed id, else the list. */
export function consentReturnPath(goi: string | string[] | undefined): string {
  return typeof goi === 'string' && UUID_RE.test(goi)
    ? `/lieu-trinh/${goi.toLowerCase()}`
    : '/lieu-trinh';
}
