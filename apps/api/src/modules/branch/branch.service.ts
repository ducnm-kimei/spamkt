// Branch list, detail, create, archive and profile edit (S1-12c/d). Reads: any signed-in staff,
// membership coverage. Writes: tenant.settings. create/archive take the subscription row lock FIRST,
// then the RBAC revision lock (PermissionChanges, lock order rule 1); their response is read back by
// id inside that transaction, not through the caller's membership coverage. update() takes only the
// revision lock (when the name may change, migration 0022) and must never read subscriptions.
// create() also copies the default booking frame into the new branch in the same transaction
// (S16-02; lock order: subscription -> RBAC revision -> branch -> booking tables), audited as
// branch.booking_defaults_applied (S16-11b); the same action stands for the whole default set (booking
// frame, sample-service offer, shift templates, weekly schedules, default warehouse `Kho chính`, S27-03).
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
  applyBookingDefaults,
  archiveBranchRow,
  countActiveBranches,
  findBranch,
  findBranchById,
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
   * checked against the LIVE active count (under that lock), never the stored counter; the counter
   * is then synced to the live count. The result is read back by id in the same transaction.
   * The new branch gets the default booking frame (B2) and the active sample services (B3) right
   * after its insert, in the same transaction, so a refused create leaves no booking rows; the copy
   * is audited as branch.booking_defaults_applied in that transaction (S16-11b). That one action covers
   * the whole default set copied into the branch, including the default warehouse `Kho chính` (S27-03).
   */
  async create(
    actor: { tenantId: string; userId: string },
    input: BranchCreateRequest,
    context?: AuditContext,
  ): Promise<Branch> {
    const id = uuidv7();
    try {
      return await this.changes.apply(actor.tenantId, {
        kind: 'branch_status',
        targets: {},
        lockQuota: true,
        mutate: async (tx, quota) => {
          if (quota === null) {
            throw new AppException(409, BRANCH_ERROR_CODES.BRANCH_SUBSCRIPTION_MISSING);
          }
          const live = await countActiveBranches(tx);
          if (live >= quota.branchQuota) {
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
          await applyBookingDefaults(tx, id);
          await this.audit.record(tx, {
            action: 'branch.booking_defaults_applied',
            actor: { kind: 'user', id: actor.userId },
            objectId: id,
            ...(context === undefined ? {} : { context }),
          });
          await syncUsedBranches(tx);
          return {
            result: branchSchema.parse(await findBranchById(tx, id)),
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
      return await this.changes.apply(actor.tenantId, {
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
            result: branchSchema.parse(await findBranchById(tx, id)),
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
    // Repeat: the branch was found in the caller's write scope above, so read it back tenant-wide.
    return withTenant(actor.tenantId, async (tx) => {
      const row = await findBranchById(tx, id);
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
