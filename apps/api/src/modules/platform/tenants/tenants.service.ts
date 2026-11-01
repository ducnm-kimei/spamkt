// Super Admin tenant management (S1-16k; US-ADM-02…06; CLAUDE.md invariants 1 (exception 3), 7 and
// 8; Q-14 (a), Q-17 (a), Q-19 (a)). The service behind the future /platform/tenants routes. Reads go
// through withPlatform (the directory only: tenants, subscriptions, plans, tenant_domains); every
// state change is ONE call of an approved SECURITY DEFINER function inside withPlatformTenant(<target>)
// (migrations 0025 and 0028), which writes the change, the tenant + platform audit and the outbox
// event in the same transaction. This service never writes a tenant table itself, never sees staff,
// customers or owner contact data, and returns a one-time token only from create and the owner-link
// reissue (the route sets no-store); the database only ever receives its digest.
import { Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  hostnameSchema,
  PLATFORM_TENANT_ERROR_CODES,
  type PlatformTenantCreateRequest,
  type PlatformPlanListResponse,
  type PlatformTenantDetail,
  type PlatformTenantListQuery,
  type PlatformTenantListResponse,
  protectedHostnameSchema,
  type SubscriptionChangeRequest,
  type SubscriptionChangeResponse,
  type TenantDomain,
  quotaWarnings,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { type ApiConfig, InjectApiConfig } from '../../../platform/config/config.module.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { type Tx, withPlatform, withPlatformTenant } from '../../../platform/db/index.js';
import { newCredentialToken } from '../../auth/credential-token.repository.js';
import { lifecycleException } from './lifecycle-errors.js';
import { ProvisionError, ProvisionTenantService } from './provision-tenant.service.js';
import {
  getTenantDetail,
  isCursorId,
  listActivePlans,
  listDomains,
  listTenants,
} from './tenants.repository.js';

/** Who acts: the authenticated Super Admin (from the platform session, never from a body). */
export interface AdminContext {
  readonly adminId: string;
  readonly ip: string | null;
  readonly requestId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const P = PLATFORM_TENANT_ERROR_CODES;
const PROVISION_STATUS: Readonly<Record<string, number>> = Object.freeze({
  [P.PROVISION_ARGUMENT_INVALID]: 400,
  [P.PROVISION_SLUG_RESERVED]: 422,
  [P.PROVISION_PLAN_UNKNOWN]: 422,
  [P.PROVISION_TENANT_EXISTS]: 409,
  [P.PROVISION_DOMAIN_TAKEN]: 409,
});

export interface CreatedTenant {
  readonly tenant: PlatformTenantDetail;
  /** The tenant's default hostname, for the route to build the activation link. */
  readonly domain: string;
  readonly activation: { readonly token: string; readonly expiresAt: Date };
}

@Injectable()
export class PlatformTenantsService {
  constructor(
    private readonly provisioning: ProvisionTenantService,
    @InjectApiConfig() private readonly config: ApiConfig,
  ) {}

  async list(query: PlatformTenantListQuery): Promise<PlatformTenantListResponse> {
    if (query.cursor !== undefined && !isCursorId(query.cursor)) {
      throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    }
    return withPlatform((tx) => listTenants(tx, query));
  }

  /** The active plans, for the create-tenant form. */
  async listPlans(): Promise<PlatformPlanListResponse> {
    return { items: await withPlatform((tx) => listActivePlans(tx)) };
  }

  async get(tenantId: string): Promise<PlatformTenantDetail> {
    return this.found(await this.readDetail(tenantId));
  }

  async create(request: PlatformTenantCreateRequest, admin: AdminContext): Promise<CreatedTenant> {
    let result;
    try {
      result = await this.provisioning.provision({
        request,
        adminId: admin.adminId,
        ip: admin.ip,
        requestId: this.requestIdOf(admin) ?? uuidv7(),
      });
    } catch (error) {
      if (error instanceof ProvisionError) {
        const status = PROVISION_STATUS[error.code];
        if (status !== undefined) throw new AppException(status, error.code);
      }
      throw error;
    }
    const tenant = this.found(await this.readDetail(result.tenantId));
    return { tenant, domain: result.domain, activation: result.activation };
  }

  suspend(tenantId: string, admin: AdminContext): Promise<PlatformTenantDetail> {
    return this.lifecycle(tenantId, (tx) =>
      tx.execute(sql`SELECT public.platform_suspend_tenant(
        ${tenantId}::uuid, ${admin.adminId}::uuid, ${admin.ip}::inet, ${this.requestIdOf(admin)}::uuid)`),
    );
  }

  reactivate(tenantId: string, admin: AdminContext): Promise<PlatformTenantDetail> {
    return this.lifecycle(tenantId, (tx) =>
      tx.execute(sql`SELECT public.platform_reactivate_tenant(
        ${tenantId}::uuid, ${admin.adminId}::uuid, ${admin.ip}::inet, ${this.requestIdOf(admin)}::uuid)`),
    );
  }

  /** A new plan alone takes the plan's quotas; a quota alone overrides it. Quotas below the
   * current usage are saved with a warning (US-ADM-05), never refused. */
  async changeSubscription(
    tenantId: string,
    change: SubscriptionChangeRequest,
    admin: AdminContext,
  ): Promise<SubscriptionChangeResponse> {
    const detail = await this.lifecycle(tenantId, (tx) =>
      tx.execute(sql`SELECT public.platform_change_subscription(
        ${tenantId}::uuid, ${admin.adminId}::uuid, ${change.planId ?? null}::uuid,
        ${change.branchQuota ?? null}::integer, ${change.userQuota ?? null}::integer,
        ${admin.ip}::inet, ${this.requestIdOf(admin)}::uuid)`),
    );
    if (detail.subscription === null) throw new AppException(404, API_ERROR_CODES.NOT_FOUND);
    return { subscription: detail.subscription, warnings: quotaWarnings(detail.subscription) };
  }

  async addDomain(tenantId: string, hostname: string, admin: AdminContext): Promise<TenantDomain> {
    const host = this.protectedHostname(hostname);
    const detail = await this.lifecycle(tenantId, (tx) =>
      tx.execute(sql`SELECT public.platform_add_tenant_domain(
        ${tenantId}::uuid, ${admin.adminId}::uuid, ${host}::text, ${admin.ip}::inet, ${this.requestIdOf(admin)}::uuid)`),
    );
    const added = detail.domains.find((d) => d.hostname === host);
    if (added === undefined) throw new Error('PLATFORM_DOMAIN_MISSING_AFTER_ADD');
    return added;
  }

  async removeDomain(tenantId: string, hostname: string, admin: AdminContext): Promise<void> {
    const parsed = hostnameSchema.safeParse(hostname);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    await this.lifecycle(tenantId, (tx) =>
      tx.execute(sql`SELECT public.platform_remove_tenant_domain(
        ${tenantId}::uuid, ${admin.adminId}::uuid, ${parsed.data}::text, ${admin.ip}::inet, ${this.requestIdOf(admin)}::uuid)`),
    );
  }

  /** A fresh activation token for the ORIGINAL owner while still invited; shown once by the route. */
  async reissueOwnerLink(
    tenantId: string,
    admin: AdminContext,
  ): Promise<{ readonly domain: string; readonly token: string; readonly expiresAt: Date }> {
    const { token, digest } = newCredentialToken();
    try {
      return await withPlatformTenant(tenantId, async (tx) => {
        // The definer first (its own refusals: unknown tenant 404, owner no longer invited 409), then
        // everything the answer needs is checked INSIDE the transaction: a failure rolls the new
        // link back with it, so the old link stays valid and no audit is written for a link
        // nobody could be given.
        const { rows } = await tx.execute<{ expires: Date | string }>(
          sql`SELECT public.platform_reissue_owner_activation(
            ${tenantId}::uuid, ${admin.adminId}::uuid, ${digest}::bytea, ${admin.ip}::inet,
            ${this.requestIdOf(admin)}::uuid) AS expires`,
        );
        const domain = (await listDomains(tx, tenantId)).find((d) => d.isDefault)?.hostname;
        if (domain === undefined) throw new Error('PLATFORM_OWNER_LINK_INCOMPLETE');
        const expiresAt = new Date(rows[0]?.expires ?? Number.NaN);
        if (Number.isNaN(expiresAt.getTime())) throw new Error('PLATFORM_OWNER_LINK_INCOMPLETE');
        return { domain, token, expiresAt };
      });
    } catch (error) {
      throw lifecycleException(error) ?? error;
    }
  }

  /** Runs one definer in withPlatformTenant(target) and returns the new directory detail read in
   * the same transaction. A definer refusal becomes its HTTP error; anything else propagates. */
  private async lifecycle(
    tenantId: string,
    run: (tx: Tx) => Promise<unknown>,
  ): Promise<PlatformTenantDetail> {
    if (!UUID.test(tenantId)) throw new AppException(404, API_ERROR_CODES.NOT_FOUND);
    try {
      return await withPlatformTenant(tenantId, async (tx) => {
        await run(tx);
        return this.found(await getTenantDetail(tx, tenantId));
      });
    } catch (error) {
      throw lifecycleException(error) ?? error;
    }
  }

  private async readDetail(tenantId: string): Promise<PlatformTenantDetail | undefined> {
    if (!UUID.test(tenantId)) return undefined;
    return withPlatform((tx) => getTenantDetail(tx, tenantId));
  }

  private found<T>(value: T | undefined): T {
    if (value === undefined) throw new AppException(404, API_ERROR_CODES.NOT_FOUND);
    return value;
  }

  /** Canonical hostname that is neither the platform host nor the tenant root domain or under it. */
  private protectedHostname(input: string): string {
    const { platformHost, tenantRootDomain } = this.config;
    if (platformHost === undefined || tenantRootDomain === undefined) {
      throw new AppException(503, API_ERROR_CODES.SERVICE_UNAVAILABLE);
    }
    const base = hostnameSchema.safeParse(input);
    if (!base.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const parsed = protectedHostnameSchema([platformHost], tenantRootDomain).safeParse(input);
    if (!parsed.success) throw new AppException(422, P.DOMAIN_PROTECTED);
    return parsed.data;
  }

  /** The audit request id must be a UUID (column type); anything else is recorded as absent. */
  private requestIdOf(admin: AdminContext): string | null {
    return UUID.test(admin.requestId) ? admin.requestId : null;
  }
}
