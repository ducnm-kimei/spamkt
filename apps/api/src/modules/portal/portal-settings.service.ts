import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { BrandingStorage } from '../../platform/storage/branding-storage.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { effectiveOf, requireAllScope, requireAny } from '../booking/booking-access.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import type { ScopeAccess } from '../rbac/scope-sql.js';
import { readEffectiveBrandColor } from '../tenant/brand-color.repository.js';
import { BrandIconService } from '../tenant/brand-icon.service.js';
import { lockTenantProfile, updateTenantProfile } from '../tenant/tenant.repository.js';
import { requirePortalPlan } from './portal-gate.js';
import * as repo from './portal-settings.repository.js';

type Actor = { tenantId: string; userId: string };
const conflict = () => new AppException(409, shared.PORTAL_ERROR_CODES.VERSION_CONFLICT);
const missing = () => new AppException(404, shared.API_ERROR_CODES.NOT_FOUND);
const parse = <T>(schema: z.ZodType<T>, raw: unknown): T => {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
  return parsed.data;
};
const auditCode = (field: string) => field.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const accessOf = (
  actor: Actor,
  p: shared.EffectivePermissions,
  access?: ScopeAccess,
): ScopeAccess & { tenantId: string } => ({
  ...access,
  tenantId: actor.tenantId,
  userId: actor.userId,
  scope: shared.scopeOf(p, 'portal.settings'),
});

@Injectable()
export class PortalSettingsService {
  constructor(
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(BrandingStorage) private readonly storage: BrandingStorage,
    @Inject(BrandIconService) private readonly icons: BrandIconService,
  ) {}

  private async defaults(tx: Tx): Promise<repo.SettingsRow> {
    const { rows } = await tx.execute<{ name: string }>(sql`SELECT name FROM tenants
      WHERE id = current_setting('app.tenant_id')::uuid`);
    return {
      version: 0,
      enabled: false,
      displayName: rows[0]!.name.slice(0, 80),
      intro: null,
      primaryColor: shared.PORTAL_DEFAULT_PRIMARY_COLOR,
      showPrices: false,
      senderChannelAccountId: null,
      visitReminderText: null,
      consentTextVersion: null,
      termsVersion: null,
      clinicalDefaultPhotosVisible: shared.CLINICAL_DEFAULT_VISIBILITY.photos,
      clinicalDefaultNotesVisible: shared.CLINICAL_DEFAULT_VISIBILITY.notes,
      logoKey: null,
      coverKey: null,
    };
  }

  private async view(
    tx: Tx,
    access: ScopeAccess & { tenantId: string },
    warnings: shared.PortalSettingsView['warnings'] = [],
  ) {
    const row = (await repo.findSettings(tx, false)) ?? (await this.defaults(tx));
    const readUrl = async (key: string | null) => {
      if (!key || !this.storage.available) return null;
      try {
        return await this.storage.createPortalReadUrl(access.tenantId, key);
      } catch {
        return null;
      }
    };
    const brand = await readEffectiveBrandColor(tx);
    const settings = shared.portalSettingsSchema.strip().parse({
      ...row,
      primaryColor: brand ?? row.primaryColor,
      logoUrl: await readUrl(row.logoKey),
      coverUrl: await readUrl(row.coverKey),
    });
    const services = (await repo.listServices(tx)).map((service) =>
      shared.portalServicePublicationSchema.strip().parse(service),
    );
    const packages = (await repo.listPackages(tx)).map((row) =>
      shared.portalPackagePublicationSchema.parse(row),
    );
    // Without the all scope (read-only panel) only what the public already sees: the rest of the
    // product list belongs to the inventory permissions.
    const products = (await repo.listProducts(tx))
      .filter((row) => access.scope?.all === true || row.published)
      .map((row) => shared.portalProductPublicationSchema.parse(row));
    return shared.portalSettingsViewSchema.parse({
      settings,
      branches: await repo.listBranches(tx, access),
      services,
      packages,
      products,
      warnings,
    });
  }

