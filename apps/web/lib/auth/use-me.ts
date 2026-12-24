'use client';
// GET /api/me: the signed-in user, their branches and effective permissions. Used to draw the menu;
// the API still checks every request. Cached in memory only and dropped with the session.
import type { Permission } from '@spamkt/shared';
import { useQuery } from '@tanstack/react-query';
import { unwrap } from '../api/client';
import { useAuthSession, useAuthStatus } from './auth-provider';
import type { components } from '../api/schema';

export type Me = components['schemas']['MeResponseDto'];
export const ME_QUERY_KEY = ['me'] as const;

export function useMe() {
  const session = useAuthSession();
  const status = useAuthStatus();
  return useQuery({
    queryKey: ME_QUERY_KEY,
    queryFn: () => unwrap(session.api().GET('/me')),
    enabled: status === 'authenticated',
    staleTime: 60_000,
  });
}

/** Whether the user holds a permission in some scope (display only): the scope must have a real
 * part, an empty one grants nothing. */
export const can = (me: Pick<Me, 'permissions'>, permission: Permission): boolean => {
  const scope = me.permissions[permission];
  return (
    scope !== undefined && (scope.all || scope.assigned || scope.own || scope.branchIds.length > 0)
  );
};

/** Whether the permission reaches this branch (display only): the whole tenant or the branch
 * itself; an assigned or own scope covers no branch. */
export const permissionCovers = (
  me: Pick<Me, 'permissions'>,
  permission: Permission,
  branchId: string,
): boolean => {
  const scope = me.permissions[permission];
  return scope !== undefined && (scope.all || scope.branchIds.includes(branchId.toLowerCase()));
};
