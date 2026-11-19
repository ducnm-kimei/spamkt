import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';

export const TENANT_BOOKING_KEY = ['settings', 'booking', 'tenant'] as const;

export function useTenantBooking(enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: TENANT_BOOKING_KEY,
    queryFn: () => unwrap(session.api().GET('/tenant/booking')),
    enabled,
  });
}

export function usePatchTenantBooking() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: components['schemas']['BookingPatchDto']) =>
      unwrap(session.api().PATCH('/tenant/booking', { body })),
    onSuccess: (response) => client.setQueryData(TENANT_BOOKING_KEY, response),
  });
}
