'use client';
import { useQuery } from '@tanstack/react-query';
import { unwrap } from '../api/client';
import { useAuthSession } from '../auth/auth-provider';
import type { Me } from '../auth/use-me';
import { assignableRoles, canListRoles, type RoleOption } from './assignable';

/** Roles the caller may put on someone (see assignable.ts); the role list is read only when allowed. */
export function useAssignableRoles(me: Me): RoleOption[] {
  const session = useAuthSession();
  const roles = useQuery({
    queryKey: ['roles', 'list'],
    queryFn: () => unwrap(session.api().GET('/roles', { params: { query: { limit: 100 } } })),
    enabled: canListRoles(me),
  });
  return assignableRoles(me, roles.data?.items);
}
