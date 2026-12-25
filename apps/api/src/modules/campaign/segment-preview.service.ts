// S6-07b; CLAUDE.md invariants 1, 2, 6, 7. Read-only: no write, no audit. A fixed number of
// statements (opt-outs included), whatever the segment size.
import { Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { effectiveOf } from '../booking/booking-access.js';
import { customerAccessOf } from '../customer/customer-scope.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import {
  campaignBranchCovered,
  requireCampaignCreate,
  requireCampaignEnabled,
  segmentScopeWhere,
} from './campaign-scope.js';
import { reachableAmong } from './campaign-thread.repository.js';
import { requireListedCustomersVisible } from './segment-customers.js';
import * as previewRepo from './segment-preview.repository.js';
import * as segRepo from './segment.repository.js';

type Actor = { tenantId: string; userId: string };
const badRequest = () => new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);

@Injectable()
export class SegmentPreviewService {
  preview(actor: Actor, raw: unknown): Promise<shared.SegmentPreviewDto> {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireCampaignCreate(p);
      await requireCampaignEnabled(tx);
      const parsed = shared.segmentPreviewBodySchema.safeParse(raw);
      if (!parsed.success) throw badRequest();
      const b = parsed.data;
      const { rows } = await tx.execute<{ branchId: string }>(sql`SELECT branch_id AS "branchId"
        FROM channel_accounts WHERE id = ${b.channelAccountId}::uuid AND lifecycle = 'active'`);
      const account = rows[0];
      if (account === undefined || !campaignBranchCovered(p, account.branchId))
        throw scopedNotFound();
      let filter: shared.SegmentFilter;
      if (b.segmentId !== undefined) {
        const seg = await segRepo.findSegment(
          tx,
          segmentScopeWhere(p, actor.userId),
          b.segmentId,
          false,
        );
        if (seg === undefined) throw scopedNotFound();
        if (seg.branchId !== null && seg.branchId.toLowerCase() !== account.branchId.toLowerCase())
          throw scopedNotFound();
        const f = shared.parseSegmentFilter(seg.filterVersion, seg.filter);
        if (!f.ok) throw badRequest();
        filter = f.filter;
      } else {
        const f = shared.parseSegmentFilter(b.filterVersion!, b.filter);
        if (!f.ok) throw badRequest();
        await requireListedCustomersVisible(tx, p, actor.userId, f.filter);
        if (f.filter.importId !== undefined) {
          const { rows: lists } = await tx.execute<{
            id: string;
          }>(sql`SELECT segment_id::text AS "id"
            FROM customer_imports
            WHERE id = ${f.filter.importId}::uuid AND segment_id IS NOT NULL`);
          const listed =
            lists[0] === undefined
              ? undefined
              : await segRepo.findSegment(
                  tx,
                  segmentScopeWhere(p, actor.userId),
                  lists[0].id,
                  false,
                );
          if (listed === undefined) throw scopedNotFound();
        }
        filter = f.filter;
      }

      const manual =
        filter.includeCustomerIds !== undefined ||
        filter.excludeCustomerIds !== undefined ||
        filter.onlyIncluded === true;
      let ids: string[];
      let total: number;
      let includedAdded = 0;
      let excludedRemoved = 0;
      if (manual) {
        ({ ids, total, includedAdded, excludedRemoved } = previewRepo.tallyPreviewRows(
          await previewRepo.previewRows(tx, filter),
        ));
      } else {
        ids = await previewRepo.matchingCustomerIds(tx, filter);
        total = ids.length;
      }
      const counts = new Map<string, number>();
      const kept: string[] = [];
      if (ids.length > 0) {
        const rules = shared.effectiveCampaignSettings(
          await previewRepo.tenantCampaignSettings(tx),
        );
        const facts = await previewRepo.contactFacts(tx, ids, b.channelAccountId);
        const optedOut = await previewRepo.optedOutAmong(tx, ids);
        const options = b.audienceOptions ?? shared.CAMPAIGN_AUDIENCE_DEFAULTS;
        const known = await reachableAmong(tx, ids, b.channelAccountId, options);
        const now = Date.now();
        for (const f of facts) {
          const d = shared.decideRecipient({
            now,
            rules,
            merged: false,
            hasThread: f.hasThread || known.has(f.id),
            options,
            optedOut: optedOut.has(f.id),
            conversationStatuses: f.statuses,
            lastContactAt: f.lastContactAt,
            queuedAtTimes: [],
          });
          if (d.action === 'skip') counts.set(d.reason, (counts.get(d.reason) ?? 0) + 1);
          else kept.push(f.id);
        }
      }
      let sample: shared.SegmentPreviewDto['sample'] = null;
      if (shared.scopeOf(p, 'customer.view') !== undefined) {
        sample = await previewRepo.sampleCustomers(
          tx,
          customerAccessOf(p, actor.userId),
          kept,
          shared.SEGMENT_PREVIEW_SAMPLE_MAX,
        );
      }
      return {
        total,
        includedAdded,
        excludedRemoved,
        remaining: ids.length,
        afterExclusions: kept.length,
        exclusions: shared.SEGMENT_PREVIEW_REASONS.map((reason) => ({
          reason,
          count: counts.get(reason) ?? 0,
        })),
        notEvaluated: ['frequency_cap'],
        sample,
      };
    });
  }
}
