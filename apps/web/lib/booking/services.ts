import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';

export const SERVICES_KEY = ['settings', 'booking', 'services'] as const;
type StatusUpdate = Pick<
  components['schemas']['UpdateBookingServiceBodyDto'],
  'version' | 'status'
>;

export function useServices() {
  const session = useAuthSession();
  return useQuery({
    queryKey: SERVICES_KEY,
    queryFn: async () => {
      const data = await unwrap(
        session.api().GET('/services', { params: { query: { includeArchived: 'true' } } }),
      );
      return data.items;
    },
  });
}

export function useUpdateService() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: { id: string } & StatusUpdate) =>
      unwrap(session.api().PATCH('/services/{id}', { params: { path: { id } }, body })),
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: SERVICES_KEY }),
        client.invalidateQueries({ queryKey: ['settings', 'booking', 'branch-services'] }),
      ]),
  });
}

export function formatVnd(n: number | null): string {
  return n === null ? '' : new Intl.NumberFormat('vi-VN').format(n) + 'đ';
}
