// Custom role creation (S1-14d; US-TEN-14/15; CLAUDE.md invariants 2, 3, 8). The route is S1-14e.
// ONE transaction through PermissionChanges (kind role): the RBAC revision lock first (erd.md "Thứ
// tự khóa"; a role change takes no quota), and only then, in mutate: the actor's permissions are
// read AGAIN, the clone source is resolved, and the final grants are authorized as a NEW custom
// role (canGrantRole: role.manage, nothing beyond the actor's own scope or permissions, no
// owner-only grant). Identity is server-derived: id, tenant, creator, is_system false, no system
// key, version 1; the client names only the name, the source and the grants. The role, its grants
// and the role.created audit (ids and counts; the name is AUDIT_CHANGED) commit or roll back
// together. A new role has no holder, so no cache entry is stale.
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  canGrantRole,
  customRoleGrantSchema,
  type Role,
  ROLE_ERROR_CODES,
  type RoleCreateRequest,
  roleCreateRequestSchema,
  type RoleUpdateRequest,
  roleUpdateRequestSchema,
  roleSchema,
} from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { AppException } from '../../platform/errors/problem.filter.js';
import { AUDIT_CHANGED, type AuditContext } from '../audit/audit-entry.js';
import { PermissionChanges } from './permission-change.js';
import { loadEffectivePermissions } from './permissions.repository.js';
import { authorizeRoleChange, refuse } from './role-access.repository.js';
import {
  bumpRole,
  deleteCustomRole,
  findRole,
  hasRoleHolder,
  insertCustomRole,
  isRoleInUse,
  isRoleNameTaken,
  isSystemRole,
  replaceGrants,
} from './roles.repository.js';
import { scopedNotFound } from './scope-sql.js';

const isCopyable = (g: Role['grants'][number]) =>
  customRoleGrantSchema.safeParse(g).success &&
  !(g.permission === 'audit.view' && g.scope === 'branch');

/** Thrown inside mutate for an edit that changes nothing: rolls back (only locks were taken). */
class NoRoleChange extends Error {
  constructor(readonly role: Role) {
    super('no role change');
  }
}

const pairKey = (g: Role['grants'][number]) => `${g.permission}\u0000${g.scope}`;

/** Set equality of {permission, scope} pairs, order-independent. */
const sameGrants = (a: Role['grants'], b: Role['grants']) => {
  const left = new Set(a.map(pairKey));
  const right = new Set(b.map(pairKey));
  return left.size === right.size && [...left].every((k) => right.has(k));
};

/** Grants added, removed and re-scoped (new scope in `scopeChanged`, old in `scopeBefore`). */
function diffGrants(current: Role['grants'], next: Role['grants']) {
  const before = new Map(current.map((g) => [g.permission, g]));
  const after = new Map(next.map((g) => [g.permission, g]));
  const added = next.filter((g) => !before.has(g.permission));
  const removed = current.filter((g) => !after.has(g.permission));
  const scopeChanged = next.filter((g) => {
    const old = before.get(g.permission);
    return old !== undefined && old.scope !== g.scope;
  });
  const scopeBefore = scopeChanged.map((g) => before.get(g.permission)!);
  const pair = (g: Role['grants'][number]) => ({ permission: g.permission, scope: g.scope });
  return {
    added: added.map(pair),
    removed: removed.map(pair),
    scopeChanged: scopeChanged.map(pair),
    scopeBefore: scopeBefore.map(pair),
  };
}

const MAX_ROLE_VERSION = 2147483647;

@Injectable()
export class RolesService {
  constructor(@Inject(PermissionChanges) private readonly changes: PermissionChanges) {}

