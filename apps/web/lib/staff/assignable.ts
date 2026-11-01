// What the "Cơ sở – Role" pickers offer. Display only: apps/api checks every assignment against
// the caller's own grants (ROLE_ESCALATION), so a wrong guess here is refused there, never granted.
//
// - Branches: the active branches the caller's roles cover (`/me`), plus "Toàn chuỗi" for owners
//   only (a chain-wide assignment needs a chain-wide caller).
// - Roles: GET /roles needs role.manage, which a manager lacks; then the roles the caller holds
//   themselves are the ones they can pass on (permissions.md: nobody grants more than they have).
//   The owner role is offered to owners only.
import type { Me } from '../auth/use-me';
import { can } from '../auth/use-me';

export interface RoleOption {
  readonly id: string;
  readonly name: string;
  readonly systemKey: string | null;
}

/** Value of the "chain-wide" choice in a branch <select>. */
export const CHAIN_WIDE = '*';

export function canListRoles(me: Me): boolean {
  return me.isOwner || can(me, 'role.manage');
}

export function ownRoles(me: Me): RoleOption[] {
  const byId = new Map<string, RoleOption>();
  for (const { role } of me.memberships) byId.set(role.id, role);
  return [...byId.values()];
}

export function assignableRoles(me: Me, all: readonly RoleOption[] | undefined): RoleOption[] {
  const source = canListRoles(me) && all ? all : ownRoles(me);
  return source.filter((role) => role.systemKey !== 'owner' || me.isOwner);
}

export function assignableBranches(me: Me): { value: string; name: string | null }[] {
  const branches = me.branches.map((b) => ({ value: b.id, name: b.name as string | null }));
  return me.isOwner ? [{ value: CHAIN_WIDE, name: null }, ...branches] : branches;
}