  private record(
    tx: Tx,
    actor: Actor,
    target: 'tenant' | 'branch' | 'service' | 'package' | 'product',
    targetId: string,
    fields: readonly string[],
    context?: AuditContext,
  ) {
    return this.audit.record(tx, {
      action: 'portal.settings_changed',
      actor: { kind: 'user', id: actor.userId },
      objectId: actor.tenantId,
      after: { target, targetId, fields: fields.map(auditCode).sort() },
      ...(context === undefined ? {} : { context }),
    });
  }

  get(actor: Actor, access: ScopeAccess) {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireAny(p, ['portal.settings']);
      await requirePortalPlan(tx);
      return this.view(tx, accessOf(actor, p, access));
    });
  }

  async put(actor: Actor, raw: unknown, context?: AuditContext) {
    let refresh = false;
    const view = await withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireAllScope(p, 'portal.settings');
      await requirePortalPlan(tx);
      // Lock order is always tenants then portal_settings (as PATCH /tenant): no deadlock.
      await lockTenantProfile(tx, actor.tenantId);
      const body = parse(shared.portalSettingsBodySchema, raw);
      const row = await repo.findSettings(tx, true);
      const current = row ?? (await this.defaults(tx));
      if (body.version !== current.version) throw conflict();
      // The form shows the effective (shared) colour, so that is what a change is measured against.
      const effective = await readEffectiveBrandColor(tx);
      const base = { ...current, primaryColor: effective ?? current.primaryColor };
      const color = shared.darkenForWhiteText(body.primaryColor);
      const colorChanged = color.color !== base.primaryColor;
      const values = {
        ...body,
        primaryColor: colorChanged ? color.color : base.primaryColor,
        logoKey: current.logoKey,
        coverKey: current.coverKey,
      };
      const fields = shared.PORTAL_SETTINGS_FIELDS.filter((key) => base[key] !== values[key]);
      if (!p.isOwner && shared.PORTAL_OWNER_ONLY_FIELDS.some((key) => fields.includes(key)))
        throw new AppException(403, PERMISSION_DENIED);
      // The colour is the spa's one colour: changing it needs tenant.settings `all` too.
      if (colorChanged) requireAllScope(p, 'tenant.settings');
      if (fields.includes('senderChannelAccountId') && body.senderChannelAccountId !== null) {
        const sender = await repo.findSender(tx, body.senderChannelAccountId);
        if (sender === undefined) throw missing();
        if (
          sender.kind !== 'zalo_personal' ||
          sender.lifecycle !== 'active' ||
          sender.sessionState !== 'connected'
        )
          throw new AppException(422, shared.PORTAL_ERROR_CODES.PORTAL_SENDER_INVALID);
      }
      const access = accessOf(actor, p);
      if (fields.length === 0) return this.view(tx, access);
      const saved =
        row === undefined
          ? await repo.insertSettings(tx, values, actor.userId)
          : await repo.updateSettings(tx, values, body.version, actor.userId);
      if (saved === undefined) throw conflict();
      await this.record(tx, actor, 'tenant', actor.tenantId, fields, context);
      if (colorChanged) {
        await updateTenantProfile(tx, actor.tenantId, { brandColor: color.color });
        await this.audit.record(tx, {
          action: 'tenant.settings_changed',
          actor: { kind: 'user', id: actor.userId },
          objectId: actor.tenantId,
          after: { settingKeys: ['brand_color'] },
          ...(context === undefined ? {} : { context }),
        });
        refresh = true;
      }
      return this.view(tx, access, color.darkened ? ['PRIMARY_COLOR_DARKENED'] : []);
    });
    // The opaque icons sit on the brand colour: a new colour renders a new set (best effort).
    if (refresh) await this.icons.refresh(actor.tenantId);
    return view;
  }

  putBranch(
    actor: Actor,
    access: ScopeAccess,
    branchId: string,
    raw: unknown,
    context?: AuditContext,
  ) {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireAny(p, ['portal.settings']);
      await requirePortalPlan(tx);
      const freshAccess = accessOf(actor, p, access);
      const current = await repo.findBranch(tx, freshAccess, branchId, true);
      if (current === undefined) throw missing();
      const body = parse(shared.portalBranchBodySchema, raw);
      if (body.version !== current.version) throw conflict();
      const phone = body.publicPhone === null ? null : shared.normalizePhone(body.publicPhone);
      if (phone === undefined) throw new AppException(422, shared.PORTAL_ERROR_CODES.INVALID_PHONE);
      const values = {
        published: body.published,
        publicPhoneE164: phone,
        zaloUrl: body.zaloUrl,
        sortOrder: body.sortOrder,
      };
      const fields = (['published', 'publicPhoneE164', 'zaloUrl', 'sortOrder'] as const).filter(
        (key) => current[key] !== values[key],
      );
      if (fields.length === 0) return this.view(tx, freshAccess);
      if ((await repo.upsertBranch(tx, branchId, values, body.version, actor.userId)) === undefined)
        throw conflict();
      await this.record(tx, actor, 'branch', branchId, fields, context);
      return this.view(tx, freshAccess);
    });
  }

  putService(actor: Actor, serviceId: string, raw: unknown, context?: AuditContext) {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireAllScope(p, 'portal.settings');
      await requirePortalPlan(tx);
      const current = await repo.findService(tx, serviceId);
      if (current === undefined) throw missing();
      const body = parse(shared.portalServiceBodySchema, raw);
      if (body.version !== current.version) throw conflict();
      const values = {
        published: body.published,
        sortOrder: body.sortOrder,
        publicDescription:
          body.publicDescription === undefined ? current.publicDescription : body.publicDescription,
      };
      const fields = (['published', 'publicDescription', 'sortOrder'] as const).filter(
        (key) => current[key] !== values[key],
      );
      const access = accessOf(actor, p);
      if (fields.length === 0) return this.view(tx, access);
      if (
        (await repo.upsertService(tx, serviceId, values, body.version, actor.userId)) === undefined
      )
        throw conflict();
      await this.record(tx, actor, 'service', serviceId, fields, context);
      return this.view(tx, access);
    });
  }

  putPackage(actor: Actor, packageId: string, raw: unknown, context?: AuditContext) {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireAllScope(p, 'portal.settings');
      await requirePortalPlan(tx);
      const current = await repo.findPackage(tx, packageId);
      if (current === undefined) throw missing();
      const body = parse(shared.portalPackageBodySchema, raw);
      if (body.version !== current.version) throw conflict();
      const values = {
        published: body.published,
        sortOrder: body.sortOrder,
        publicDescription:
          body.publicDescription === undefined ? current.publicDescription : body.publicDescription,
      };
      const fields = (['published', 'publicDescription', 'sortOrder'] as const).filter(
        (key) => current[key] !== values[key],
      );
      const access = accessOf(actor, p);
      if (fields.length === 0) return this.view(tx, access);
      if (
        (await repo.upsertPackage(tx, packageId, values, body.version, actor.userId)) === undefined
      )
        throw conflict();
      await this.record(tx, actor, 'package', packageId, fields, context);
      return this.view(tx, access);
    });
  }

  putProduct(actor: Actor, productId: string, raw: unknown, context?: AuditContext) {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireAllScope(p, 'portal.settings');
      await requirePortalPlan(tx);
      const current = await repo.findProduct(tx, productId);
      if (current === undefined) throw missing();
      const body = parse(shared.portalProductBodySchema, raw);
      if (body.version !== current.version) throw conflict();
      const values = {
        published: body.published,
        sortOrder: body.sortOrder,
        publicDescription:
          body.publicDescription === undefined ? current.publicDescription : body.publicDescription,
      };
      const fields = (['published', 'publicDescription', 'sortOrder'] as const).filter(
        (key) => current[key] !== values[key],
      );
      const access = accessOf(actor, p);
      if (fields.length === 0) return this.view(tx, access);
      if (
        (await repo.upsertProduct(tx, productId, values, body.version, actor.userId)) === undefined
      )
        throw conflict();
      await this.record(tx, actor, 'product', productId, fields, context);
      return this.view(tx, access);
    });
  }
}
