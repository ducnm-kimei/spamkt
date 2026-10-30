// Branch list, detail and profile edit (S1-12c). Reads: any signed-in staff, membership coverage.
// Edit: tenant.settings (scope all). One transaction: RBAC revision lock FIRST when the name may
// change (migration 0022 trigger covers branches.name), then the scoped row lock, the update and
// the audit. Nothing here touches subscriptions, so lock order rule 1 is not involved.
import { Inject, Injectable } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import {
  API_ERROR_CODES,
  BRANCH_ERROR_CODES,
  type Branch,
  type BranchList,
  type BranchListQuery,
  branchListQuerySchema,
  branchSchema,
  type BranchCreateRequest,
  type BranchUpdateRequest,
} from '@spamkt/shared';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { PermissionChanges } from '../rbac/permission-change.js';
import { lockRbacRevision } from '../rbac/revision-lock.js';
import { type ScopeAccess, scopedNotFound } from '../rbac/scope-sql.js';
import {
  archiveBranchRow,
  countActiveBranches,
  findBranch,
  insertBranch,
  listBranches,
  membershipScope,
  syncUsedBranches,
  updateBranch,
} from './branch.repository.js';

/** Thrown inside the archive transaction when the branch was already archived: rolls back, then a no-op. */
class AlreadyArchived extends Error {}

const NAME_INDEX = 'branches_tenant_id_active_name_key';
const isNameTaken = (error: unknown): boolean => {
  const e = error as { code?: string; constraint?: string; cause?: unknown } | undefined;
  if (e === undefined || e === null) return false;
  if (e.code === '23505' && e.constraint === NAME_INDEX) return true;
  return e.cause !== undefined && e.cause !== error && isNameTaken(e.cause);
};

@Injectable()
export class BranchService {
  constructor(
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(PermissionChanges) private readonly changes: PermissionChanges,
  ) {}

  /**
   * Creates an active branch. Lock order (erd.md): PermissionChanges takes the subscription row
   * FOR UPDATE, then lockRbacRevision, before this mutation reads or writes anything. The quota is
   * checked against max(maintained counter, live active count), so a counter left at 0 by
   * provisioning cannot admit an extra branch.
   */
  async create(
    actor: { tenantId: string; userId: string },
    input: BranchCreateRequest,
    context?: AuditContext,
  ): Promise<Branch> {
    const id = uuidv7();
    try {
      await this.changes.apply(actor.tenantId, {
        kind: 'branch_status',
        targets: {},
        lockQuota: true,
        mutate: async (tx, quota) => {
          if (quota === null) {
            throw new AppException(409, BRANCH_ERROR_CODES.BRANCH_SUBSCRIPTION_MISSING);
          }
          const live = await countActiveBranches(tx);
          if (Math.max(quota.usedBranches, live) >= quota.branchQuota) {
            throw new AppException(
              409,
              BRANCH_ERROR_CODES.BRANCH_QUOTA_EXCEEDED,
              'The plan branch limit is reached; contact the provider to raise it.',
            );
          }
          await insertBranch(tx, {
            id,
            tenantId: actor.tenantId,
            name: input.name,
            ...(input.address == null ? {} : { address: input.address }),
            ...(input.phone == null ? {} : { phoneE164: input.phone }),
          });
          await syncUsedBranches(tx);
          return {
            result: undefined,
            targets: { branchIds: [id] },
            audit: [
              {
                action: 'branch.created',
                actor: { kind: 'user', id: actor.userId },
                objectId: id,
                ...(context === undefined ? {} : { context }),
              },
            ],
          };
        },
      });
    } catch (error) {
      if (isNameTaken(error)) throw new AppException(409, BRANCH_ERROR_CODES.BRANCH_NAME_TAKEN);
      throw error;
    }
    return this.get(actor, id);
  }