  /** Creates (or clones) a custom role and returns its detail, read in the same transaction. */
  async create(
    actor: { tenantId: string; userId: string },
    rawInput: RoleCreateRequest,
    context?: AuditContext,
  ): Promise<Role> {
    // Never trust the caller's normalization: re-validate before any lock or database work.
    const parsed = roleCreateRequestSchema.safeParse(rawInput);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const input = parsed.data;
    const roleId = uuidv7();
    const ctx = context === undefined ? {} : { context };
    try {
      return await this.changes.apply(actor.tenantId, {
        kind: 'role',
        targets: {},
        mutate: async (tx) => {
          const loaded = await loadEffectivePermissions(tx, actor.userId);
          if (loaded === undefined || loaded.effective.permissions['role.manage'] === undefined) {
            throw new AppException(403, 'PERMISSION_DENIED');
          }
          let grants = input.grants;
          if (input.basedOnRoleId !== undefined) {
            // findRole is tolerant: grants the catalogue no longer knows are already dropped.
            const source = await findRole(tx, input.basedOnRoleId);
            if (source === undefined) throw scopedNotFound(); // missing or another tenant
            if (source.systemKey === 'owner') {
              throw new AppException(403, ROLE_ERROR_CODES.SYSTEM_ROLE_IMMUTABLE);
            }
            // Omitted grants copy only what a custom role may hold (no owner-only, no retired
            // scope); explicit grants stay strictly validated by canGrantRole (422).
            grants ??= source.grants.filter(isCopyable).map((g) => ({ ...g }));
          }
          const final = grants ?? [];
          refuse(canGrantRole(loaded.effective, { current: null, next: final, locations: [] }));
          await insertCustomRole(tx, {
            id: roleId,
            tenantId: actor.tenantId,
            name: input.name,
            basedOnRoleId: input.basedOnRoleId ?? null,
            createdBy: actor.userId,
            grants: final,
          });
          const read = await findRole(tx, roleId);
          if (read === undefined) throw new Error('created role is not readable');
          const created = roleSchema.parse(read); // inside the transaction: a failure rolls back
          return {
            result: created,
            targets: { roleIds: [roleId] },
            audit: [
              {
                action: 'role.created' as const,
                actor: { kind: 'user' as const, id: actor.userId },
                objectId: roleId,
                after: {
                  name: AUDIT_CHANGED as 'changed',
                  permissions: created.grants,
                  ...(input.basedOnRoleId === undefined
                    ? {}
                    : { basedOnRoleId: input.basedOnRoleId }),
                },
                ...ctx,
              },
            ],
          };
        },
      });
    } catch (error) {
      if (isRoleNameTaken(error)) throw new AppException(409, ROLE_ERROR_CODES.ROLE_NAME_TAKEN);
      throw error;
    }
  }

  /**
   * Edits a custom role (name and/or grants, replaced) at the `version` the caller read. Order
   * under the revision lock: actor reloaded, role read (404), system role (403), authorization
   * across EVERY holder for the old and new grants, then the version (409). An edit that changes
   * nothing writes and audits nothing and keeps the version.
   */
  async update(
    actor: { tenantId: string; userId: string },
    roleId: string,
    rawInput: RoleUpdateRequest,
    context?: AuditContext,
    options?: { ownerOnlyGrants?: boolean },
  ): Promise<Role> {
    const parsed = roleUpdateRequestSchema.safeParse(rawInput);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const input = parsed.data;
    const ctx = context === undefined ? {} : { context };
    try {
      return await this.changes.apply(actor.tenantId, {
        kind: 'role',
        targets: { roleIds: [roleId] },
        mutate: async (tx) => {
          const loaded = await loadEffectivePermissions(tx, actor.userId);
          if (loaded === undefined || loaded.effective.permissions['role.manage'] === undefined) {
            throw new AppException(403, 'PERMISSION_DENIED');
          }
          const current = await findRole(tx, roleId);
          if (current === undefined) throw scopedNotFound();
          if (isSystemRole(current)) {
            throw new AppException(403, ROLE_ERROR_CODES.SYSTEM_ROLE_IMMUTABLE);
          }
          // Owner-only grants in the body: decided only after existence and the system-role check.
          if (options?.ownerOnlyGrants === true) {
            throw new AppException(422, ROLE_ERROR_CODES.INVALID_GRANT);
          }
          const name =
            input.name !== undefined && input.name !== current.name ? input.name : undefined;
          const grantsChanged =
            input.grants !== undefined && !sameGrants(input.grants, current.grants);
          const diff = grantsChanged ? diffGrants(current.grants, input.grants ?? []) : undefined;
          // Only what is NEW or re-scoped must be grantable by the actor, only what is removed or
          // re-scoped must have been; a rename (or unchanged grants) needs neither.
          await authorizeRoleChange(
            tx,
            actor.userId,
            loaded.effective,
            roleId,
            grantsChanged ? (input.grants ?? []) : [],
            {
              checked:
                diff === undefined
                  ? []
                  : (input.grants ?? []).filter((g) =>
                      [...diff.added, ...diff.scopeChanged].some(
                        (d) => d.permission === g.permission,
                      ),
                    ),
              old:
                diff === undefined
                  ? []
                  : current.grants.filter((g) =>
                      [...diff.removed, ...diff.scopeBefore].some(
                        (d) => d.permission === g.permission,
                      ),
                    ),
            },
          );
          if (current.version !== input.version) {
            throw new AppException(409, ROLE_ERROR_CODES.VERSION_CONFLICT);
          }
          if (name === undefined && !grantsChanged) throw new NoRoleChange(current);
          // The version column is a 32-bit integer: a role at the ceiling cannot be bumped.
          if (current.version >= MAX_ROLE_VERSION) {
            throw new AppException(409, ROLE_ERROR_CODES.VERSION_CONFLICT);
          }
          if (!(await bumpRole(tx, roleId, current.version, name))) {
            throw new AppException(409, ROLE_ERROR_CODES.VERSION_CONFLICT);
          }
          if (grantsChanged) await replaceGrants(tx, actor.tenantId, roleId, input.grants ?? []);
          const read = await findRole(tx, roleId);
          if (read === undefined) throw new Error('updated role is not readable');
          const updated = roleSchema.parse(read); // inside the transaction: a failure rolls back
          return {
            result: updated,
            audit: [
              {
                action: 'role.updated' as const,
                actor: { kind: 'user' as const, id: actor.userId },
                objectId: roleId,
                ...(diff === undefined || diff.scopeBefore.length === 0
                  ? {}
                  : { before: { grantsScopeChanged: diff.scopeBefore } }),
                after: {
                  nameChanged: name !== undefined,
                  grantsChanged,
                  ...(name === undefined ? {} : { name: AUDIT_CHANGED as 'changed' }),
                  ...(diff === undefined
                    ? {}
                    : {
                        permissions: updated.grants,
                        grantsAdded: diff.added,
                        grantsRemoved: diff.removed,
                        grantsScopeChanged: diff.scopeChanged,
                      }),
                },
                ...ctx,
              },
            ],
          };
        },
      });
    } catch (error) {
      if (error instanceof NoRoleChange) return error.role;
      if (isRoleNameTaken(error)) throw new AppException(409, ROLE_ERROR_CODES.ROLE_NAME_TAKEN);
      throw error;
    }
  }

