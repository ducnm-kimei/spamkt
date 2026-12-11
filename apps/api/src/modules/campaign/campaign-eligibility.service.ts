// S7-06e; CLAUDE.md invariants 1, 2, 6, 7. Read-only aggregates and independently scoped samples.
import { Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { effectiveOf } from '../booking/booking-access.js';
import { customerAccessOf } from '../customer/customer-scope.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import * as repo from './campaign-eligibility.repository.js';
import {
  campaignAudienceWhere,
  campaignBranchCovered,
  requireCampaignCreate,
  requireCampaignEnabled,
  segmentScopeWhere,
  selectableAccounts,
} from './campaign-scope.js';
import { sampleCustomers, tenantCampaignSettings } from './segment-preview.repository.js';
import { branchActive, findSegment } from './segment.repository.js';

@Injectable()
export class CampaignEligibilityService {
  preview(
    actor: { tenantId: string; userId: string },
    raw: unknown,
  ): Promise<shared.CampaignEligibilityPreviewDto> {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireCampaignCreate(p);
      await requireCampaignEnabled(tx);
      const parsed = shared.validateCampaignEligibilityPreview(raw);
      if (!parsed.ok) throw new AppException(400, parsed.code);
      const b = parsed.body;
      // S15-08c (ADR 0003 M11): the branch is active and covered, and every account of the set is
      // selectable in the caller's campaign.create scope; anything else is the scoped 404.
      const accountIds = shared.campaignAccountIdsOf(b);
      if (
        !campaignBranchCovered(p, b.branchId) ||
        !(await branchActive(tx, b.branchId)) ||
        !(await selectableAccounts(tx, p, accountIds))
      )
        throw scopedNotFound();
      let filter: shared.SegmentFilterV1 = {};
      if (b.segmentId !== undefined && b.segmentId !== null) {
        const segment = await findSegment(
          tx,
          segmentScopeWhere(p, actor.userId),
          b.segmentId,
          false,
        );
        if (
          segment === undefined ||
          (segment.branchId !== null && segment.branchId.toLowerCase() !== b.branchId.toLowerCase())
        )
          throw scopedNotFound();
        if (segment.status !== 'active')
          throw new AppException(422, shared.CAMPAIGN_ERROR_CODES.CAMPAIGN_SEGMENT_UNAVAILABLE);
        const f = shared.parseSegmentFilter(segment.filterVersion, segment.filter);
        if (!f.ok) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
        filter = f.filter;
      }
      const now = Date.now();
      let ids = await repo.candidateCustomerIdsOn(
        tx,
        filter,
        accountIds,
        campaignAudienceWhere(p, actor.userId),
      );
      if (b.kind === 'reactivation' && ids.length > 0) {
        const { inactiveDays } = b.trigger;
        const appointments = await repo.reactivationAppointments(tx, ids);
        ids = ids.filter((id) =>
          shared.isReactivationEligible({
            now,
            inactiveDays,
            appointments: appointments.get(id) ?? [],
          }),
        );
      }
      const counts = new Map<string, number>();
      const remaining: string[] = [];
      if (ids.length > 0) {
        const rules = shared.effectiveCampaignSettings(await tenantCampaignSettings(tx));
        const facts = await repo.safetyFacts(tx, ids, accountIds, now);
        for (const f of facts) {
          const decision = shared.decideRecipient({
            now,
            rules,
            merged: false,
            hasThread: f.hasThread,
            optedOut: f.optedOut,
            conversationStatuses: f.statuses,
            lastContactAt: f.lastContactAt,
            queuedAtTimes: f.queuedAtTimes,
          });
          if (decision.action === 'skip')
            counts.set(decision.reason, (counts.get(decision.reason) ?? 0) + 1);
          // Window and account quota deferrals do not remove anyone from this as-of preview.
          else remaining.push(f.id);
        }
      }
      const sample =
        shared.scopeOf(p, 'customer.view') === undefined
          ? null
          : await sampleCustomers(
              tx,
              customerAccessOf(p, actor.userId),
              remaining,
              shared.SEGMENT_PREVIEW_SAMPLE_MAX,
            );
      return {
        total: ids.length,
        afterExclusions: remaining.length,
        exclusions: shared.CAMPAIGN_PREVIEW_REASONS.map((reason) => ({
          reason,
          count: counts.get(reason) ?? 0,
        })),
        sample,
      };
    });
  }
}
