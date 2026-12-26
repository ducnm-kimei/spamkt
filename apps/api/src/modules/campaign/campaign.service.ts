// S6-08a; CLAUDE.md invariants 1, 2, 6, 8. Campaign drafts: permissions, plan and scope are rechecked
// in the transaction; no status transition here.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { effectiveOf, isUuid } from '../booking/booking-access.js';
import { decodeInboxCursor } from '../chat/inbox-cursor.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { createContinuousDraft } from './campaign-config.js';
import {
  CAMPAIGN_IMAGE_STORAGE,
  type CampaignImageStorage,
  resolveCampaignImage,
  storeCampaignImage,
} from './campaign-image.js';
import {
  campaignAudienceWhere,
  campaignViewWhere,
  keyCovers,
  requireCampaignCreate,
  requireCampaignEnabled,
  requireCampaignView,
  segmentScopeWhere,
  selectableAccounts,
  withVisibleRejection,
} from './campaign-scope.js';
import * as repo from './campaign.repository.js';
import { tenantCampaignSettings } from './segment-preview.repository.js';
import { branchActive } from './segment.repository.js';

type Actor = { tenantId: string; userId: string };
const C = shared.CAMPAIGN_ERROR_CODES;
const fail = (status: number, code: string) => new AppException(status, code);
const badRequest = () => fail(400, shared.API_ERROR_CODES.BAD_REQUEST);

@Injectable()
export class CampaignService {
  constructor(
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(CAMPAIGN_IMAGE_STORAGE) private readonly storage: CampaignImageStorage,
  ) {}

