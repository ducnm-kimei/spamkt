// S6-08b/c; CLAUDE.md invariants 1, 2, 6, 8. Campaign edit, submit, pause, cancel, approve, reject,
// schedule and resume: permissions, plan, scope, version and the status table are rechecked in
// withTenant; every status change goes through applyCampaignTransition.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { effectiveOf, requireAny } from '../booking/booking-access.js';
import { PERMISSION_DENIED as DENIED } from '../rbac/permission.guard.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { editContinuousDraft, requireContinuousAvailable } from './campaign-config.js';
import {
  CAMPAIGN_IMAGE_STORAGE,
  type CampaignImageStorage,
  resolveCampaignImage,
} from './campaign-image.js';
import {
  campaignViewWhere,
  creatorAudienceWhere,
  keyCovers,
  requireCampaignCreate,
  requireCampaignEnabled,
  requireCampaignView,
  segmentScopeWhere,
  selectableAccounts,
  withVisibleRejection,
} from './campaign-scope.js';
import {
  applyCampaignTransition,
  type CampaignTransitionAudit,
  skipPendingRecipients,
  stopActiveEnrollments,
} from './campaign-transition.repository.js';
import { closeResends, requeueUnreached } from './campaign-resend.repository.js';
import * as active from './campaign-schedule.repository.js';
import * as repo from './campaign.repository.js';
import { tenantCampaignSettings } from './segment-preview.repository.js';

type Actor = { tenantId: string; userId: string };
type Row = repo.CampaignRow;
type BroadcastRow = Extract<Row, { kind: 'broadcast' }>;
type Changed = Extract<CampaignTransitionAudit, { action: 'campaign.config_changed' }>['after'];
const C = shared.CAMPAIGN_ERROR_CODES;
const fail = (status: number, code: string) => new AppException(status, code);
const optionsOf = (row: { audienceOptions?: shared.CampaignAudienceOptions }) =>
  row.audienceOptions ?? shared.CAMPAIGN_AUDIENCE_DEFAULTS;
