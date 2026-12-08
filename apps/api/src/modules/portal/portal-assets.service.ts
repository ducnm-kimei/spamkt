import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { z } from 'zod';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { BrandingKeyError, BrandingStorage } from '../../platform/storage/branding-storage.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { effectiveOf, requireAllScope } from '../booking/booking-access.js';
import { requirePortalPlan } from './portal-gate.js';
import { checkPortalImage } from './portal-image.js';
import * as repo from './portal-settings.repository.js';
import { PortalSettingsService } from './portal-settings.service.js';

type Actor = { tenantId: string; userId: string };
const error = (status: number, code: keyof typeof shared.PORTAL_ERROR_CODES) =>
  new AppException(status, shared.PORTAL_ERROR_CODES[code]);
@Injectable()
export class PortalAssetsService {
  constructor(
    @Inject(BrandingStorage) private readonly storage: BrandingStorage,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(PortalSettingsService) private readonly settings: PortalSettingsService,
  ) {}

  private async gate(tx: Tx, actor: Actor) {
    const p = await effectiveOf(tx, actor.userId);
    requireAllScope(p, 'portal.settings');
    await requirePortalPlan(tx);
  }
  private parse<T>(actor: Actor, schema: z.ZodType<T>, raw: unknown) {
    return withTenant(actor.tenantId, async (tx) => {
      await this.gate(tx, actor);
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
      return parsed.data;
    });
  }
  async createUpload(actor: Actor, raw: unknown) {
    const body = await this.parse(actor, shared.portalAssetUploadRequestSchema, raw);
    return this.storage.createPortalUpload(actor.tenantId, body.kind, body.contentType);
  }
  async associate(actor: Actor, raw: unknown, context?: AuditContext) {
    const body = await this.parse(actor, shared.portalAssetAssociateSchema, raw);
    try {
      this.storage.assertPortalUploadKey(actor.tenantId, body.uploadKey);
    } catch (e) {
      if (e instanceof BrandingKeyError) throw error(400, 'PORTAL_ASSET_INVALID');
      throw e;
    }
    const bytes = await this.storage.readPortalUpload(
      actor.tenantId,
      body.uploadKey,
      shared.PORTAL_ASSET_MAX_BYTES[body.kind],
    );
    if (bytes === undefined) throw error(409, 'PORTAL_ASSET_NOT_UPLOADED');
    const checked = bytes === 'too_large' ? null : await checkPortalImage(body.kind, bytes);
    if (!checked) {
      await this.storage.deletePortalObject(actor.tenantId, body.uploadKey);
      throw error(422, 'PORTAL_ASSET_INVALID');
    }
    const key = await this.storage.putPortalAsset(actor.tenantId, checked.bytes, checked.type);
    let previous: string | null;
    try {
      previous = await this.save(actor, body.kind, key, body.version, context);
    } catch (e) {
      await this.storage.deletePortalObject(actor.tenantId, key);
      throw e;
    }
    await this.storage.deletePortalObject(actor.tenantId, body.uploadKey);
    if (previous) await this.storage.deletePortalObject(actor.tenantId, previous);
    return this.settings.get(actor, { userId: actor.userId, scope: undefined });
  }
  async remove(actor: Actor, raw: unknown, context?: AuditContext) {
    const body = await this.parse(actor, shared.portalAssetRemoveSchema, raw);
    const previous = await this.save(actor, body.kind, null, body.version, context);
    if (previous) await this.storage.deletePortalObject(actor.tenantId, previous);
    return this.settings.get(actor, { userId: actor.userId, scope: undefined });
  }
  private save(
    actor: Actor,
    kind: shared.PortalAssetKind,
    key: string | null,
    version: number,
    context?: AuditContext,
  ) {
    return withTenant(actor.tenantId, async (tx) => {
      // Recheck access in the write transaction after the potentially slow image/storage work.
      await this.gate(tx, actor);
      if (!(await repo.findSettings(tx, true))) throw error(409, 'PORTAL_SETTINGS_NOT_SAVED');
      const saved = await repo.setAssetKey(tx, kind, key, version, actor.userId);
      if (!saved) throw error(409, 'VERSION_CONFLICT');
      await this.audit.record(tx, {
        action: 'portal.settings_changed',
        actor: { kind: 'user', id: actor.userId },
        objectId: actor.tenantId,
        after: { target: 'tenant', targetId: actor.tenantId, fields: [kind] },
        ...(context === undefined ? {} : { context }),
      });
      return saved.previousKey;
    });
  }
}