  /**
   * Deletes an unused custom role. Under the revision lock: actor reloaded (role.manage), role read
   * (404), system role (403), then ANY assignment (every status and location, hidden ones too,
   * whatever the actor can see) is 409 ROLE_IN_USE. Grants cascade; clones lose only their
   * provenance pointer. The role.deleted audit (ids only, no name) commits with the delete.
   */
  async delete(
    actor: { tenantId: string; userId: string },
    roleId: string,
    context?: AuditContext,
  ): Promise<void> {
    const ctx = context === undefined ? {} : { context };
    try {
      await this.changes.apply(actor.tenantId, {
        kind: 'role',
        targets: { roleIds: [roleId] },
        mutate: async (tx) => {
          const loaded = await loadEffectivePermissions(tx, actor.userId);
          if (loaded === undefined || loaded.effective.permissions['role.manage'] === undefined) {
            throw new AppException(403, 'PERMISSION_DENIED');
          }
          const current = await findRole(tx, roleId);
          if (current === undefined) throw scopedNotFound();
          if (isSystemRole(current)) {
            throw new AppException(403, ROLE_ERROR_CODES.SYSTEM_ROLE_IMMUTABLE);
          }
          // Decision: ROLE_IN_USE (409) is returned even when the holders are outside the caller's
          // scope. This discloses one bit (the role is held) and is accepted: it is needed for
          // correctness, and the holders themselves are never named.
          if (await hasRoleHolder(tx, roleId)) {
            throw new AppException(409, ROLE_ERROR_CODES.ROLE_IN_USE);
          }
          // Same authority rule as a PATCH that removes every grant. With no holder (checked
          // above) that is role.manage plus the grant shape, exactly what PATCH applies.
          await authorizeRoleChange(tx, actor.userId, loaded.effective, roleId, [], {
            checked: [],
            old: current.grants,
          });
          if (!(await deleteCustomRole(tx, roleId))) {
            // Unreachable after the checks above under the revision lock: not a 404.
            throw new Error('custom role vanished or turned system during delete');
          }
          return {
            result: undefined,
            audit: [
              {
                action: 'role.deleted' as const,
                actor: { kind: 'user' as const, id: actor.userId },
                objectId: roleId,
                before: { permissions: current.grants },
                after: {},
                ...ctx,
              },
            ],
          };
        },
      });
    } catch (error) {
      if (isRoleInUse(error)) throw new AppException(409, ROLE_ERROR_CODES.ROLE_IN_USE);
      throw error;
    }
  }
}
