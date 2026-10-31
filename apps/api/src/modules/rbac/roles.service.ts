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
  roleSchema,
} from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { AppException } from '../../platform/errors/problem.filter.js';
import { AUDIT_CHANGED, type AuditContext } from '../audit/audit-entry.js';
import { PermissionChanges } from './permission-change.js';
import { loadEffectivePermissions } from './permissions.repository.js';
import { refuse } from './role-access.repository.js';
import { findRole, insertCustomRole, isRoleNameTaken } from './roles.repository.js';
import { scopedNotFound } from './scope-sql.js';

const isCopyable = (g: Role['grants'][number]) =>
  customRoleGrantSchema.safeParse(g).success &&
  !(g.permission === 'audit.view' && g.scope === 'branch');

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
}