const sameId = (a: string | null, b: string) => a !== null && a.toLowerCase() === b.toLowerCase();
/** campaigns.link_origin: the request origin when it fits CHECK campaigns_link_origin_format. */
const LINK_ORIGIN = /^https?:\/\/[a-z0-9.-]+(:[0-9]{1,5})?$/;
const linkOriginOf = (origin: string | undefined) =>
  origin !== undefined && LINK_ORIGIN.test(origin) ? origin : null;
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
  constructor(
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(CAMPAIGN_IMAGE_STORAGE) private readonly storage: CampaignImageStorage,
  ) {}

  private run(
    actor: Actor,
    need: 'create' | 'view' | 'approve',
    id: string,
    fn: (tx: Tx, p: shared.EffectivePermissions, row: BroadcastRow) => Promise<Row>,
    continuous?: (tx: Tx, p: shared.EffectivePermissions, row: Row) => Promise<Row>,
  ): Promise<Row> {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      if (need === 'create') requireCampaignCreate(p);
      else if (need === 'approve') requireAny(p, ['campaign.approve']);
      else requireCampaignView(p);
      await requireCampaignEnabled(tx);
      const row = await repo.findCampaign(tx, campaignViewWhere(p, actor.userId), id, true);
      if (row === undefined) throw scopedNotFound();
      // S7-06d: continuous rows run the same policy checks, then meet the closed rollout gate.
      if (row.kind !== 'broadcast') {
        if (continuous === undefined) throw fail(422, C.CAMPAIGN_KIND_UNAVAILABLE);
        return withVisibleRejection(p, actor.userId, await continuous(tx, p, row));
      }
      return withVisibleRejection(p, actor.userId, await fn(tx, p, row));
    });
  }

  private rolesOf(
    p: shared.EffectivePermissions,
    row: Row,
    only?: readonly ('create' | 'approve')[],
  ): ('create' | 'approve')[] {
    return (only ?? (['create', 'approve'] as const)).filter((r) =>
      keyCovers(p, `campaign.${r}`, row.branchId),
    );
  }

  /** Throws 409/403 unless the status table (of the row's kind) lets this user move `row` to `to`. */
  private check(
    p: shared.EffectivePermissions,
    userId: string,
    row: Row,
    to: string,
    only?: readonly ('create' | 'approve')[],
  ) {
    const r = shared.checkCampaignTransition({
      from: row.status,
      to,
      kind: row.kind,
      roles: this.rolesOf(p, row, only),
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
    options: shared.CampaignAudienceOptions,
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
    const n = await repo.countRecipientCandidates(
      tx,
      filter.filter,
      row.channelAccountIds,
      await creatorAudienceWhere(tx, row.createdBy),
      options,
    );
    if (n > shared.CAMPAIGN_LIMITS.recipientsPerCampaign) throw fail(409, C.CAMPAIGN_LIMIT_REACHED);
    return segment.id;
  }

  /** Every check a campaign must pass to (re)enter approval: start, channel, template, audience. */
  private async ready(
    tx: Tx,
    p: shared.EffectivePermissions,
    userId: string,
    row: Row,
    next: Omit<repo.CampaignContent, 'audienceOptions' | 'image'> & {
      audienceOptions?: shared.CampaignAudienceOptions;
    },
  ): Promise<string> {
    await this.startAllowed(tx, next.startsAt);
    if (!(await repo.campaignAccountsUsable(tx, row.id)))
      throw fail(422, C.CAMPAIGN_CHANNEL_UNAVAILABLE);
    // The editor's campaign.create scope must cover every account of the stored set (as for continuous).
    if (!(await selectableAccounts(tx, p, row.channelAccountIds)))
      throw fail(422, C.CAMPAIGN_CHANNEL_UNAVAILABLE);
    if (!shared.validateCampaignTemplate(next.template).ok) throw fail(422, C.TEMPLATE_INVALID);
    return this.audience(tx, p, userId, row, next.segmentId, optionsOf(next));
  }

  edit(actor: Actor, id: string, raw: unknown, c?: AuditContext) {
    return this.run(
      actor,
      'create',
      id,
      async (tx, p, row) => {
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
          audienceOptions: b.audienceOptions ?? optionsOf(row),
        };
        const after: Changed = {};
        if (next.name !== row.name) after.name = 'changed';
        if (next.template !== row.template) after.template = 'changed';
        if (!sameId(next.segmentId, row.segmentId)) after.audience = 'changed';
        const ms = (t: string | null) => (t === null ? null : Date.parse(t));
        if (ms(next.startsAt) !== ms(row.startsAt)) after.startsAt = 'changed';
        const stored = optionsOf(row);
        if (
          (Object.keys(stored) as (keyof typeof stored)[]).some(
            (k) => stored[k] !== next.audienceOptions[k],
          )
        )
          after.audienceOptions = 'changed';
        // US-CMP-26: the image is content like the template; only a real change is written.
        let nextKey: string | null | undefined;
        if (b.imageId !== undefined) {
          const stored = (await repo.campaignImageOf(tx, row.id))?.storageKey ?? null;
          nextKey =
            b.imageId === null || this.storage === null
              ? null
              : this.storage.campaignImageKey(actor.tenantId, row.branchId, b.imageId);
          if (b.imageId !== null && this.storage === null)
            throw fail(503, shared.API_ERROR_CODES.SERVICE_UNAVAILABLE);
          if (nextKey !== stored) after.image = 'changed';
        }
        if (Object.keys(after).length === 0) return row;
        if (after.image)
          next.image =
            b.imageId == null
              ? null
              : await resolveCampaignImage(this.storage, actor.tenantId, row.branchId, b.imageId);
        const toApproval = row.status === 'paused' || row.status === 'auto_paused';
        if (toApproval) next.segmentId = await this.ready(tx, p, actor.userId, row, next);
        else {
          // A draft/rejected editor must cover every account of the stored set too (as in ready()).
          if (!(await selectableAccounts(tx, p, row.channelAccountIds)))
            throw fail(422, C.CAMPAIGN_CHANNEL_UNAVAILABLE);
          if (after.template && !shared.validateCampaignTemplate(next.template).ok)
            throw fail(422, C.TEMPLATE_INVALID);
          // Only a draft may lose its start (CHECK campaigns_starts_at); a new one must be valid.
          if (next.startsAt === null ? row.status !== 'draft' : after.startsAt)
            await this.startAllowed(tx, next.startsAt);
          if (after.audience)
            next.segmentId = await this.audience(
              tx,
              p,
              actor.userId,
              row,
              next.segmentId,
              next.audienceOptions,
            );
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
        // Pending and unsent queued rows were built from the old audience; they must not be sent
        // after re-approval.
        if (!after.audience) return saved;
        await skipPendingRecipients(tx, row.id, 'audience_changed');
        await closeResends(tx, row.id);
        return repo.withFreshCounts(tx, saved);
      },
      (tx, p, row) => editContinuousDraft(tx, this.audit, p, actor.userId, row, raw, c),
    );
  }

  /** submit, pause, cancel: version (400/409), status table (409/403), then the transition. */
  private move(
    actor: Actor,
    id: string,
    raw: unknown,
    c: AuditContext | undefined,
    m: {
      to: 'pending_approval' | 'paused' | 'cancelled';
      before?: (tx: Tx, p: shared.EffectivePermissions, row: BroadcastRow) => Promise<unknown>;
    },
  ) {
    const submit = m.to === 'pending_approval';
    const go = async (tx: Tx, p: shared.EffectivePermissions, row: Row) => {
      if (submit && !keyCovers(p, 'campaign.create', row.branchId)) throw scopedNotFound();
      const body = shared.campaignActionBodySchema.safeParse(raw);
      if (!body.success) throw fail(400, shared.API_ERROR_CODES.BAD_REQUEST);
      if (body.data.version !== row.version) throw fail(409, C.VERSION_CONFLICT);
      this.check(p, actor.userId, row, m.to);
      // Pause and cancel only reduce activity; a continuous submit meets the rollout gate.
      if (row.kind !== 'broadcast') {
        if (submit) {
          requireContinuousAvailable(row.kind, row.trigger);
          if (!(await selectableAccounts(tx, p, row.channelAccountIds)))
            throw fail(422, C.CAMPAIGN_CHANNEL_UNAVAILABLE);
        }
      } else await m.before?.(tx, p, row);
      const set = setOf(m.to, actor.userId);
      // campaigns_starts_at requires a start in pending_approval. First activation replaces
      // this provisional value with its approval time; an approved campaign keeps its start.
      if (submit && row.kind !== 'broadcast' && row.startsAt === null) {
        const now = Date.now();
        const end = shared.checkCampaignEndDate({
          activationAt: now,
          startsAt: now,
          endsAt: row.endsAt === null ? null : Date.parse(row.endsAt),
        });
        if (!end.ok) throw fail(422, C.END_DATE_INVALID);
        set.push(sql`starts_at = ${new Date(now).toISOString()}::timestamptz`);
      }
      const saved = await applyCampaignTransition(tx, this.audit, {
        row,
        to: m.to,
        version: body.data.version,
        actorUserId: actor.userId,
        reasonCode: m.to === 'paused' ? 'manual' : null,
        set,
        audit: { action: AUDIT_OF[m.to] },
        context: c,
      });
      if (m.to !== 'cancelled') return saved;
      // Pending and unsent queued recipients; one whose message exists is left to its job.
      if (row.kind === 'broadcast') {
        await skipPendingRecipients(tx, row.id, 'campaign_cancelled');
      } else {
        await stopActiveEnrollments(tx, row.id, 'campaign_cancelled');
      }
      return repo.withFreshCounts(tx, saved);
    };
    return this.run(actor, submit ? 'create' : 'view', id, go, go);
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

  /**
   * Entering scheduled/running: account, start (approve/schedule only), live segment, recipient
   * limit, then the branch lock (after the row lock) and at most 5 scheduled|running per branch.
   */
  private async enter(tx: Tx, row: BroadcastRow, startRules: shared.CampaignSettings | null) {
    if (!(await repo.campaignAccountsUsable(tx, row.id)))
      throw fail(422, C.CAMPAIGN_CHANNEL_UNAVAILABLE);
    const start = row.startsAt === null ? Number.NaN : Date.parse(row.startsAt);
    if (startRules !== null && !shared.startsAtAllowed(start, Date.now(), startRules))
      throw fail(422, C.OUTSIDE_SEND_WINDOW);
    const segment = await active.activeSegment(tx, row.segmentId);
    if (segment === undefined) throw fail(422, C.CAMPAIGN_SEGMENT_UNAVAILABLE);
    const filter = shared.parseSegmentFilter(segment.filterVersion, segment.filter);
    if (!filter.ok) throw fail(422, C.CAMPAIGN_SEGMENT_UNAVAILABLE);
    const n = await repo.countRecipientCandidates(
      tx,
      filter.filter,
      row.channelAccountIds,
      await creatorAudienceWhere(tx, row.createdBy),
      optionsOf(row),
    );
    if (n > shared.CAMPAIGN_LIMITS.recipientsPerCampaign) throw fail(409, C.CAMPAIGN_LIMIT_REACHED);
    await active.lockActive(tx, row.branchId);
    if (
      (await active.activeCount(tx, row.branchId, row.id)) >= shared.CAMPAIGN_LIMITS.activePerBranch
    )
      throw fail(409, C.CAMPAIGN_LIMIT_REACHED);
    return segment;
  }

  /** approve, reject, schedule: Q-52 (a) gates, version, status table, entry checks, snapshot. */
  private decide(
    actor: Actor,
    id: string,
    raw: unknown,
    c: AuditContext | undefined,
    kind: 'approve' | 'reject' | 'schedule',
    origin?: string,
  ) {
    const go = async (tx: Tx, p: shared.EffectivePermissions, row: Row) => {
      if (!keyCovers(p, 'campaign.approve', row.branchId)) throw scopedNotFound();
      const settings = shared.effectiveCampaignSettings(await tenantCampaignSettings(tx));
      const all = shared.scopeOf(p, 'campaign.approve')?.all === true;
      if (kind === 'schedule') {
        if (!all && settings.approvalRequired) throw fail(403, DENIED);
      } else {
        if (sameId(row.createdBy, actor.userId)) throw fail(403, C.CAMPAIGN_SELF_APPROVAL);
        if (settings.approvalRequired && !all) throw fail(403, DENIED);
      }
      const body =
        kind === 'reject'
          ? shared.campaignRejectSchema.safeParse(raw)
          : shared.campaignActionBodySchema.safeParse(raw);
      if (!body.success) throw fail(400, shared.API_ERROR_CODES.BAD_REQUEST);
      const version = body.data.version;
      if (version !== row.version) throw fail(409, C.VERSION_CONFLICT);
      const continuous = row.kind !== 'broadcast';
      // A valid continuous approve/schedule meets the closed rollout gate before any state check.
      if (continuous && kind !== 'reject') requireContinuousAvailable(row.kind, row.trigger);
      const from = kind === 'schedule' ? ['draft', 'rejected'] : ['pending_approval'];
      if (!from.includes(row.status)) throw fail(409, C.INVALID_TRANSITION);
      const to = kind === 'reject' ? 'rejected' : continuous ? 'running' : 'scheduled';
      this.check(p, actor.userId, row, to, ['approve']);
      if (continuous && kind !== 'reject') {
        return active.activateContinuous(tx, this.audit, {
          campaignId: row.id,
          version,
          entry: kind,
          actorUserId: actor.userId,
          linkOrigin: linkOriginOf(origin),
          context: c,
        });
      }
      let set: SQL[];
      if ('reason' in body.data) {
        set = [sql`rejection_reason = ${body.data.reason}`];
      } else {
        if (row.kind !== 'broadcast') throw fail(422, C.CAMPAIGN_KIND_UNAVAILABLE);
        const segment = await this.enter(tx, row, settings);
        const rules = {
          sendWindowStart: settings.sendWindowStart,
          sendWindowEnd: settings.sendWindowEnd,
          maxPerCustomer7d: settings.maxPerCustomer7d,
          autoPauseErrorPct: settings.autoPauseErrorPct,
        };
        set = [
          sql`filter_snapshot = ${JSON.stringify(segment.filter)}::jsonb,
            filter_version = ${segment.filterVersion}, rules_snapshot = ${JSON.stringify(rules)}::jsonb,
            approved_by = ${actor.userId}::uuid, approved_at = clock_timestamp(),
            edited_since_approval = false, rejection_reason = NULL,
            link_origin = ${linkOriginOf(origin)}`,
        ];
      }
      const saved = await applyCampaignTransition(tx, this.audit, {
        row,
        to,
        version,
        actorUserId: actor.userId,
        reasonCode: kind === 'schedule' ? 'direct' : null,
        set,
        audit: { action: kind === 'reject' ? 'campaign.rejected' : 'campaign.approved' },
        context: c,
      });
      if (to === 'scheduled') await active.enqueueCampaignDispatch(tx, row.id, saved.version);
      return saved;
    };
    return this.run(actor, 'approve', id, go, go);
  }

  approve(actor: Actor, id: string, raw: unknown, c?: AuditContext, origin?: string) {
    return this.decide(actor, id, raw, c, 'approve', origin);
  }

  reject(actor: Actor, id: string, raw: unknown, c?: AuditContext) {
    return this.decide(actor, id, raw, c, 'reject');
  }

  schedule(actor: Actor, id: string, raw: unknown, c?: AuditContext, origin?: string) {
    return this.decide(actor, id, raw, c, 'schedule', origin);
  }

  /** paused|auto_paused → scheduled before the start, else running; never an edited campaign. The
   * recipients a broadcast did not reach are sent to again first, once each (requeueUnreached). */
  resume(actor: Actor, id: string, raw: unknown, c?: AuditContext) {
    const go = async (tx: Tx, p: shared.EffectivePermissions, row: Row) => {
      const body = shared.campaignActionBodySchema.safeParse(raw);
      if (!body.success) throw fail(400, shared.API_ERROR_CODES.BAD_REQUEST);
      if (body.data.version !== row.version) throw fail(409, C.VERSION_CONFLICT);
      const from = row.status;
      if ((from !== 'paused' && from !== 'auto_paused') || row.startsAt === null)
        throw fail(409, C.INVALID_TRANSITION);
      if (row.kind !== 'broadcast') {
        // Straight back to running (no scheduled for continuous kinds), behind the closed gate.
        this.check(p, actor.userId, row, 'running');
        requireContinuousAvailable(row.kind, row.trigger);
        return active.activateContinuous(tx, this.audit, {
          campaignId: row.id,
          version: body.data.version,
          entry: 'resume',
          actorUserId: actor.userId,
          roles: this.rolesOf(p, row),
          context: c,
        });
      }
      const target = shared.resumeTarget(Date.parse(row.startsAt), Date.now());
      // S6-09a snapshots recipients only on scheduled → running: a campaign paused before it ever
      // ran goes back to scheduled, and the dispatch starts it at once since starts_at has passed.
      const to =
        target === 'running' && !(await active.hasRecipients(tx, row.id)) ? 'scheduled' : target;
      this.check(p, actor.userId, row, to);
      await this.enter(tx, row, null);
      const saved = await applyCampaignTransition(tx, this.audit, {
        row,
        to,
        version: body.data.version,
        actorUserId: actor.userId,
        reasonCode: null,
        set: [sql`pause_reason = NULL, paused_at = NULL, paused_by = NULL`],
        audit: { action: 'campaign.resumed', after: { from } },
        context: c,
      });
      const resent = await requeueUnreached(tx, row.id);
      await active.enqueueCampaignDispatch(tx, row.id, saved.version);
      return resent === 0 ? saved : repo.withFreshCounts(tx, saved);
    };
    return this.run(actor, 'view', id, go, go);
  }
}
