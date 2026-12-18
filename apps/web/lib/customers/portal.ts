'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { unwrap, type ApiClient } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';

export const PORTAL_STAFF_KEYS = {
  status: (id: string) => ['customers', 'portal', id] as const,
} as const;

export interface PortalStatus {
  state: 'available' | 'disabled' | 'suspended';
  hasAccount: boolean;
  used: boolean;
  lastLoginAt: string | null;
  liveSessions: number;
  phones: { identityId: string; masked: string }[];
}

export interface PortalCodeBody {
  purpose: 'register' | 'reset';
  phoneIdentityId?: string;
}

export interface PortalCodeResult {
  codeId: string;
  expiresAt: string;
  masked: string;
  phoneMasked: string;
  purpose: 'register' | 'reset';
}

export function usePortalStatus(id: string, enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: PORTAL_STAFF_KEYS.status(id),
    enabled,
    retry: false,
    queryFn: () =>
      unwrap(session.api().GET('/customers/{id}/portal', { params: { path: { id } } })),
  });
}

export function useRevokePortalSessions(id: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: () =>
      unwrap(session.api().POST('/customers/{id}/portal/revoke', { params: { path: { id } } })),
    onSuccess: () => client.invalidateQueries({ queryKey: PORTAL_STAFF_KEYS.status(id) }),
  });
}

export async function issuePortalCode(
  api: ApiClient,
  id: string,
  body: PortalCodeBody,
): Promise<PortalCodeResult> {
  return unwrap(api.POST('/customers/{id}/portal/code', { params: { path: { id } }, body }));
}
