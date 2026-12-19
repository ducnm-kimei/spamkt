// Tenant profile and subscription reads (S1-12a; US-TEN-08, US-ADM-05). The tenant is the caller's
// own (from the verified principal), never an input.
import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import {
  API_ERROR_CODES,
  darkenForWhiteText,
  effectiveConsentTextVersion,
  effectiveLoginOtpMode,
  effectivePushPrivacy,
  effectiveSlaMinutes,
  LOGO_CONTENT_TYPES,
  type TENANT_PROFILE_WARNINGS,
  type TenantProfileResponse,
  tenantProfileResponseSchema,
  type TenantSettingsUpdateRequest,
  type TenantSubscriptionResponse,
  tenantSubscriptionResponseSchema,
} from '@spamkt/shared';
import { AUDIT_CHANGED, type AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { LoginOtpSettingsService } from '../auth/login-otp-settings.service.js';
import { API_CONFIG, type ApiConfig } from '../../platform/config/config.module.js';
import { withTenant } from '../../platform/db/index.js';
import { BrandingStorage } from '../../platform/storage/branding-storage.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { readEffectiveBrandColor, syncPortalBrandColor } from './brand-color.repository.js';
import { BrandIconService } from './brand-icon.service.js';
import {
  findTenantProfile,
  findTenantSubscription,
  lockTenantProfile,
  updateTenantProfile,
} from './tenant.repository.js';

@Injectable()
export class TenantService {
  constructor(
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(LoginOtpSettingsService) private readonly otp: LoginOtpSettingsService,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(BrandingStorage) private readonly storage: BrandingStorage,
    @Inject(BrandIconService) private readonly icons: BrandIconService,
  ) {}

  async profile(
    tenantId: string,
    warnings: (typeof TENANT_PROFILE_WARNINGS)[number][] = [],
  ): Promise<TenantProfileResponse> {
    const found = await withTenant(tenantId, async (tx) => {
      const row = await findTenantProfile(tx, tenantId);
      return row === undefined ? undefined : { row, brand: await readEffectiveBrandColor(tx) };
    });
    if (found === undefined) throw new AppException(404, API_ERROR_CODES.NOT_FOUND);
    return this.project(found.row, warnings, found.brand);
  }

  /**
   * One transaction: lock the tenant row, apply loginOtp through its service (a refusal throws and
   * rolls everything back), write the changed profile fields, and audit the changed keys only. A
   * request that changes nothing writes and audits nothing.
   */
  async update(
    actor: { tenantId: string; userId: string },
    input: TenantSettingsUpdateRequest,
    context?: AuditContext,
  ): Promise<TenantProfileResponse> {
    // The colour is darkened to AA first; only a different result is written (and audited).
    const wanted =
      input.brandColor === undefined ? undefined : darkenForWhiteText(input.brandColor);
    const found = await withTenant(actor.tenantId, async (tx) => {
      const current = await lockTenantProfile(tx, actor.tenantId);
      if (current === undefined) throw new AppException(404, API_ERROR_CODES.NOT_FOUND);
      const effective = await readEffectiveBrandColor(tx);
      const newColor =
        wanted !== undefined && wanted.color !== effective ? wanted.color : undefined;
      const nameChanged = input.name !== undefined && input.name !== current.name;
      const colorChanged = newColor !== undefined;
      const privacy = effectivePushPrivacy(current.settings);
      const privacyChanged = input.pushPrivacy !== undefined && input.pushPrivacy !== privacy;
      const sla = effectiveSlaMinutes(current.settings);
      const slaChanged = input.slaMinutes !== undefined && input.slaMinutes !== sla;
      const version = effectiveConsentTextVersion(current.settings);
      const versionChanged =
        input.consentTextVersion !== undefined && input.consentTextVersion !== version;
      const otp =
        input.loginOtp === undefined
          ? undefined
          : await this.otp.applyIn(tx, actor.tenantId, input.loginOtp, current);
      if (nameChanged || colorChanged || privacyChanged || slaChanged || versionChanged) {
        await updateTenantProfile(tx, actor.tenantId, {
          ...(nameChanged ? { name: input.name } : {}),
          ...(newColor === undefined ? {} : { brandColor: newColor }),
          ...(privacyChanged ? { pushPrivacy: input.pushPrivacy } : {}),
          ...(slaChanged ? { slaMinutes: input.slaMinutes } : {}),
          ...(versionChanged ? { consentTextVersion: input.consentTextVersion } : {}),
        });
        // One colour for the spa: the portal column follows (an existing row only).
        if (newColor !== undefined) await syncPortalBrandColor(tx, newColor, actor.userId);
      }
      const keys = [
        ...(colorChanged ? ['brand_color'] : []),
        ...(otp?.changed ? ['login_otp'] : []),
        ...(privacyChanged ? ['push_privacy'] : []),
        ...(slaChanged ? ['sla_minutes'] : []),
        ...(versionChanged ? ['consent_text_version'] : []),
      ];
      if (nameChanged || keys.length > 0) {
        await this.audit.record(tx, {
          action: 'tenant.settings_changed',
          actor: { kind: 'user', id: actor.userId },
          objectId: actor.tenantId,
          // S3-12b: a first label has no before (null is not a label).
          ...(privacyChanged || slaChanged || (versionChanged && version !== null)
            ? {
                before: {
                  ...(privacyChanged ? { lockScreenPrivacy: privacy } : {}),
                  ...(slaChanged ? { slaMinutes: sla } : {}),
                  ...(versionChanged && version !== null ? { consentTextVersion: version } : {}),
                },
              }
            : {}),
          after: {
            ...(nameChanged ? { displayName: AUDIT_CHANGED } : {}),
            settingKeys: keys,
            ...(privacyChanged ? { lockScreenPrivacy: input.pushPrivacy } : {}),
            ...(slaChanged ? { slaMinutes: input.slaMinutes } : {}),
            ...(versionChanged ? { consentTextVersion: input.consentTextVersion } : {}),
            ...(otp?.changed ? { login_otp_from: otp.from, login_otp_to: input.loginOtp } : {}),
          },
          ...(context === undefined ? {} : { context }),
        });
      }
      // Re-read inside the same transaction (the row is locked): the response is what was committed.
      const row = await findTenantProfile(tx, actor.tenantId);
      return row === undefined
        ? undefined
        : { row, brand: await readEffectiveBrandColor(tx), colorChanged };
    });
    if (found === undefined) throw new AppException(404, API_ERROR_CODES.NOT_FOUND);
    // The opaque icons sit on the brand colour: a new colour renders a new set (best effort).
    if (found.colorChanged) await this.icons.refresh(actor.tenantId);
    // Warns even when nothing was written (the same darkened colour sent again).
    return this.project(found.row, wanted?.darkened ? ['BRAND_COLOR_DARKENED'] : [], found.brand);
  }

  /** Signed URL of the stored logo; any storage trouble means no logo, never a failed profile. */
  private async logoUrl(tenantId: string, settings: unknown): Promise<string | null> {
    const s = (settings ?? {}) as { logoKey?: unknown; logoContentType?: unknown };
    const type = LOGO_CONTENT_TYPES.find((t) => t === s.logoContentType);
    if (typeof s.logoKey !== 'string' || type === undefined || !this.storage.available) return null;
    try {
      const url = await this.storage.createReadUrl(tenantId, s.logoKey, type);
      return z.url().safeParse(url).success ? url : null;
    } catch {
      return null;
    }
  }

  private async project(
    row: { id: string; name: string; slug: string; settings: unknown },
    warnings: (typeof TENANT_PROFILE_WARNINGS)[number][],
    brand: string | null,
  ) {
    const root = this.config.tenantRootDomain;
    return tenantProfileResponseSchema.parse({
      id: row.id,
      name: row.name,
      slug: row.slug,
      defaultHostname: root === undefined ? null : `${row.slug}.${root}`,
      logoUrl: await this.logoUrl(row.id, row.settings),
      // The effective mode, as login enforces it (fail closed); a bad stored value never causes a 500.
      settings: {
        loginOtp: effectiveLoginOtpMode(row.settings),
        pushPrivacy: effectivePushPrivacy(row.settings),
        slaMinutes: effectiveSlaMinutes(row.settings),
        consentTextVersion: effectiveConsentTextVersion(row.settings),
        brandColor: brand,
      },
      warnings,
    });
  }

  async subscription(tenantId: string): Promise<TenantSubscriptionResponse> {
    const row = await withTenant(tenantId, (tx) => findTenantSubscription(tx, tenantId));
    if (row === undefined) throw new AppException(404, API_ERROR_CODES.NOT_FOUND);
    return tenantSubscriptionResponseSchema.parse({
      plan: {
        code: row.planCode,
        name: row.planName,
        active: row.planActive,
        features: row.features,
      },
      branchQuota: row.branchQuota,
      userQuota: row.userQuota,
      usedBranches: row.usedBranches,
      usedUsers: row.usedUsers,
      startsAt: row.startsAt.toISOString(),
      endsAt: row.endsAt?.toISOString() ?? null,
    });
  }
}
