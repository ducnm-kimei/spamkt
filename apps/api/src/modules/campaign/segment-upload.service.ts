// segment-import-spec.md; CLAUDE.md invariants 1, 2, 3, 8. Confirms the caller's previewed list into a
// new segment: the segment, the confirmed import, its job and the audit rows commit together. Needs
// campaign.create for the segment and the Zalo account, and customer.import (all) for the list.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { effectiveOf } from '../booking/booking-access.js';
import { attachSegment } from '../customer/import/import-lookup.repository.js';
import { confirmIn, runningOnce } from '../customer/import/import.service.js';
import { scopeIn } from '../customer/customer.service.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import {
  campaignBranchCovered,
  requireCampaignCreate,
  requireCampaignEnabled,
  selectableAccounts,
} from './campaign-scope.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import * as repo from './segment.repository.js';

type Actor = { tenantId: string; userId: string };

@Injectable()
export class SegmentUploadService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  upload(
    actor: Actor,
    importId: string,
    raw: unknown,
    context?: AuditContext,
  ): Promise<repo.SegmentRow> {
    return runningOnce(() =>
      withTenant(actor.tenantId, async (tx) => {
        try {
          return await this.uploadIn(tx, actor, importId, raw, context);
        } catch (error) {
          if (repo.isNameTaken(error))
            throw new AppException(409, shared.SEGMENT_ERROR_CODES.SEGMENT_NAME_TAKEN);
          throw error;
        }
      }),
    );
  }

  private async uploadIn(
    tx: Tx,
    actor: Actor,
    importId: string,
    raw: unknown,
    context?: AuditContext,
  ) {
    const p = await effectiveOf(tx, actor.userId);
    requireCampaignCreate(p);
    await requireCampaignEnabled(tx);
    // ADR 0003 M6: customer.import counts only at `all`; refused before the list is looked up.
    if (!scopeIn(p, 'customer.import')?.all) throw new AppException(403, PERMISSION_DENIED);
    const body = shared.segmentUploadBodySchema.safeParse(raw);
    if (!body.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    const { name, branchId, channelAccountId } = body.data;
    if (
      !campaignBranchCovered(p, branchId) ||
      (branchId !== null && !(await repo.branchActive(tx, branchId))) ||
      !(await selectableAccounts(tx, p, [channelAccountId]))
    )
      throw scopedNotFound();
    // Confirmed before, with or without a segment: nothing is made twice.
    if (!(await confirmIn(tx, actor, importId, 'match')))
      throw new AppException(409, shared.CUSTOMER_IMPORT_ERROR_CODES.IMPORT_IN_PROGRESS);
    const segment = await repo.insertSegment(tx, actor.userId, {
      name,
      branchId,
      filterVersion: 2,
      filter: { importId },
    });
    await attachSegment(tx, importId, { segmentId: segment.id, accountId: channelAccountId });
    const by = {
      actor: { kind: 'user' as const, id: actor.userId },
      ...(context === undefined ? {} : { context }),
    };
    await this.audit.record(tx, {
      ...by,
      action: 'segment.changed',
      objectId: segment.id,
      after: { change: 'created', branchId, fieldCodes: ['name', 'importId'] },
    });
    await this.audit.record(tx, {
      ...by,
      action: 'customer.import_segmented',
      objectId: importId,
      after: { segmentId: segment.id, channelAccountId },
    });
    return segment;
  }
}
