'use client';
// Consent hooks for the customer's clinical view (skin photos and metrics). Nothing here touches
// browser storage or logs; clinical data lives only in the query cache and is purged on withdrawal.
import type { PortalConsentBody } from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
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

/** The customer's skin data of one package. Every call writes an audit entry: no prefetch, no polling. */
export function useClinical(id: string, enabled: boolean) {
  return useQuery({
    queryKey: clinicalViewKey(id),
    enabled,
    queryFn: () =>
      call(() =>
        portalClient().GET('/portal/me/packages/{id}/clinical', { params: { path: { id } } }),
      ),
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
}

/** Hides the view and runs `onConceal` when the tab is hidden; `reveal` shows it again. */
export function useConcealOnHide(onConceal: () => void): [boolean, () => void] {
  const [concealed, setConcealed] = useState(false);
  useEffect(() => {
    const onChange = () => {
      if (document.visibilityState === 'hidden') {
        setConcealed(true);
        onConceal();
      }
    };
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, [onConceal]);
  const reveal = useCallback(() => setConcealed(false), []);
  return [concealed, reveal];
}
