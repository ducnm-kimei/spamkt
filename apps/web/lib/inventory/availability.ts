'use client';

import { useQuery } from '@tanstack/react-query';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { Me } from '@/lib/auth/use-me';
import { canViewInventory } from './access';
import { INVENTORY_AVAILABILITY_QUERY_KEY } from './queries';

const INVENTORY_FEATURES: ReadonlySet<string> = new Set(['inventory']);
const NO_FEATURES: ReadonlySet<string> = new Set();

export type InventoryAvailability = 'pending' | 'enabled' | 'disabled' | 'denied' | 'error';

export function useInventoryAvailability(me: Me | undefined): InventoryAvailability {
  const session = useAuthSession();
  const authorized = me !== undefined && canViewInventory(me);
  const query = useQuery({
    queryKey: INVENTORY_AVAILABILITY_QUERY_KEY,
    enabled: authorized,
    staleTime: 5 * 60 * 1000,
    retry: false,
    queryFn: ({ signal }) =>
      unwrap(
        session.api().GET('/inventory/warehouses', {
          params: { query: { limit: 1 } },
          signal,
        }),
      ),
  });

  if (!authorized) return 'denied';
  if (query.isPending) return 'pending';
  if (!query.isError) return 'enabled';
  if (
    query.error instanceof ApiError &&
    query.error.status === 403 &&
    query.error.code === 'INVENTORY_DISABLED'
  ) {
    return 'disabled';
  }
  if (query.error instanceof ApiError && query.error.status === 403) return 'denied';
  return 'error';
}

export function useInventoryFeatures(me: Me): ReadonlySet<string> {
  return useInventoryAvailability(me) === 'enabled' ? INVENTORY_FEATURES : NO_FEATURES;
}
