// S6-08b; CLAUDE.md invariants 1, 2, 6, 8. Campaign edit, submit, pause and cancel: permissions,
// plan, scope, version and the status table are rechecked in withTenant; every status change goes
// through applyCampaignTransition.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { effectiveOf } from '../booking/booking-access.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import {
  campaignViewWhere,
  keyCovers,
  requireCampaignCreate,
  requireCampaignEnabled,
  requireCampaignView,
  segmentScopeWhere,
  withVisibleRejection,
} from './campaign-scope.js';
import {
  applyCampaignTransition,
  type CampaignTransitionAudit,
  skipPendingRecipients,
} from './campaign-transition.repository.js';
import * as repo from './campaign.repository.js';
import { tenantCampaignSettings } from './segment-preview.repository.js';

type Actor = { tenantId: string; userId: string };
type Row = repo.CampaignRow;
type Changed = Extract<CampaignTransitionAudit, { action: 'campaign.config_changed' }>['after'];
const C = shared.CAMPAIGN_ERROR_CODES;
const fail = (status: number, code: string) => new AppException(status, code);
const sameId = (a: string | null, b: string) => a !== null && a.toLowerCase() === b.toLowerCase();
const AUDIT_OF = {
  pending_approval: 'campaign.submitted',
  paused: 'campaign.paused',
  cancelled: 'campaign.cancelled',
} as const;
const setOf = (to: keyof typeof AUDIT_OF, userId: string) =>
  to === 'paused'
    ? [sql`pause_reason = 'manual', paused_by = ${userId}::uuid, paused_at = clock_timestamp()`]
    : to === 'cancelled'
      ? [
          sql`cancelled_at = clock_timestamp(), pause_reason = NULL, paused_at = NULL, paused_by = NULL`,
        ]
      : [sql`pause_reason = NULL, paused_at = NULL, paused_by = NULL`];

