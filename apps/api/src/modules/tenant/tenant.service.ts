// Tenant profile and subscription reads (S1-12a; US-TEN-08, US-ADM-05). The tenant is the caller's
// own (from the verified principal), never an input.
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  effectiveLoginOtpMode,
  type TenantProfileResponse,
  tenantProfileResponseSchema,
  type TenantSubscriptionResponse,
  tenantSubscriptionResponseSchema,
} from '@spamkt/shared';
import { API_CONFIG, type ApiConfig } from '../../platform/config/config.module.js';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { findTenantProfile, findTenantSubscription } from './tenant.repository.js';

@Injectable()
export class TenantService {
  constructor(@Inject(API_CONFIG) private readonly config: ApiConfig) {}

  async profile(tenantId: string): Promise<TenantProfileResponse> {
    const row = await withTenant(tenantId, (tx) => findTenantProfile(tx, tenantId));
    if (row === undefined) throw new AppException(404, API_ERROR_CODES.NOT_FOUND);
    const root = this.config.tenantRootDomain;
    return tenantProfileResponseSchema.parse({
      id: row.id,
      name: row.name,
      slug: row.slug,
      defaultHostname: root === undefined ? null : `${row.slug}.${root}`,
      // The effective mode, as login enforces it (fail closed); a bad stored value never causes a 500.
      settings: { loginOtp: effectiveLoginOtpMode(row.settings) },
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