  private run<T>(
    actor: Actor,
    need: 'create' | 'view',
    fn: (tx: Tx, p: shared.EffectivePermissions) => Promise<T>,
  ): Promise<T> {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      if (need === 'create') requireCampaignCreate(p);
      else requireCampaignView(p);
      await requireCampaignEnabled(tx);
      return fn(tx, p);
    });
  }

  list(actor: Actor, raw: unknown) {
    return this.run(actor, 'view', async (tx, p) => {
      const q = shared.campaignListQuerySchema.safeParse(raw);
      if (!q.success) throw badRequest();
      const after = q.data.cursor === undefined ? undefined : decodeInboxCursor(q.data.cursor);
      if (q.data.cursor !== undefined && after === undefined) throw badRequest();
      const page = await repo.listCampaigns(
        tx,
        campaignViewWhere(p, actor.userId),
        { status: q.data.status, branchId: q.data.branchId },
        q.data.limit,
        after,
      );
      return { ...page, items: page.items.map((row) => ({ ...row, rejectionReason: null })) };
    });
  }

  get(actor: Actor, id: string) {
    return this.run(actor, 'view', async (tx, p) => {
      const row = await repo.findCampaign(tx, campaignViewWhere(p, actor.userId), id, false);
      if (row === undefined) throw scopedNotFound();
      return withVisibleRejection(p, actor.userId, row);
    });
  }

  /** US-CMP-26: stores one image for a broadcast of `branchId`; create/patch attach its id. The
   * branch is checked before any byte is read; the upload runs outside that transaction. */
  async checkImageUpload(actor: Actor, branchId: unknown): Promise<string> {
    return this.run(actor, 'create', async (tx, p) => {
      if (typeof branchId !== 'string' || !isUuid(branchId)) throw badRequest();
      if (!keyCovers(p, 'campaign.create', branchId) || !(await branchActive(tx, branchId)))
        throw scopedNotFound();
      return branchId.toLowerCase();
    });
  }

  uploadImage(actor: Actor, branchId: string, bytes: Uint8Array) {
    return storeCampaignImage(this.storage, actor.tenantId, branchId, bytes);
  }

  /** A short-lived signed link to the campaign's image, for whoever may view the campaign. */
  async imageUrl(actor: Actor, id: string): Promise<{ url: string }> {
    const image = await this.run(actor, 'view', async (tx, p) => {
      const row = await repo.findCampaign(tx, campaignViewWhere(p, actor.userId), id, false);
      if (row === undefined) throw scopedNotFound();
      const stored = await repo.campaignImageOf(tx, row.id);
      if (stored === null) throw scopedNotFound();
      return stored;
    });
    if (this.storage === null) throw fail(503, shared.API_ERROR_CODES.SERVICE_UNAVAILABLE);
    const url = await this.storage.createReadUrl(actor.tenantId, image.storageKey, image.mimeType);
    return { url };
  }

  create(actor: Actor, raw: unknown, c?: AuditContext) {
    // S7-06c: a non-broadcast kind is a continuous draft (validated whole, then the rollout gate).
    if (shared.isContinuousCampaignBody(raw))
      return this.run(actor, 'create', (tx, p) =>
        createContinuousDraft(tx, this.audit, p, actor.userId, raw, c),
      );
    return this.run(actor, 'create', async (tx, p) => {
      const parsed = shared.campaignCreateSchema.safeParse(raw);
      if (!keyCovers(p, 'campaign.create', parsed.success ? parsed.data.branchId : null)) {
        // A malformed body only becomes a 400 once the caller could have reached some scope.
        if (!parsed.success && shared.scopeOf(p, 'campaign.create') !== undefined)
          throw badRequest();
        throw scopedNotFound();
      }
      if (!parsed.success) throw badRequest();
      const b = parsed.data;
      if (b.kind !== undefined && b.kind !== 'broadcast')
        throw fail(422, C.CAMPAIGN_KIND_UNAVAILABLE);
      if (!(await branchActive(tx, b.branchId))) throw scopedNotFound();
      const segment = await repo.segmentForCampaign(
        tx,
        segmentScopeWhere(p, actor.userId),
        b.segmentId,
        b.branchId,
      );
      if (segment === undefined) throw scopedNotFound();
      // S15-08b: every account of the set is selectable in the caller's campaign.create scope.
      const accountIds = shared.campaignAccountIdsOf(b);
      if (!(await selectableAccounts(tx, p, accountIds)))
        throw fail(422, C.CAMPAIGN_CHANNEL_UNAVAILABLE);
      if (!shared.validateCampaignTemplate(b.template).ok) throw fail(422, C.TEMPLATE_INVALID);
      if (b.startsAt !== null) {
        const settings = shared.effectiveCampaignSettings(await tenantCampaignSettings(tx));
        if (!shared.startsAtAllowed(Date.parse(b.startsAt), Date.now(), settings))
          throw fail(422, C.OUTSIDE_SEND_WINDOW);
      }
      const filter = shared.parseSegmentFilter(segment.filterVersion, segment.filter);
      if (!filter.ok) throw badRequest();
      const audienceOptions = b.audienceOptions ?? shared.CAMPAIGN_AUDIENCE_DEFAULTS;
      const candidates = await repo.countRecipientCandidates(
        tx,
        filter.filter,
        accountIds,
        campaignAudienceWhere(p, actor.userId),
        audienceOptions,
      );
      if (candidates > shared.CAMPAIGN_LIMITS.recipientsPerCampaign)
        throw fail(409, C.CAMPAIGN_LIMIT_REACHED);
      const image =
        b.imageId == null
          ? null
          : await resolveCampaignImage(this.storage, actor.tenantId, b.branchId, b.imageId);
      const row = await repo.insertCampaign(tx, actor.userId, {
        image,
        name: b.name,
        branchId: b.branchId,
        channelAccountIds: accountIds,
        segmentId: segment.id,
        template: b.template,
        startsAt: b.startsAt,
        audienceOptions,
      });
      await this.audit.record(tx, {
        action: 'campaign.created',
        actor: { kind: 'user', id: actor.userId },
        objectId: row.id,
        after: { kind: 'broadcast', branchIds: [row.branchId] },
        ...(c === undefined ? {} : { context: c }),
      });
      return row;
    });
  }
}
