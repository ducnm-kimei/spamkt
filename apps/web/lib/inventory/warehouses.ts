'use client';

import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { INVENTORY_QUERY_KEY, runInventoryRequest } from './queries';

export type Warehouse = components['schemas']['WarehouseDto'];
export interface WarehouseFilters {
  status?: Warehouse['status'] | 'all';
  branchId?: string;
}
export const WAREHOUSES_KEY = [...INVENTORY_QUERY_KEY, 'warehouses'] as const;

export function useWarehouses(filters: WarehouseFilters) {
  const session = useAuthSession();
  const { status = 'active', branchId } = filters;
  return useInfiniteQuery({
    queryKey: [...WAREHOUSES_KEY, 'list', { status, branchId }],
    retry: false,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      unwrap(
        session.api().GET('/inventory/warehouses', {
          params: {
            query: {
              limit: 50,
              status,
              ...(branchId ? { branchId } : {}),
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
}

export function useCreateWarehouse() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: components['schemas']['CreateWarehouseBodyDto']) =>
      unwrap(session.api().POST('/inventory/warehouses', { body })),
    onSettled: () => client.invalidateQueries({ queryKey: WAREHOUSES_KEY }),
  });
}

export function useUpdateWarehouse() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      body,
    }: {
      id: string;
      body: components['schemas']['UpdateWarehouseBodyDto'];
    }) =>
      unwrap(session.api().PATCH('/inventory/warehouses/{id}', { params: { path: { id } }, body })),
    onSettled: () => client.invalidateQueries({ queryKey: WAREHOUSES_KEY }),
  });
}

function useWarehouseStatusAction(action: 'archive' | 'restore') {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      unwrap(
        session
          .api()
          .POST(
            action === 'archive'
              ? '/inventory/warehouses/{id}/archive'
              : '/inventory/warehouses/{id}/restore',
            { params: { path: { id } } },
          ),
      ),
    onSettled: () => client.invalidateQueries({ queryKey: WAREHOUSES_KEY }),
  });
}

export function useArchiveWarehouse() {
  return useWarehouseStatusAction('archive');
}

export function useRestoreWarehouse() {
  return useWarehouseStatusAction('restore');
}

/**
 * Moves the branch default to one warehouse. The badge moves only after every loaded list page is
 * refetched from the server (no optimistic badge); a result for an old identity is dropped.
 */
export function useSetDefaultWarehouse(generation: number) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    retry: false,
    mutationFn: ({ id, expectedVersion }: { id: string; expectedVersion: number }) => {
      if (session.identityGeneration() !== generation)
        throw new DOMException('Identity changed', 'AbortError');
      return runInventoryRequest(session, () =>
        unwrap(
          session.api().POST('/inventory/warehouses/{id}/default', {
            params: { path: { id: id.toLowerCase() } },
            body: { expectedVersion },
          }),
        ),
      );
    },
    onSuccess: async () => {
      if (session.identityGeneration() !== generation) return;
      await client.refetchQueries({ queryKey: WAREHOUSES_KEY });
    },
  });
}
