// Anti-escalation (S1-08b; docs/plan/permissions.md §3.2, §4.3, §6; CLAUDE.md invariant 3): nobody
// grants, assigns or acts with more than they hold. PURE and shared: the API refuses with these
// (403 ROLE_ESCALATION), the web app hides what they refuse, S1-20's test suite reuses them.
//
// A grant (p, s) is covered by the actor's effective Scope of p (rbac.ts) by the documented rank
// own < assigned < branch < all (§6), with branch coverage checked apart:
//   all       the actor has p at `all`;
//   branch    `all`, or the actor holds p at the grant's branch. A chain-wide location (branch_id
//             NULL) means every branch, present and future: only `all` covers it. A new role, not
//             assigned anywhere yet, needs p at some branch;
//   assigned  `all`, `assigned`, or p at any branch; own  the same, or `own`.
// `assigned` / `own` are relative to the user, not to a branch (§4.2: "không giới hạn thêm theo cơ
// sở"), so where they are granted does not matter: they only ever show records explicitly assigned
// to the user, or the user's own. Visibility at another branch widens only through an assignment,
// which needs an assigning permission (chat.assign) covering THAT branch (owner decision on #234).
// Rules on top: system roles are read-only (P-01 (a)); system-only permissions go to no custom role;
// `audit.view` at `branch` is not grantable until S1-23 (as in rbac.ts); only an owner acts on an
// owner or hands out the owner role, checked after scope so an out-of-scope target reveals nothing.
// Ownership transfer and keeping the last active owner are the mutation APIs' rules (S1-13).
import {
  customRoleGrantSchema,
  type Permission,
  type PermissionGrant,
  permissionGrantSchema,
  type PermissionScope,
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

type Reason =
  /** Lacks the managing permission (user.manage / role.manage): 403 PERMISSION_DENIED. */
  | 'PERMISSION_DENIED'
  /** Holds it, but not at that location. */
  | 'OUTSIDE_SCOPE'
  /** A grant above the actor's. */
  | 'ROLE_ESCALATION'
  /** System roles are read-only. */
  | 'SYSTEM_ROLE'
  /** A system-only permission on a custom role. */
  | 'OWNER_ONLY'
  /** Only an owner acts on an owner or the owner role. */
  | 'OWNER_TARGET'
  /** Not a catalogue grant, or not grantable yet (`audit.view` at `branch`). */
  | 'INVALID_GRANT';
export type EscalationVerdict =
  { readonly ok: true } | { readonly ok: false; readonly reason: Reason };

const OK: EscalationVerdict = Object.freeze({ ok: true });
const no = (reason: Reason): EscalationVerdict => ({ ok: false, reason });

/**
 * Whether `actor` (the actor's Scope of a permission) covers `scope` granted at `location`
 * (undefined: a new role, not assigned anywhere yet). See the header.
 */
export function coversAt(
  actor: Scope | undefined,
  scope: PermissionScope,
  location: RoleLocation | undefined,
): boolean {
  if (actor === undefined) return false;
  if (actor.all) return true;
  const anyBranch = actor.branchIds.length > 0;
  if (scope === 'all') return false;
  if (scope === 'branch') {
    return location === undefined
      ? anyBranch
      : location !== null && actor.branchIds.includes(location);
  }
  if (scope === 'assigned') return actor.assigned || anyBranch;
  return actor.own || actor.assigned || anyBranch;
}

/**
 * Whether a custom role's (whole) grants keep `chat.send` within `chat.view` (owner decision
 * 05/11, permissions.md §3 rule 8): send endpoints are authorised by the `chat.send` scope,
 * conversation visibility by `chat.view`, so a role must not send where it cannot see. Coverage,
 * not rank: `assigned` matches records assigned to the user at ANY branch, so `branch` does not
 * cover it. `chat.send` at S needs `chat.view` at S or `all`; `chat.queue` is not `chat.view`.
 */
export function sendWithinView(grants: readonly PermissionGrant[]): boolean {
  const view = new Set(grants.filter((g) => g.permission === 'chat.view').map((g) => g.scope));
  return grants.every((g) => g.permission !== 'chat.send' || view.has(g.scope) || view.has('all'));
}

/**
 * The grants of a role checked with the catalogue's schemas, or why they cannot be granted.
 * `wholeCustomRole`: the list is ALL the grants of a custom role (not a delta, a single cell or a
 * system template), so the whole-role rule sendWithinView applies too.
 */
function checkGrants(
  grants: RoleGrants['grants'],
  systemRole: boolean,
  wholeCustomRole: boolean,
): { readonly grants: PermissionGrant[] } | { readonly reason: Reason } {
  const parsed: PermissionGrant[] = [];
  for (const grant of grants) {
    const valid = permissionGrantSchema.safeParse(grant);
    if (!valid.success) return { reason: 'INVALID_GRANT' };
    if (!systemRole && !customRoleGrantSchema.safeParse(grant).success)
      return { reason: 'OWNER_ONLY' };
    if (valid.data.permission === 'audit.view' && valid.data.scope === 'branch') {
      return { reason: 'INVALID_GRANT' };
    }
    parsed.push(valid.data);
  }
  if (wholeCustomRole && !sendWithinView(parsed)) return { reason: 'INVALID_GRANT' };
  return { grants: parsed };
}

/** Escalation-only, one-way implications of held permissions; never system-only or sensitive.
 * Queue visibility is already included in chat.view at branch/all (ERD decision 11).
 * Keep the requested permission/scope/location intact; assigned/own cannot cover a branch.
 */
const IMPLIED_BY: Partial<Record<Permission, Permission>> = { 'chat.queue': 'chat.view' };

function holdsAt(
  actor: EffectivePermissions,
  permission: Permission,
  scope: PermissionScope,
  location: RoleLocation | undefined,
): boolean {
  const implying = IMPLIED_BY[permission];
  return (
    coversAt(actor.permissions[permission], scope, location) ||
    (implying !== undefined && coversAt(actor.permissions[implying], scope, location))
  );
}

const covered = (
  actor: EffectivePermissions,
  grants: readonly PermissionGrant[],
  location: RoleLocation | undefined,
) => grants.every((g) => holdsAt(actor, g.permission, g.scope, location));

/**
 * May `actor` give `role` to a staff member at `location` (§6, second rule)? `user.manage`
 * covering the location; every grant of the role covered there; an owner actor for the owner role
 * or an owner target.
 */
export function canAssign(
  actor: EffectivePermissions,
  input: {
    readonly role: RoleGrants;
    readonly location: RoleLocation;
    /** The staff member: whether they are an owner (trusted, from the database). */
    readonly target: { readonly isOwner: boolean };
    /** `role.grants` is only part of the role (an edit's delta): skip whole-role rules. */
    readonly partial?: boolean;
  },
): EscalationVerdict {
  const manage = actor.permissions['user.manage'];
  if (manage === undefined) return no('PERMISSION_DENIED');
  if (!coversAt(manage, 'branch', input.location)) return no('OUTSIDE_SCOPE');
  const ownerRole = input.role.systemKey === 'owner';
  if ((input.target.isOwner || ownerRole) && !actor.isOwner) return no('OWNER_TARGET');
  const checked = checkGrants(
    input.role.grants,
    input.role.systemKey !== null,
    input.role.systemKey === null && input.partial !== true,
  );
  if ('reason' in checked) return no(checked.reason);
  // The owner holds the whole catalogue by definition, shift.register included (as in canGrantRole).
  if (actor.isOwner) return OK;
  return covered(actor, checked.grants, input.location) ? OK : no('ROLE_ESCALATION');
}

/**
 * May `actor` create a custom role, or change one, to `next` (§6, first and third rules)?
 * `role.manage`; system roles are read-only; system-only and not-yet-grantable grants are refused.
 * A new role (no locations) needs each grant at its rank. A role in use needs `role.manage`
 * covering, and every new grant covered at, EACH distinct location it is assigned at.
 */
export function canGrantRole(
  actor: EffectivePermissions,
  input: {
    /** null: a new role; else the role being changed. */
    readonly current: { readonly systemKey: SystemRoleKey | null } | null;
    readonly next: RoleGrants['grants'];
    /** Where the role is assigned now (one entry per assignment; duplicates are fine). */
    readonly locations: readonly RoleLocation[];
    /** `next` is only part of the role (an edit's delta, one matrix cell): skip whole-role rules. */
    readonly partial?: boolean;
  },
): EscalationVerdict {
  const manage = actor.permissions['role.manage'];
  if (manage === undefined) return no('PERMISSION_DENIED');
  if (input.current !== null && input.current.systemKey !== null) return no('SYSTEM_ROLE');
  const checked = checkGrants(input.next, false, input.partial !== true);
  if ('reason' in checked) return no(checked.reason);
  // The owner holds the whole catalogue by definition (even a permission its template omits, such
  // as shift.register): cloning any system role must stay possible. System-only grants were
  // refused above.
  if (actor.isOwner) return OK;
  const locations = [...new Set(input.locations)];
  if (locations.length === 0)
    return covered(actor, checked.grants, undefined) ? OK : no('ROLE_ESCALATION');
  for (const location of locations) {
    if (!coversAt(manage, 'branch', location)) return no('OUTSIDE_SCOPE');
    if (!covered(actor, checked.grants, location)) return no('ROLE_ESCALATION');
  }
  return OK;
}

/**
 * Whether `actor` is not weaker than `target` (§4.3, §6): only an owner acts on an owner, and the
 * actor holds every permission of the target with each part of the target's Scope covered: `all`
 * by `all`, each target branch at that branch, `assigned` / `own` by the rank.
 */
export function isNotWeakerThan(
  actor: EffectivePermissions,
  target: EffectivePermissions,
): boolean {
  if (target.isOwner && !actor.isOwner) return false;
  if (actor.isOwner) return true; // the whole catalogue by definition (shift.register is not in its template)
  for (const [permission, scope] of Object.entries(target.permissions) as [Permission, Scope][]) {
    if (scope.all && !holdsAt(actor, permission, 'all', undefined)) return false;
    if (scope.branchIds.some((b) => !holdsAt(actor, permission, 'branch', b))) return false;
    if (scope.assigned && !holdsAt(actor, permission, 'assigned', undefined)) return false;
    if (scope.own && !holdsAt(actor, permission, 'own', undefined)) return false;
  }
  return true;
}
