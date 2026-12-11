// S3-11e; US-CUS-06; brainstorm §4.6-4.9; Q-07, Q-36 interim; CLAUDE.md invariants 1, 2, 3, 5, 8.
// One withTenant per call, permissions reloaded in it (customer.edit and customer.view: 403). Both
// profiles are locked within the view and edit scopes (either missing: the same 404); a pair is
// linked only by a recorded phone duplicate, never by a Zalo id (422); a pair spanning branches
// needs customer.edit over every one of them (Q-36 interim, 422). Audit and outbox in the same
// transaction, ids only. Answers the kept profile, masked. Nothing logged.
// S3-11f: the possible duplicates (customer.view), a pair only when both sides are in its scope;
// phones always masked, names per customer.phone.full, no blind index answered.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { sqlStateOf, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { CUSTOMER_MERGED_EVENT, writeChatEvent } from '../chat/chat-events.js';
import { nameOf } from '../chat/content-mask.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { customerAccessOf } from './customer-scope.js';
import { detailIn, maskedDetail, permissionsOf } from './customer.service.js';
import { editScopeOf } from './customer-write.service.js';
import { type DuplicateSideRow, listDuplicatePairs } from './customer-duplicates.repository.js';
import * as repo from './customer-merge.repository.js';

type Actor = { tenantId: string; userId: string };
const CODES = shared.CUSTOMER_ERROR_CODES;
const alreadyMerged = () => new AppException(409, CODES.CUSTOMER_MERGED);
// A deadlock or serialization failure between overlapping merges: the other merge won. Any other
// error (a check violation included: both rows are locked and checked unmerged before the writes)
// stays a real failure. The database message is never answered.
const RACED = new Set(['40P01', '40001']);
export const isMergeRace = (error: unknown) => RACED.has(sqlStateOf(error) ?? '');
const sideOf = (row: DuplicateSideRow): shared.CustomerDuplicateSide => ({
  id: row.id,
  name: nameOf(row.fullName ?? row.displayName, row.phoneFull),
  phone: row.phone === null ? null : shared.maskPhone(row.phone),
  primaryBranch: row.primaryBranch,
  version: row.version,
});

@Injectable()
export class CustomerMergeService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  async duplicates(actor: Actor, rawQuery: unknown): Promise<shared.CustomerDuplicateList> {
    const parsed = shared.customerDuplicatesQuerySchema.safeParse(rawQuery ?? {});
    if (!parsed.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    const pairs = await withTenant(actor.tenantId, async (tx) => {
      const access = customerAccessOf(await permissionsOf(tx, actor.userId), actor.userId);
      return listDuplicatePairs(tx, access, parsed.data.customerId);
    });
    return shared.customerDuplicateListSchema.parse({
      items: pairs.map(([a, b]) => ({ reason: 'phone', customers: [sideOf(a), sideOf(b)] })),
    });
  }

  async merge(
    actor: Actor,
    keptId: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.CustomerDetail> {
    const parsed = shared.mergeCustomerBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success || parsed.data.mergedCustomerId === keptId.toLowerCase())
      throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    const body = parsed.data;
    const row = await withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const edit = editScopeOf(effective);
      const access = customerAccessOf(effective, actor.userId);
      const locked = await repo.lockMergePair(tx, access, edit, keptId, body.mergedCustomerId);
      const kept = locked.find((r) => r.id === keptId.toLowerCase());
      const source = locked.find((r) => r.id === body.mergedCustomerId);
      if (kept === undefined || source === undefined) throw scopedNotFound();
      if (kept.mergedIntoId !== null || source.mergedIntoId !== null) throw alreadyMerged();
      if (kept.version !== body.keptVersion || source.version !== body.mergedVersion)
        throw new AppException(409, CODES.VERSION_CONFLICT);
      if (!(await repo.hasPhoneClaimBetween(tx, kept.id, source.id)))
        throw new AppException(422, CODES.MERGE_NOT_DUPLICATE);
      const branchIds = await repo.mergeBranchIds(tx, kept.id, source.id);
      if (branchIds.length > 1 && !edit.all && !branchIds.every((b) => edit.branchIds.includes(b)))
        throw new AppException(422, CODES.MERGE_CROSS_BRANCH);
      const { mergeId } = await repo.applyMerge(tx, {
        keptId: kept.id,
        mergedId: source.id,
        actor: { kind: 'user', userId: actor.userId },
      });
      await this.audit.record(tx, {
        action: 'customer.merged',
        actor: { kind: 'user', id: actor.userId },
        objectId: kept.id,
        after: { mergedCustomerId: source.id, mergeId },
        ...(context === undefined ? {} : { context }),
      });
      await writeChatEvent(tx, CUSTOMER_MERGED_EVENT, {
        keptCustomerId: kept.id,
        mergedCustomerId: source.id,
      });
      return detailIn(tx, effective, actor.userId, kept.id);
    }).catch((error: unknown) => {
      throw isMergeRace(error) ? alreadyMerged() : error;
    });
    return maskedDetail(row);
  }
}
