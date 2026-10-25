// Anti-escalation (S1-08b; docs/plan/permissions.md §3.2, §4.3, §6; CLAUDE.md invariant 3): nobody
// grants, assigns or acts with more than they hold. PURE and shared: the API refuses with these
// (403 ROLE_ESCALATION), the web app hides what they refuse, S1-20's test suite reuses them.
//
// A grant (p, s) given at a location is covered by the actor's effective Scope of p (rbac.ts) by
// the documented hierarchy own < assigned < branch < all, with branch coverage checked apart:
//   all       the actor has p at `all`;
//   branch    `all`, or the actor's branch set holds the location's branch. A chain-wide location
//             (branch_id NULL) means every branch, present and future: only `all` covers it;
//   assigned  `assigned`, or anything covering `branch` at the location;
//   own       `own`, or anything covering `assigned`.
// Rules on top: system roles are read-only (P-01 (a)), owner-only permissions go to no custom role,
// only an owner may act on an owner or hand out the owner role. Ownership transfer and keeping the
// last active owner are the mutation APIs' transaction rules (S1-13), not decided here.
import {
  isValidPermissionScope,
  type Permission,
  PERMISSION_CATALOGUE,
  type PermissionScope,
  permissionSchema,
  permissionScopeSchema,
} from './permissions.ts';
import type { EffectivePermissions, Scope } from './rbac.ts';
import type { SystemRoleKey } from './system-role-templates.ts';

/** Where a role is (or will be) assigned: a branch id, or null for chain-wide. */
export type RoleLocation = string | null;

export interface RoleGrants {
  /** roles.system_key; null for a custom role. */
  readonly systemKey: SystemRoleKey | null;
  readonly grants: readonly { readonly permission: string; readonly scope: string }[];
}

export type EscalationVerdict =
  | { readonly ok: true }
  | {
      readonly ok: false;
      /** PERMISSION_DENIED: lacks the managing permission (403). OUTSIDE_SCOPE: holds it, not at
       * that location. ROLE_ESCALATION: a grant above the actor's. SYSTEM_ROLE: system roles are
       * read-only. OWNER_ONLY: an owner-only permission on a custom role. OWNER_TARGET: only an
       * owner acts on an owner or the owner role. INVALID_GRANT: not a catalogue grant. */
      readonly reason:
        | 'PERMISSION_DENIED'
        | 'OUTSIDE_SCOPE'
        | 'ROLE_ESCALATION'
        | 'SYSTEM_ROLE'
        | 'OWNER_ONLY'
        | 'OWNER_TARGET'
        | 'INVALID_GRANT';
    };

const OK: EscalationVerdict = Object.freeze({ ok: true });
const no = (reason: Exclude<EscalationVerdict, { ok: true }>['reason']): EscalationVerdict => ({
  ok: false,
  reason,
});

/** Whether `actor` (the actor's Scope of a permission) covers `scope` at `location`. */
export function coversAt(
  actor: Scope | undefined,
  scope: PermissionScope,
  location: RoleLocation,
): boolean {
  if (actor === undefined) return false;
  if (actor.all) return true;
  const branch = location !== null && actor.branchIds.includes(location);
  if (scope === 'all') return false;
  if (scope === 'branch') return branch;
  if (scope === 'assigned') return actor.assigned || branch;
  return actor.own || actor.assigned || branch;
}

type Parsed = { readonly permission: Permission; readonly scope: PermissionScope };

/** The grants as catalogue grants, or undefined if any is not one (never granted then). */
function parseGrants(grants: RoleGrants['grants']): Parsed[] | undefined {
  const parsed: Parsed[] = [];
  for (const grant of grants) {
    const permission = permissionSchema.safeParse(grant.permission);
    const scope = permissionScopeSchema.safeParse(grant.scope);
    if (!permission.success || !scope.success) return undefined;
    if (!isValidPermissionScope(permission.data, scope.data)) return undefined;
    parsed.push({ permission: permission.data, scope: scope.data });
  }
  return parsed;
}

/** Whether `actor` may hold every grant of `role` at `location`. */
const grantsCovered = (actor: EffectivePermissions, grants: Parsed[], location: RoleLocation) =>
  grants.every((g) => coversAt(actor.permissions[g.permission], g.scope, location));

