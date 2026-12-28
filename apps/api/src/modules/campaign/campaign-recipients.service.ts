// S6-08d; CLAUDE.md invariants 1, 2, 7. Recipients and history of one campaign: campaign.create or
// campaign.approve, plan and campaign scope rechecked in withTenant; read-only, no audit.
import { Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { effectiveOf } from '../booking/booking-access.js';
import { conversationAccessOf } from '../chat/conversation-scope.js';
import { decodeInboxCursor } from '../chat/inbox-cursor.js';
import { customerAccessOf } from '../customer/customer-scope.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import * as enrollments from './campaign-enrollments.repository.js';
import * as recipients from './campaign-recipients.repository.js';
import {
  campaignViewWhere,
  requireCampaignEnabled,
  requireCampaignView,
} from './campaign-scope.js';
import { findCampaign } from './campaign.repository.js';

type Actor = { tenantId: string; userId: string };
const badRequest = () => new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);

@Injectable()
export class CampaignRecipientsService {
  /** Grants and plan, then the campaign inside the caller's campaign scope (404 otherwise). */
  private run<T>(
    actor: Actor,
    id: string,
    fn: (c: { tx: Tx; p: shared.EffectivePermissions; campaignId: string }) => Promise<T>,
  ): Promise<T> {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireCampaignView(p);
      await requireCampaignEnabled(tx);
      const row = await findCampaign(tx, campaignViewWhere(p, actor.userId), id, false);
      if (row === undefined) throw scopedNotFound();
      return fn({ tx, p, campaignId: row.id });
    });
  }

  list(actor: Actor, id: string, raw: unknown) {
    return this.run(actor, id, async ({ tx, p, campaignId }) => {
      const q = shared.campaignRecipientQuerySchema.safeParse(raw);
      if (!q.success) throw badRequest();
      const after = q.data.cursor === undefined ? undefined : decodeInboxCursor(q.data.cursor);
      if (q.data.cursor !== undefined && after === undefined) throw badRequest();
      const customer =
        shared.scopeOf(p, 'customer.view') === undefined
          ? undefined
          : customerAccessOf(p, actor.userId);
      const conversation =
        shared.scopeOf(p, 'chat.view') === undefined &&
        shared.scopeOf(p, 'chat.queue') === undefined
          ? undefined
          : conversationAccessOf(p, actor.userId);
      return recipients.listRecipients(
        tx,
        campaignId,
        customer,
        conversation,
        {
          status: q.data.status,
          reason: q.data.reason,
          step: q.data.step,
          enrollmentId: q.data.enrollmentId,
        },
        q.data.limit,
        after,
      );
    });
  }

  replies(actor: Actor, id: string, raw: unknown) {
    return this.run(actor, id, async ({ tx, p, campaignId }) => {
      const q = shared.campaignReplyQuerySchema.safeParse(raw);
      if (!q.success) throw badRequest();
      const after = q.data.cursor === undefined ? undefined : decodeInboxCursor(q.data.cursor);
      if (q.data.cursor !== undefined && after === undefined) throw badRequest();
      const customer =
        shared.scopeOf(p, 'customer.view') === undefined
          ? undefined
          : customerAccessOf(p, actor.userId);
      const conversation =
        shared.scopeOf(p, 'chat.view') === undefined &&
        shared.scopeOf(p, 'chat.queue') === undefined
          ? undefined
          : conversationAccessOf(p, actor.userId);
      return recipients.listReplies(tx, campaignId, customer, conversation, q.data.limit, after);
    });
  }

  enrollments(actor: Actor, id: string, raw: unknown) {
    return this.run(actor, id, async ({ tx, p, campaignId }) => {
      const q = shared.campaignEnrollmentQuerySchema.safeParse(raw);
      if (!q.success) throw badRequest();
      const after = q.data.cursor === undefined ? undefined : decodeInboxCursor(q.data.cursor);
      if (q.data.cursor !== undefined && after === undefined) throw badRequest();
      const customer =
        shared.scopeOf(p, 'customer.view') === undefined
          ? undefined
          : customerAccessOf(p, actor.userId);
      return enrollments.listEnrollments(
        tx,
        campaignId,
        customer,
        { currentStep: q.data.currentStep, status: q.data.status, reason: q.data.reason },
        q.data.limit,
        after,
      );
    });
  }

  history(actor: Actor, id: string) {
    return this.run(actor, id, async ({ tx, campaignId }) => ({
      items: await recipients.listHistory(tx, campaignId),
    }));
  }
}
