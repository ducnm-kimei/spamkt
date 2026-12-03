'use client';

import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { INVENTORY_QUERY_KEY } from './queries';

export type Supplier = components['schemas']['SupplierDto'];
export interface SupplierFilters {
  q?: string;
  status?: Supplier['status'] | 'all';
}
export const SUPPLIERS_KEY = [...INVENTORY_QUERY_KEY, 'suppliers'] as const;

export function useSuppliers(filters: SupplierFilters) {
  const session = useAuthSession();
  const { q, status = 'active' } = filters;
  return useInfiniteQuery({
    queryKey: [...SUPPLIERS_KEY, 'list', { q, status }],
    retry: false,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      unwrap(
        session.api().GET('/inventory/suppliers', {
          params: {
            query: {
              limit: 50,
              status,
              ...(q ? { q } : {}),
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
}

export function useCreateSupplier() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: components['schemas']['CreateSupplierBodyDto']) =>
      unwrap(session.api().POST('/inventory/suppliers', { body })),
    onSettled: () => client.invalidateQueries({ queryKey: SUPPLIERS_KEY }),
  });
}

export function useUpdateSupplier() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      body,
    }: {
      id: string;
      body: components['schemas']['UpdateSupplierBodyDto'];
    }) =>
      unwrap(session.api().PATCH('/inventory/suppliers/{id}', { params: { path: { id } }, body })),
    onSettled: () => client.invalidateQueries({ queryKey: SUPPLIERS_KEY }),
  });
}

function useSupplierStatusAction(action: 'archive' | 'restore') {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      unwrap(
        session
          .api()
          .POST(
            action === 'archive'
              ? '/inventory/suppliers/{id}/archive'
              : '/inventory/suppliers/{id}/restore',
            { params: { path: { id } } },
          ),
      ),
    onSettled: () => client.invalidateQueries({ queryKey: SUPPLIERS_KEY }),
  });
}

export function useArchiveSupplier() {
  return useSupplierStatusAction('archive');
}

export function useRestoreSupplier() {
  return useSupplierStatusAction('restore');
}
