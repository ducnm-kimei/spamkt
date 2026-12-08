import type { BookingSetupChecklist } from '@spamkt/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';

export const setupChecklistKey = (branchId: string) =>
  ['settings', 'booking', 'checklist', branchId] as const;

export function useSetupChecklist(branchId: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  useEffect(
    () =>
      client.getMutationCache().subscribe((event) => {
        if (event.type === 'updated' && event.action.type === 'success') {
          const queryKey = setupChecklistKey(branchId);
          void client
            .cancelQueries({ queryKey })
            .then(() => client.invalidateQueries({ queryKey }));
        }
      }),
    [client, branchId],
  );
  return useQuery<BookingSetupChecklist>({
    queryKey: setupChecklistKey(branchId),
    enabled: !!branchId,
    queryFn: ({ signal }) =>
      unwrap(
        session.api().GET('/branches/{branchId}/booking-settings/checklist', {
          params: { path: { branchId } },
          signal,
        }),
      ),
    staleTime: 0,
    refetchOnMount: 'always',
  });
}
