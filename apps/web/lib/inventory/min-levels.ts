'use client';

import type { MinLevelsPutBody } from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { operations } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { AuthSession } from '@/lib/auth/session';
import { PRODUCTS_KEY, type Product } from './products';
import { INVENTORY_QUERY_KEY, runInventoryRequest } from './queries';
import { ALERTS_KEY } from './settings';

type MinLevelPage = operations['listMinLevels']['responses'][200]['content']['application/json'];
export type MinLevelItem = MinLevelPage['items'][number];
type AlertPage = operations['listInventoryAlerts']['responses'][200]['content']['application/json'];
export type LowStockAlertItem = Extract<AlertPage['items'][number], { kind: 'low_stock' }>;

export const MIN_LEVELS_KEY = [...INVENTORY_QUERY_KEY, 'min-levels'] as const;
const STOCK_PREFIX = [...INVENTORY_QUERY_KEY, 'stock'] as const;
const PAGE_LIMIT = 50;

function guard(session: Pick<AuthSession, 'identityGeneration'>, generation: number) {
  if (session.identityGeneration() !== generation)
    throw new DOMException('Identity changed', 'AbortError');
}

/** Reads every cursor page in one request chain; any failed page fails the whole read. */
async function allPages<T>(
  read: (cursor: string | undefined) => Promise<{ items: T[]; nextCursor: string | null }>,
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await read(cursor);
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return items;
}

/** Every configured minimum, optionally for one warehouse (cursor pages of 50). */
export function useMinLevels(generation: number, warehouseId: string | null | undefined) {
  const session = useAuthSession();
  const scope = warehouseId === undefined ? 'all' : warehouseId;
  return useQuery({
    queryKey: [...MIN_LEVELS_KEY, generation, scope],
    enabled: scope !== null && scope !== '',
    retry: false,
    queryFn: ({ signal }) => {
      guard(session, generation);
      return runInventoryRequest(session, () =>
        allPages((cursor) =>
          unwrap(
            session.api().GET('/inventory/min-levels', {
              params: {
                query: {
                  limit: PAGE_LIMIT,
                  ...(scope && scope !== 'all' ? { warehouseId: scope } : {}),
                  ...(cursor ? { cursor } : {}),
                },
              },
              signal,
            }),
          ),
        ),
      );
    },
  });
}

/** Server-computed aggregate low-stock alerts (all pages); never inferred per lot on the client. */
export function useLowStockAlerts(generation: number) {
  const session = useAuthSession();
  return useQuery({
    queryKey: [...ALERTS_KEY, generation, 'low_stock'],
    retry: false,
    queryFn: async ({ signal }) => {
      guard(session, generation);
      const items = await runInventoryRequest(session, () =>
        allPages((cursor) =>
          unwrap(
            session.api().GET('/inventory/alerts', {
              params: {
                query: { kind: 'low_stock', limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
              },
              signal,
            }),
          ),
        ),
      );
      return items.filter((item): item is LowStockAlertItem => item.kind === 'low_stock');
    },
  });
}

/** Active retail and consumable products from every catalog page, for minimum configuration. */
export function useMinimumProducts(generation: number, enabled = true) {
  const session = useAuthSession();
  return useQuery({
    queryKey: [...PRODUCTS_KEY, 'minimum-choices', generation],
    enabled,
    retry: false,
    queryFn: async ({ signal }): Promise<Product[]> => {
      guard(session, generation);
      const items = await runInventoryRequest(session, () =>
        allPages((cursor) =>
          unwrap(
            session.api().GET('/inventory/products', {
              params: {
                query: { limit: PAGE_LIMIT, status: 'active', ...(cursor ? { cursor } : {}) },
              },
              signal,
            }),
          ),
        ),
      );
      return items.filter(
        (product) =>
          product.status === 'active' &&
          (product.kind === 'retail' || product.kind === 'consumable'),
      );
    },
  });
}

/** PUT of minimum levels only: no balance or document write. Never retried automatically. */
export function useSaveMinLevels(generation: number) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    retry: false,
    mutationFn: (body: MinLevelsPutBody) => {
      guard(session, generation);
      return runInventoryRequest(session, () =>
        unwrap(session.api().PUT('/inventory/min-levels', { body })),
      );
    },
    onSuccess: async () => {
      if (session.identityGeneration() !== generation) return;
      await Promise.all([
        client.invalidateQueries({ queryKey: MIN_LEVELS_KEY }),
        client.invalidateQueries({ queryKey: ALERTS_KEY }),
        client.invalidateQueries({ queryKey: STOCK_PREFIX }),
      ]);
    },
  });
}