  /**
   * Archives an active branch in scope; assignments and history stay (no cascade, no delete).
   * Repeating it is a no-op (200, no audit, no second decrement). The last active branch stays.
   */
  async archive(
    actor: { tenantId: string; userId: string },
    access: ScopeAccess,
    id: string,
    context?: AuditContext,
  ): Promise<Branch> {
    try {
      await this.changes.apply(actor.tenantId, {
        kind: 'branch_status',
        targets: { branchIds: [id] },
        lockQuota: true,
        mutate: async (tx) => {
          const current = await findBranch(tx, access, id, true);
          if (current === undefined) throw scopedNotFound();
          if (current.status === 'archived') throw new AlreadyArchived();
          if ((await countActiveBranches(tx)) <= 1) {
            throw new AppException(409, BRANCH_ERROR_CODES.BRANCH_LAST_ACTIVE);
          }
          await archiveBranchRow(tx, id);
          await syncUsedBranches(tx);
          return {
            result: undefined,
            audit: [
              {
                action: 'branch.archived',
                actor: { kind: 'user', id: actor.userId },
                objectId: id,
                ...(context === undefined ? {} : { context }),
              },
            ],
          };
        },
      });
    } catch (error) {
      if (!(error instanceof AlreadyArchived)) throw error;
    }
    return withTenant(actor.tenantId, async (tx) => {
      const row = await findBranch(tx, access, id);
      if (row === undefined) throw scopedNotFound();
      return branchSchema.parse(row);
    });
  }

  async list(
    actor: { tenantId: string; userId: string },
    query: BranchListQuery,
    branchFilter?: readonly string[],
  ): Promise<BranchList> {
    const parsed = branchListQuerySchema.safeParse(query);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    return withTenant(actor.tenantId, async (tx) => {
      const scope = await membershipScope(tx, actor.userId);
      return listBranches(tx, { userId: actor.userId, scope, branchFilter }, parsed.data);
    });
  }

  async get(actor: { tenantId: string; userId: string }, id: string): Promise<Branch> {
    return withTenant(actor.tenantId, async (tx) => {
      const scope = await membershipScope(tx, actor.userId);
      const row = await findBranch(tx, { userId: actor.userId, scope }, id);
      if (row === undefined) throw scopedNotFound();
      return branchSchema.parse(row);
    });
  }

  async update(
    actor: { tenantId: string; userId: string },
    access: ScopeAccess,
    id: string,
    input: BranchUpdateRequest,
    context?: AuditContext,
  ): Promise<Branch> {
    try {
      return await withTenant(actor.tenantId, async (tx) => {
        // Lock order (erd.md "Thứ tự khóa" rule 2): the revision lock before any read the write depends on.
        if (input.name !== undefined) await lockRbacRevision(tx);
        const current = await findBranch(tx, access, id, true);
        if (current === undefined) throw scopedNotFound();
        if (current.status === 'archived') {
          throw new AppException(409, BRANCH_ERROR_CODES.BRANCH_ARCHIVED);
        }
        const changed = {
          ...(input.name !== undefined && input.name !== current.name ? { name: input.name } : {}),
          ...(input.address !== undefined && input.address !== current.address
            ? { address: input.address }
            : {}),
          ...(input.phone !== undefined && input.phone !== current.phone
            ? { phoneE164: input.phone }
            : {}),
        };
        const fields = Object.keys(changed).map((k) => (k === 'phoneE164' ? 'phone' : k));
        if (fields.length === 0) return branchSchema.parse(current);
        await updateBranch(tx, id, changed);
        await this.audit.record(tx, {
          action: 'branch.updated',
          actor: { kind: 'user', id: actor.userId },
          objectId: id,
          after: { fields },
          ...(context === undefined ? {} : { context }),
        });
        const next = await findBranch(tx, access, id);
        return branchSchema.parse(next);
      });
    } catch (error) {
      if (isNameTaken(error)) throw new AppException(409, BRANCH_ERROR_CODES.BRANCH_NAME_TAKEN);
      throw error;
    }
  }
}
