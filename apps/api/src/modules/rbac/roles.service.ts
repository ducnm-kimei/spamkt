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
  findRole,
  insertCustomRole,
  isRoleNameTaken,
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

const sameGrants = (a: Role['grants'], b: Role['grants']) =>
  a.length === b.length &&
  a.every((g) => b.some((h) => h.permission === g.permission && h.scope === g.scope));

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
          if (current.systemKey !== null) {
            throw new AppException(403, ROLE_ERROR_CODES.SYSTEM_ROLE_IMMUTABLE);
          }
          const next = input.grants ?? current.grants.filter(isCopyable);
          await authorizeRoleChange(tx, actor.userId, loaded.effective, roleId, next);
          if (current.version !== input.version) {
            throw new AppException(409, ROLE_ERROR_CODES.VERSION_CONFLICT);
          }
          const name =
            input.name !== undefined && input.name !== current.name ? input.name : undefined;
          const grantsChanged =
            input.grants !== undefined && !sameGrants(input.grants, current.grants);
          if (name === undefined && !grantsChanged) throw new NoRoleChange(current);
          if (!(await bumpRole(tx, roleId, current.version, name))) {
            throw new AppException(409, ROLE_ERROR_CODES.VERSION_CONFLICT);
          }
          if (grantsChanged) await replaceGrants(tx, actor.tenantId, roleId, next);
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
                after: { name: AUDIT_CHANGED as 'changed', permissions: updated.grants },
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
}
