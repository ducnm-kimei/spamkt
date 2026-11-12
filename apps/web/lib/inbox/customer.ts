'use client';
// S3-17i; US-INB-11, US-CUS-04; brainstorm §3.9; invariants 2, 7: the customer behind the open
// conversation. Callers ask only with customer.view (the API checks again); a 403/404 means "no
// summary" and is not retried. Never skin/health routes; no note text is kept anywhere but the
// query cache.
import type { CustomerNoteItem } from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { useToast } from '@/components/ui/toast';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { refreshListHead } from './queries';

export const CUSTOMER_KEYS = {
  summary: (id: string) => ['inbox', 'customer', id] as const,
  notes: (id: string) => ['inbox', 'customer-notes', id] as const,
} as const;
const CUSTOMER_NOTES_SHOWN = 3;
export { useCustomerTagDefs } from './queries';

/** `GET /customers/{id}`; `enabled` false makes no request. */
export function useCustomerSummary(customerId: string | null, enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: CUSTOMER_KEYS.summary(customerId ?? ''),
    queryFn: () =>
      unwrap(session.api().GET('/customers/{id}', { params: { path: { id: customerId ?? '' } } })),
    enabled: enabled && customerId !== null,
    staleTime: 30_000,
    retry: false,
  });
}

/** The newest three `customer_note` items (the timeline filters each kind by permission). */
export function useCustomerNotes(customerId: string | null, enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: CUSTOMER_KEYS.notes(customerId ?? ''),
    queryFn: () =>
      unwrap(
        session.api().GET('/customers/{id}/timeline', {
          params: {
            path: { id: customerId ?? '' },
            query: { kinds: 'customer_note', limit: CUSTOMER_NOTES_SHOWN },
          },
        }),
      ),
    // The generated union names its variants by DTO; the wire value is the shared `kind`.
    select: (page) =>
      (page.items as unknown as { kind: string }[]).filter(
        (item): item is CustomerNoteItem => item.kind === 'customer_note',
      ),
    enabled: enabled && customerId !== null,
    staleTime: 30_000,
    retry: false,
  });
}

/**
 * PUT (attach, idempotent) or DELETE (detach) on `customerId` (the kept customer, `profile.id`);
 * on success reload the summary cached under `summaryId` (the id the query was asked with, which
 * differs after a merge) and refresh the list heads without waiting for them.
 */
export function useToggleCustomerTag(customerId: string, summaryId: string = customerId) {
  const session = useAuthSession();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const t = useTranslations('inbox.customer');
  const reloadCustomer = () =>
    queryClient.invalidateQueries({ queryKey: CUSTOMER_KEYS.summary(summaryId) });
  return useMutation({
    mutationFn: async ({ tagId, attach }: { tagId: string; attach: boolean }) => {
      const params = { params: { path: { id: customerId, tagId } } };
      const { response, error } = attach
        ? await session.api().PUT('/customers/{id}/tags/{tagId}', params)
        : await session.api().DELETE('/customers/{id}/tags/{tagId}', params);
      if (!response.ok) throw ApiError.fromResponse(response, error);
    },
    onSuccess: () => {
      // The list heads refresh in the background (not awaited); only the customer reload is awaited.
      for (const query of queryClient.getQueryCache().findAll({ queryKey: ['inbox', 'list'] })) {
        refreshListHead(queryClient, session.api(), query.queryKey).catch(() => undefined);
      }
      return reloadCustomer();
    },
    onError: () => {
      toast({ title: t('tagError'), kind: 'error' });
      void reloadCustomer();
    },
  });
}
