'use client';
// S3-18h; US-CUS-08; brainstorm §3.9; invariants 2, 3, 7, 8: the consent queries. Recording is
// append-only on the server; after one the skin/health cache is dropped so a stale read cannot show.
import type { ConsentRecordBody } from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';

export const CONSENT_KEY = (id: string) => ['customers', 'consents', id] as const;

/** `GET /customers/{id}/consents`; `enabled` false makes no request. */
export function useCustomerConsents(id: string, enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: CONSENT_KEY(id),
    queryFn: () =>
      unwrap(session.api().GET('/customers/{id}/consents', { params: { path: { id } } })),
    enabled,
    retry: false,
    staleTime: 0,
  });
}

/** `POST /customers/{id}/consents`; success refreshes the consents and removes the clinical cache. */
export function useRecordConsent(id: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: ConsentRecordBody) =>
      unwrap(session.api().POST('/customers/{id}/consents', { params: { path: { id } }, body })),
    onSuccess: async () => {
      client.removeQueries({ queryKey: ['customers', 'clinical', id] });
      await client.invalidateQueries({ queryKey: CONSENT_KEY(id) });
    },
  });
}