/**
 * May `actor` give `role` to a staff member at `location` (permissions.md §6, second rule)? Needs
 * `user.manage` covering the location, every grant of the role covered there, and, for the owner
 * role or an owner target, an owner actor.
 */
export function canAssign(
  actor: EffectivePermissions,
  input: {
    readonly role: RoleGrants;
    readonly location: RoleLocation;
    /** The staff member: whether they are an owner (trusted, from the database). */
    readonly target: { readonly isOwner: boolean };
  },
): EscalationVerdict {
  const manage = actor.permissions['user.manage'];
  if (manage === undefined) return no('PERMISSION_DENIED');
  if ((input.target.isOwner || input.role.systemKey === 'owner') && !actor.isOwner) {
    return no('OWNER_TARGET');
  }
  if (!coversAt(manage, 'branch', input.location)) return no('OUTSIDE_SCOPE');
  const grants = parseGrants(input.role.grants);
  if (grants === undefined) return no('INVALID_GRANT');
  return grantsCovered(actor, grants, input.location) ? OK : no('ROLE_ESCALATION');
}

/**
 * May `actor` create a custom role, or change one, to `role` (permissions.md §6, first and third
 * rules)? Needs `role.manage`; system roles are read-only; owner-only permissions are refused. A
 * new role (no locations) needs each grant at its rank: `branch` is covered by `all` or by any
 * branch the actor holds it at. A role in use must be assignable again at EVERY location it is
 * assigned at (canAssign there, owner targets aside: those are the assignment APIs' check).
 */
export function canGrantRole(
  actor: EffectivePermissions,
  input: {
    /** null: a new role; else the role being changed. */
    readonly current: { readonly systemKey: SystemRoleKey | null } | null;
    readonly next: RoleGrants['grants'];
    /** Where the role is assigned now (one entry per assignment location). */
    readonly locations: readonly RoleLocation[];
  },
): EscalationVerdict {
  if (actor.permissions['role.manage'] === undefined) return no('PERMISSION_DENIED');
  if (input.current !== null && input.current.systemKey !== null) return no('SYSTEM_ROLE');
  const grants = parseGrants(input.next);
  if (grants === undefined) return no('INVALID_GRANT');
  if (grants.some((g) => PERMISSION_CATALOGUE[g.permission].ownerOnly)) return no('OWNER_ONLY');
  if (input.locations.length === 0) {
    const branches = (s: Scope | undefined) => s !== undefined && (s.all || s.branchIds.length > 0);
    const covered = grants.every((g) => {
      const held = actor.permissions[g.permission];
      return g.scope === 'branch' ? branches(held) : coversAt(held, g.scope, null);
    });
    return covered ? OK : no('ROLE_ESCALATION');
  }
  const role = { systemKey: null, grants: input.next };
  for (const location of input.locations) {
    const verdict = canAssign(actor, { role, location, target: { isOwner: false } });
    if (!verdict.ok) return verdict;
  }
  return OK;
}

/**
 * Whether `actor` is not weaker than `target` (permissions.md §4.3, §6): only an owner acts on an
 * owner, and the actor holds every permission of the target with a scope covering each part of the
 * target's: `all` by `all`; each target branch at that branch; `assigned` and `own` by the
 * hierarchy, at any of the target's branches `locations` (where the target is assigned).
 */
export function isNotWeakerThan(
  actor: EffectivePermissions,
  target: EffectivePermissions,
  locations: readonly RoleLocation[],
): boolean {
  if (target.isOwner && !actor.isOwner) return false;
  const anywhere = (held: Scope | undefined, scope: PermissionScope) =>
    coversAt(held, scope, null) || locations.some((l) => coversAt(held, scope, l));
  for (const [permission, scope] of Object.entries(target.permissions) as [Permission, Scope][]) {
    const held = actor.permissions[permission];
    if (scope.all && !held?.all) return false;
    if (scope.branchIds.some((b) => !coversAt(held, 'branch', b))) return false;
    if (scope.assigned && !anywhere(held, 'assigned')) return false;
    if (scope.own && !anywhere(held, 'own')) return false;
  }
  return true;
}
