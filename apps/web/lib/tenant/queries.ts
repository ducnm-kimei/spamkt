'use client';
import { useQuery } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import { useAuthSession, useAuthStatus } from '@/lib/auth/auth-provider';

export const TENANT_KEY = ['tenant'] as const;

export function useTenantProfile() {
  const session = useAuthSession();
  const status = useAuthStatus();
  return useQuery({
    queryKey: TENANT_KEY,
    queryFn: () => unwrap(session.api().GET('/tenant')),
    enabled: status === 'authenticated',
  });
}
