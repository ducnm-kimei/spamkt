'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { unwrap } from '@/lib/api/client';
import type { operations } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { AuthSession } from '@/lib/auth/session';
import { INVENTORY_QUERY_KEY, runInventoryRequest } from './queries';

export type InventorySettings =
  operations['getInventorySettings']['responses'][200]['content']['application/json'];
export type InventorySettingsBody =
  operations['putInventorySettings']['requestBody']['content']['application/json'];

export const INVENTORY_SETTINGS_KEY = [...INVENTORY_QUERY_KEY, 'settings'] as const;
// Compatibility key read by the purchase-order approval consumers.
export const APPROVAL_SETTINGS_KEY = [...INVENTORY_QUERY_KEY, 'approval-settings'] as const;
export const ALERTS_KEY = [...INVENTORY_QUERY_KEY, 'alerts'] as const;
const STOCK_PREFIX = [...INVENTORY_QUERY_KEY, 'stock'] as const;

export const settingsKey = (generation: number) => [...INVENTORY_SETTINGS_KEY, generation] as const;

/** The current identity generation; re-renders when a login or logout replaces the identity. */
export function useIdentityGeneration(): number {
  const session = useAuthSession();
  return useSyncExternalStore(
    session.subscribe,
    () => session.identityGeneration(),
    () => 0,
  );
}

export const isAbort = (error: unknown): boolean =>
  error instanceof DOMException && error.name === 'AbortError';

function guard(session: Pick<AuthSession, 'identityGeneration'>, generation: number) {
  if (session.identityGeneration() !== generation)
    throw new DOMException('Identity changed', 'AbortError');
}

/** One GET of the tenant inventory settings, bound to the identity that asked for it. */
export function fetchInventorySettings(
  session: AuthSession,
  generation: number,
  signal: AbortSignal,
): Promise<InventorySettings> {
  guard(session, generation);
  return runInventoryRequest(session, () =>
    unwrap(session.api().GET('/inventory/settings', { signal })),
  );
}

/** Fail closed: an error stays an error (no guessed defaults), retried only on request. */
export function useInventorySettings(generation: number, enabled = true) {
  const session = useAuthSession();
  return useQuery<InventorySettings>({
    queryKey: settingsKey(generation),
    enabled,
    retry: false,
    queryFn: ({ signal }) => fetchInventorySettings(session, generation, signal),
  });
}

export function useSaveInventorySettings(generation: number) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    retry: false,
    mutationFn: (body: InventorySettingsBody) => {
      guard(session, generation);
      return runInventoryRequest(session, () =>
        unwrap(session.api().PUT('/inventory/settings', { body })),
      );
    },
    onSuccess: async (saved) => {
      if (session.identityGeneration() !== generation) return;
      client.setQueryData(settingsKey(generation), saved);
      client.setQueryData([...APPROVAL_SETTINGS_KEY, generation], saved);
      await Promise.all([
        client.invalidateQueries({ queryKey: APPROVAL_SETTINGS_KEY, refetchType: 'none' }),
        client.invalidateQueries({ queryKey: STOCK_PREFIX }),
        client.invalidateQueries({ queryKey: ALERTS_KEY }),
      ]);
    },
  });
}
