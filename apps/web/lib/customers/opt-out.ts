'use client';
// S6-14a; US-CMP opt-out; invariant 6: record or undo "customer refuses campaign messages". The
// server (S6-06) enforces; the UI only hides controls. Error text never comes from the server.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { components } from '@/lib/api/schema';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { CUSTOMER_KEYS } from '@/lib/inbox/customer';

export type OptOutAction = 'out' | 'in';
export const OPT_OUT_REASONS = {
  out: ['customer_request'],
  in: ['customer_request', 'entered_by_mistake'],
} as const;

export function optOutErrorKey(error: unknown): 'forbidden' | 'notFound' | 'generic' {
  if (error instanceof ApiError) {
    if (error.status === 403) return 'forbidden';
    if (error.status === 404) return 'notFound';
  }
  return 'generic';
}

export function useOptOutChange(summaryId: string) {
  const session = useAuthSession();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      customerId,
      action,
      reasonCode,
    }: {
      customerId: string;
      action: OptOutAction;
      reasonCode: string;
    }) => {
      const params = { params: { path: { id: customerId } } };
      return action === 'out'
        ? unwrap(
            session.api().POST('/customers/{id}/opt-out', {
              ...params,
              body: { reasonCode } as components['schemas']['CustomerOptOutBodyDto'],
            }),
          )
        : unwrap(
            session.api().POST('/customers/{id}/opt-in', {
              ...params,
              body: { reasonCode } as components['schemas']['CustomerOptInBodyDto'],
            }),
          );
    },
    onSuccess: (response) => {
      queryClient.setQueryData(CUSTOMER_KEYS.summary(summaryId), response);
      queryClient.setQueryData(CUSTOMER_KEYS.summary(response.id), response);
      void queryClient.invalidateQueries({ queryKey: ['inbox', 'conversation'] });
    },
  });
}
