// Effective permissions (S1-08a; docs/plan/permissions.md §1, §4; CLAUDE.md invariants 2-3): what a
// user may do, computed from their role assignments. PURE and browser-safe: the API's resolver
// (S1-08) loads the assignments, the API enforces, the web app only hides what the API refuses.
//
// A Scope is an OR-union, never a maximum rank: `assigned` plus branch B is "records assigned to me
// anywhere, or anything at B", which neither `branch` nor `assigned` alone describes. `all` covers
// every record of the tenant, so it absorbs the other parts. An empty union is no grant: the
// permission is absent from EffectivePermissions (403 PERMISSION_DENIED, not an empty list).
//
// Eligibility (§4.1): a user who is not `active` has nothing; an assignment at a branch that is not
// `active` (archived) grants nothing. Each grant of an eligible assignment adds:
//   all       the whole tenant;
//   branch    the assignment's branch, or every ACTIVE branch for a chain-wide assignment
//             (branch_id NULL);
//   assigned  records assigned to the user, own  records of the user: at any branch (§4.2).
// Grants that are not in the catalogue, have a scope the permission does not accept, or are
// owner-only on a role other than the owner's are ignored: malformed security data never grants.
// Ownership is a separate fact (`isOwner`: an eligible owner-role assignment), never inferred from
// holding permissions. The UI branch selector only narrows (narrowScope), it never widens.
import { z } from 'zod';
import {
  isValidPermissionScope,
  type Permission,
  PERMISSION_CATALOGUE,
  type PermissionScope,
  permissionSchema,
  permissionScopeSchema,
} from './permissions.ts';
import type { SystemRoleKey } from './system-role-templates.ts';

const branchIdSchema = z.uuid();

/**
 * Effective scope of one permission: an OR-union of its parts. Canonical form: `all` alone, or a
 * sorted, duplicate-free branch list with the `assigned` / `own` flags, at least one part set.
 */
export const scopeSchema = z
  .strictObject({
    all: z.boolean(),
    branchIds: z.array(branchIdSchema),
    assigned: z.boolean(),
    own: z.boolean(),
  })
  .refine((s) => !s.all || (s.branchIds.length === 0 && !s.assigned && !s.own), {
    message: '`all` absorbs every other part',
  })
  .refine((s) => s.all || s.branchIds.length > 0 || s.assigned || s.own, {
    message: 'An empty scope is no grant',
  })
  .refine((s) => s.branchIds.every((id, i) => i === 0 || s.branchIds[i - 1]! < id), {
    message: 'Branch ids must be sorted and unique',
  });
export type Scope = z.infer<typeof scopeSchema>;

/** What a user may do in their tenant: the owner fact, and one Scope per granted permission. */
export const effectivePermissionsSchema = z.strictObject({
  isOwner: z.boolean(),
  permissions: z.partialRecord(permissionSchema, scopeSchema),
});
export type EffectivePermissions = z.infer<typeof effectivePermissionsSchema>;

/** One role assignment as the resolver loads it (user_branch_roles joined with its role). */
export interface RoleAssignment {
  /** null: chain-wide (branch_id NULL). */
  readonly branch: { readonly id: string; readonly status: string } | null;
  readonly role: {
    /** roles.system_key; null for a custom role. */
    readonly systemKey: SystemRoleKey | null;
    /** role_permissions rows, as stored (validated here). */
    readonly grants: readonly { readonly permission: string; readonly scope: string }[];
  };
}

export interface EffectivePermissionsInput {
  /** users.status: only `active` grants anything. */
  readonly userStatus: string;
  readonly assignments: readonly RoleAssignment[];
  /** Ids of the tenant's active branches: what a chain-wide `branch` grant covers. */
  readonly activeBranchIds: readonly string[];
}

const NOTHING: EffectivePermissions = Object.freeze({ isOwner: false, permissions: {} });

type Union = { all: boolean; branchIds: Set<string>; assigned: boolean; own: boolean };

/** The canonical Scope of a union, or undefined when it is empty. */
function canonical(union: Union): Scope | undefined {
  if (union.all) return { all: true, branchIds: [], assigned: false, own: false };
  const branchIds = [...union.branchIds].sort();
  const scope = { all: false, branchIds, assigned: union.assigned, own: union.own };
  return branchIds.length > 0 || scope.assigned || scope.own ? scope : undefined;
}

/** Computes a user's effective permissions from their assignments (see the header). */
export function effectivePermissionsOf(input: EffectivePermissionsInput): EffectivePermissions {
  if (input.userStatus !== 'active') return NOTHING;
  const active = input.activeBranchIds.filter((id) => branchIdSchema.safeParse(id).success);
  const unions = new Map<Permission, Union>();
  let isOwner = false;
  for (const { branch, role } of input.assignments) {
    if (
      branch !== null &&
      (branch.status !== 'active' || !branchIdSchema.safeParse(branch.id).success)
    ) {
      continue;
    }
    const owner = role.systemKey === 'owner';
    isOwner ||= owner;
    for (const grant of role.grants) {
      const permission = permissionSchema.safeParse(grant.permission);
      const scope = permissionScopeSchema.safeParse(grant.scope);
      if (!permission.success || !scope.success) continue;
      if (!isValidPermissionScope(permission.data, scope.data)) continue;
      if (PERMISSION_CATALOGUE[permission.data].ownerOnly && !owner) continue;
      let union = unions.get(permission.data);
      if (union === undefined) {
        union = { all: false, branchIds: new Set(), assigned: false, own: false };
        unions.set(permission.data, union);
      }
      add(union, scope.data, branch === null ? active : [branch.id]);
    }
  }
  const permissions: Partial<Record<Permission, Scope>> = {};
  for (const [permission, union] of unions) {
    const scope = canonical(union);
    if (scope !== undefined) permissions[permission] = scope;
  }
  return { isOwner, permissions };
}

function add(union: Union, scope: PermissionScope, branches: readonly string[]): void {
  if (scope === 'all') union.all = true;
  else if (scope === 'branch') for (const id of branches) union.branchIds.add(id);
  else if (scope === 'assigned') union.assigned = true;
  else union.own = true;
}

/** The Scope of `permission`, or undefined when the user lacks it (403 PERMISSION_DENIED). */
export const scopeOf = (effective: EffectivePermissions, permission: Permission) =>
  effective.permissions[permission];

/**
 * `scope` narrowed by the UI branch selector to `branchId`: `all` and the branch list keep only
 * that branch; `assigned` / `own` stay as they are (the caller also filters records by branch).
 * Never wider than `scope`; undefined when nothing is left.
 */
export function narrowScope(scope: Scope, branchId: string): Scope | undefined {
  return canonical({
    all: false,
    branchIds: new Set(scope.all || scope.branchIds.includes(branchId) ? [branchId] : []),
    assigned: scope.assigned,
    own: scope.own,
  });
}
