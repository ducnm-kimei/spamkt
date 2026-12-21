'use client';

import { LOGO_CONTENT_TYPES } from '@spamkt/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { putToSlot } from '@/lib/portal/image-upload';
import { INVENTORY_QUERY_KEY } from './queries';

export type Product = components['schemas']['ProductDto'];
export interface ProductFilters {
  q?: string;
  kind?: Product['kind'];
  status?: Product['status'] | 'all';
}
export const PRODUCTS_KEY = [...INVENTORY_QUERY_KEY, 'products'] as const;

export function useProducts(filters: ProductFilters) {
  const session = useAuthSession();
  const { q, kind, status = 'active' } = filters;
  return useInfiniteQuery({
    queryKey: [...PRODUCTS_KEY, 'list', { q, kind, status }],
    retry: false,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      unwrap(
        session.api().GET('/inventory/products', {
          params: {
            query: {
              limit: 50,
              status,
              ...(q ? { q } : {}),
              ...(kind ? { kind } : {}),
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
}

// Disabled until the user explicitly reloads after a version conflict; never replace a draft silently.
export function useProductReload(id: string) {
  const session = useAuthSession();
  return useQuery({
    queryKey: [...PRODUCTS_KEY, 'detail', id],
    enabled: false,
    retry: false,
    queryFn: ({ signal }) =>
      unwrap(session.api().GET('/inventory/products/{id}', { params: { path: { id } }, signal })),
  });
}

export function useProductFetcher(): (id: string) => Promise<Product> {
  const session = useAuthSession();
  const client = useQueryClient();
  return useCallback(
    (id: string) =>
      client.fetchQuery({
        queryKey: [...PRODUCTS_KEY, 'detail', id],
        retry: false,
        queryFn: ({ signal }) =>
          unwrap(
            session.api().GET('/inventory/products/{id}', { params: { path: { id } }, signal }),
          ),
      }),
    [client, session],
  );
}

export function useCreateProduct() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: components['schemas']['CreateProductBodyDto']) =>
      unwrap(session.api().POST('/inventory/products', { body })),
    onSettled: () => client.invalidateQueries({ queryKey: PRODUCTS_KEY }),
  });
}

export function useUpdateProduct() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      body,
    }: {
      id: string;
      body: components['schemas']['UpdateProductBodyDto'];
    }) =>
      unwrap(session.api().PATCH('/inventory/products/{id}', { params: { path: { id } }, body })),
    onSettled: () => client.invalidateQueries({ queryKey: PRODUCTS_KEY }),
  });
}

export function useUploadProductImage() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({
      id,
      file,
      expectedVersion,
    }: {
      id: string;
      file: File;
      expectedVersion: number;
    }) => {
      const api = session.api();
      const slot = await unwrap(
        api.POST('/inventory/products/image-uploads', {
          body: { contentType: file.type as (typeof LOGO_CONTENT_TYPES)[number] },
        }),
      );
      await putToSlot(slot, file);
      return unwrap(
        api.POST('/inventory/products/{id}/image', {
          params: { path: { id } },
          body: { uploadKey: slot.uploadKey, expectedVersion },
        }),
      );
    },
    onSuccess: () => client.invalidateQueries({ queryKey: PRODUCTS_KEY }),
  });
}

export function useRemoveProductImage() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, expectedVersion }: { id: string; expectedVersion: number }) =>
      unwrap(
        session.api().POST('/inventory/products/{id}/image/remove', {
          params: { path: { id } },
          body: { expectedVersion },
        }),
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: PRODUCTS_KEY }),
  });
}

function useProductStatusAction(action: 'archive' | 'restore') {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      unwrap(
        session
          .api()
          .POST(
            action === 'archive'
              ? '/inventory/products/{id}/archive'
              : '/inventory/products/{id}/restore',
            { params: { path: { id } } },
          ),
      ),
    onSettled: () => client.invalidateQueries({ queryKey: PRODUCTS_KEY }),
  });
}

export function useArchiveProduct() {
  return useProductStatusAction('archive');
}
export function useRestoreProduct() {
  return useProductStatusAction('restore');
}