@Injectable()
export class CampaignTransitionService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  private run(
    actor: Actor,
    need: 'create' | 'view',
    id: string,
    fn: (tx: Tx, p: shared.EffectivePermissions, row: Row) => Promise<Row>,
  ): Promise<Row> {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      if (need === 'create') requireCampaignCreate(p);
      else requireCampaignView(p);
      await requireCampaignEnabled(tx);
      const row = await repo.findCampaign(tx, campaignViewWhere(p, actor.userId), id, true);
      if (row === undefined) throw scopedNotFound();
      return withVisibleRejection(p, actor.userId, await fn(tx, p, row));
    });
  }

  /** Throws 409/403 unless the status table lets this user move `row` to `to`. */
  private check(p: shared.EffectivePermissions, userId: string, row: Row, to: string) {
    const roles = (['create', 'approve'] as const).filter((r) =>
      keyCovers(p, `campaign.${r}`, row.branchId),
    );
    const r = shared.checkCampaignTransition({
      from: row.status,
      to,
      roles,
      isCreator: sameId(row.createdBy, userId),
      isPausedBy: sameId(row.pausedBy, userId),
      editedSinceApproval: row.editedSinceApproval,
    });
    if (!r.ok) throw fail(r.code === 'CAMPAIGN_SELF_APPROVAL' ? 403 : 409, r.code);
  }

  private async startAllowed(tx: Tx, startsAt: string | null): Promise<void> {
    const settings = shared.effectiveCampaignSettings(await tenantCampaignSettings(tx));
    if (startsAt === null || !shared.startsAtAllowed(Date.parse(startsAt), Date.now(), settings))
      throw fail(422, C.OUTSIDE_SEND_WINDOW);
  }

  /** An active, in-scope segment of the branch within the recipient limit; returns its id. */
  private async audience(
    tx: Tx,
    p: shared.EffectivePermissions,
    userId: string,
    row: Row,
    id: string,
  ) {
    const segment = await repo.segmentForCampaign(
      tx,
      segmentScopeWhere(p, userId),
      id,
      row.branchId,
    );
    if (segment === undefined) throw scopedNotFound();
    const filter = shared.parseSegmentFilter(segment.filterVersion, segment.filter);
    if (!filter.ok) throw fail(400, shared.API_ERROR_CODES.BAD_REQUEST);
    const n = await repo.countRecipientCandidates(tx, filter.filter, row.channelAccountId);
    if (n > shared.CAMPAIGN_LIMITS.recipientsPerCampaign) throw fail(409, C.CAMPAIGN_LIMIT_REACHED);
    return segment.id;
  }

  /** Every check a campaign must pass to (re)enter approval: start, channel, template, audience. */
  private async ready(
    tx: Tx,
    p: shared.EffectivePermissions,
    userId: string,
    row: Row,
    next: repo.CampaignContent,
  ): Promise<string> {
    await this.startAllowed(tx, next.startsAt);
    if (!(await repo.channelAccountUsable(tx, row.channelAccountId, row.branchId)))
      throw fail(422, C.CAMPAIGN_CHANNEL_UNAVAILABLE);
    if (!shared.validateCampaignTemplate(next.template).ok) throw fail(422, C.TEMPLATE_INVALID);
    return this.audience(tx, p, userId, row, next.segmentId);
  }

  edit(actor: Actor, id: string, raw: unknown, c?: AuditContext) {
    return this.run(actor, 'create', id, async (tx, p, row) => {
      if (!keyCovers(p, 'campaign.create', row.branchId)) throw scopedNotFound();
      const parsed = shared.campaignPatchSchema.safeParse(raw);
      if (!parsed.success) throw fail(400, shared.API_ERROR_CODES.BAD_REQUEST);
      const b = parsed.data;
      if (b.version !== row.version) throw fail(409, C.VERSION_CONFLICT);
      if (!shared.isEditableCampaignStatus(row.status)) throw fail(409, C.INVALID_TRANSITION);
      const next: repo.CampaignContent = {
        name: b.name ?? row.name,
        segmentId: b.segmentId ?? row.segmentId,
        template: b.template ?? row.template,
        startsAt: b.startsAt === undefined ? row.startsAt : b.startsAt,
      };
      const after: Changed = {};
      if (next.name !== row.name) after.name = 'changed';
      if (next.template !== row.template) after.template = 'changed';
      if (!sameId(next.segmentId, row.segmentId)) after.audience = 'changed';
      const ms = (t: string | null) => (t === null ? null : Date.parse(t));
      if (ms(next.startsAt) !== ms(row.startsAt)) after.startsAt = 'changed';
      if (Object.keys(after).length === 0) return row;
      const toApproval = row.status === 'paused' || row.status === 'auto_paused';
      if (toApproval) next.segmentId = await this.ready(tx, p, actor.userId, row, next);
      else {
        if (after.template && !shared.validateCampaignTemplate(next.template).ok)
          throw fail(422, C.TEMPLATE_INVALID);
        // Only a draft may lose its start (CHECK campaigns_starts_at); a new one must be valid.
        if (next.startsAt === null ? row.status !== 'draft' : after.startsAt)
          await this.startAllowed(tx, next.startsAt);
        if (after.audience)
          next.segmentId = await this.audience(tx, p, actor.userId, row, next.segmentId);
      }
      const audit: CampaignTransitionAudit = { action: 'campaign.config_changed', after };
      if (!toApproval) {
        const saved = await repo.updateCampaignContent(tx, row.id, b.version, next);
        if (saved === undefined) throw fail(409, C.VERSION_CONFLICT);
        await this.audit.record(tx, {
          ...audit,
          actor: { kind: 'user', id: actor.userId },
          objectId: row.id,
          ...(c === undefined ? {} : { context: c }),
        });
        return saved;
      }
      this.check(p, actor.userId, row, 'pending_approval');
      const saved = await applyCampaignTransition(tx, this.audit, {
        row,
        to: 'pending_approval',
        version: b.version,
        actorUserId: actor.userId,
        reasonCode: 'edited',
        set: [
          ...repo.contentSet(next),
          sql`edited_since_approval = true, pause_reason = NULL, paused_at = NULL, paused_by = NULL`,
        ],
        audit,
        context: c,
      });
      // Pending rows were built from the old audience; they must not be sent after re-approval.
      if (after.audience) await skipPendingRecipients(tx, row.id, 'audience_changed');
      return saved;
    });
  }

  /** submit, pause, cancel: version (400/409), status table (409/403), then the transition. */
  private move(
    actor: Actor,
    id: string,
    raw: unknown,
    c: AuditContext | undefined,
    m: {
      to: 'pending_approval' | 'paused' | 'cancelled';
      before?: (tx: Tx, p: shared.EffectivePermissions, row: Row) => Promise<unknown>;
    },
  ) {
    const submit = m.to === 'pending_approval';
    return this.run(actor, submit ? 'create' : 'view', id, async (tx, p, row) => {
      if (submit && !keyCovers(p, 'campaign.create', row.branchId)) throw scopedNotFound();
      const body = shared.campaignActionBodySchema.safeParse(raw);
      if (!body.success) throw fail(400, shared.API_ERROR_CODES.BAD_REQUEST);
      if (body.data.version !== row.version) throw fail(409, C.VERSION_CONFLICT);
      this.check(p, actor.userId, row, m.to);
      await m.before?.(tx, p, row);
      const saved = await applyCampaignTransition(tx, this.audit, {
        row,
        to: m.to,
        version: body.data.version,
        actorUserId: actor.userId,
        reasonCode: m.to === 'paused' ? 'manual' : null,
        set: setOf(m.to, actor.userId),
        audit: { action: AUDIT_OF[m.to] },
        context: c,
      });
      if (m.to === 'cancelled') await skipPendingRecipients(tx, row.id, 'campaign_cancelled');
      return saved;
    });
  }

  submit(actor: Actor, id: string, raw: unknown, c?: AuditContext) {
    return this.move(actor, id, raw, c, {
      to: 'pending_approval',
      before: (tx, p, row) => this.ready(tx, p, actor.userId, row, row),
    });
  }

  pause(actor: Actor, id: string, raw: unknown, c?: AuditContext) {
    return this.move(actor, id, raw, c, { to: 'paused' });
  }

  cancel(actor: Actor, id: string, raw: unknown, c?: AuditContext) {
    return this.move(actor, id, raw, c, { to: 'cancelled' });
  }
}
