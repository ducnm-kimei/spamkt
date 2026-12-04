'use client';

import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { AuthSession } from '@/lib/auth/session';
import { INVENTORY_QUERY_KEY, runInventoryRequest } from './queries';

export type InventoryService = components['schemas']['InventoryServiceDto'];
export type NormSet = components['schemas']['NormSetDto'];
export type PutNormSetBody = components['schemas']['PutNormSetBodyDto'];
export type Product = components['schemas']['ProductDto'];

export interface InventoryContext {
  readonly identityGeneration: number;
  readonly serviceId: string | null;
}

export interface CurrentContextGuard {
  readonly context: InventoryContext;
  isCurrent(): boolean;
  assertCurrent(): void;
  runIfCurrent<T>(callback: () => T): T | undefined;
}

export const inventoryServicesKey = (generation: number, search: string) =>
  [...INVENTORY_QUERY_KEY, generation, 'services', search] as const;

export const serviceNormsKey = (context: InventoryContext) =>
  [...INVENTORY_QUERY_KEY, context.identityGeneration, 'norms', context.serviceId] as const;

export const normProductsKey = (context: InventoryContext, search: string) =>
  [
    ...INVENTORY_QUERY_KEY,
    context.identityGeneration,
    'norm-products',
    context.serviceId,
    search,
  ] as const;

function contextAbortError(): DOMException {
  return new DOMException('Inventory context changed', 'AbortError');
}

export function useCurrentInventoryContext(
  identityGeneration: number,
  serviceId: string | null,
): CurrentContextGuard {
  const session = useAuthSession();
  const currentServiceId = useCurrentServiceId(serviceId);
  const context = { identityGeneration, serviceId } as const;
  const isCurrent = () =>
    serviceId !== null &&
    session.identityGeneration() === identityGeneration &&
    currentServiceId.current === serviceId;

  return {
    context,
    isCurrent,
    assertCurrent: () => {
      if (!isCurrent()) throw contextAbortError();
    },
    runIfCurrent: <T>(callback: () => T) => (isCurrent() ? callback() : undefined),
  };
}

function useCurrentServiceId(serviceId: string | null) {
  const ref = useRef(serviceId);
  ref.current = serviceId;
  return ref;
}

export async function runInCurrentContext<T>(
  session: Pick<AuthSession, 'identityGeneration'>,
  guard: CurrentContextGuard,
  request: () => Promise<T>,
): Promise<T> {
  return runInventoryRequest(session, async () => {
    guard.assertCurrent();
    try {
      const result = await request();
      guard.assertCurrent();
      return result;
    } catch (error) {
      guard.assertCurrent();
      throw error;
    }
  });
}

export function useInventoryServices(generation: number, search: string) {
  const session = useAuthSession();
  const q = search.trim();
  return useInfiniteQuery({
    queryKey: inventoryServicesKey(generation, q),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      runInventoryRequest(session, () =>
        unwrap(
          session.api().GET('/inventory/services', {
            params: { query: { q, limit: 50, ...(pageParam ? { cursor: pageParam } : {}) } },
            signal,
          }),
        ),
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
}

export function useServiceNorms(guard: CurrentContextGuard) {
  const session = useAuthSession();
  const serviceId = guard.context.serviceId;
  return useQuery({
    queryKey: serviceNormsKey(guard.context),
    enabled: serviceId !== null,
    queryFn: ({ signal }) =>
      runInCurrentContext(session, guard, () =>
        unwrap(
          session.api().GET('/inventory/services/{serviceId}/norms', {
            params: { path: { serviceId: serviceId! } },
            signal,
          }),
        ),
      ),
  });
}

export function useNormProducts(guard: CurrentContextGuard, search: string) {
  const session = useAuthSession();
  const q = search.trim();
  return useInfiniteQuery({
    queryKey: normProductsKey(guard.context, q),
    enabled: guard.context.serviceId !== null,
    retry: false,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      runInCurrentContext(session, guard, () =>
        unwrap(
          session.api().GET('/inventory/products', {
            params: {
              query: {
                limit: 50,
                kind: 'consumable',
                status: 'active',
                ...(q ? { q } : {}),
                ...(pageParam ? { cursor: pageParam } : {}),
              },
            },
            signal,
          }),
        ),
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
}

export interface ServiceNormMutationCallbacks {
  onSuccess?: (data: NormSet) => void;
  onError?: (error: unknown) => void;
  onSettled?: (data: NormSet | undefined, error: unknown | null) => void;
}

export function usePutServiceNorms(
  guard: CurrentContextGuard,
  callbacks: ServiceNormMutationCallbacks = {},
) {
  const session = useAuthSession();
  const client = useQueryClient();
  const serviceId = guard.context.serviceId;
  const key = serviceNormsKey(guard.context);
  return useMutation({
    mutationKey: key,
    retry: false,
    mutationFn: (body: PutNormSetBody) => {
      if (serviceId === null) return Promise.reject(contextAbortError());
      return runInCurrentContext(session, guard, () =>
        unwrap(
          session.api().PUT('/inventory/services/{serviceId}/norms', {
            params: { path: { serviceId } },
            body,
          }),
        ),
      );
    },
    onSuccess: (data) => {
      if (!guard.isCurrent()) return;
      client.setQueryData(key, data);
      void client.invalidateQueries({ queryKey: key });
      callbacks.onSuccess?.(data);
    },
    onError: (error) => {
      if (guard.isCurrent()) callbacks.onError?.(error);
    },
    onSettled: (data, error) => {
      if (guard.isCurrent()) callbacks.onSettled?.(data, error);
    },
  });
}
