// Application side of provision_tenant (S1-16f; migration 0025; CLAUDE.md invariants 1 (exception
// 3), 7, 8). Internal adapter, no HTTP route yet. For a NEW tenant it generates the ids, the wrapped
// keys (provision-material.ts) and the owner activation token, derives the default hostname from
// TENANT_ROOT_DOMAIN (never from input) and calls the function once inside withPlatformTenant(newId).
// The database sees only wrapped keys and the token DIGEST; the raw token is returned after COMMIT.
// SQL failures become ProvisionError with a fixed code: the driver error (SQL, parameters, values)
// is dropped, not even kept as `cause`.
import {
  CREDENTIAL_TOKEN_TTL_SECONDS,
  PLATFORM_TENANT_ERROR_CODES,
  type PlatformTenantCreateRequest,
  type PlatformTenantErrorCode,
  platformTenantCreateRequestSchema,
  provisionErrorCode,
} from '@spamkt/shared';
import { Injectable } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { plans } from '../../../db/schema/index.js';
import { type ApiConfig, InjectApiConfig } from '../../../platform/config/config.module.js';
import { KeyProvider } from '../../../platform/crypto/key-provider.js';
import { DbAccessError, sqlStateOf } from '../../../platform/db/index.js';
import { withPlatformTenant } from '../../../platform/db/index.js';
import { newCredentialToken } from '../../auth/credential-token.repository.js';
import { buildProvisionKeyMaterial } from './provision-material.js';

export type ProvisionErrorCode = PlatformTenantErrorCode | 'PROVISION_FAILED';

/** Fixed code, no values; `sqlState` only when the database refused. */
export class ProvisionError extends Error {
  override readonly name = 'ProvisionError';
  constructor(
    readonly code: ProvisionErrorCode,
    readonly sqlState?: string,
  ) {
    super(code);
  }
}

export interface ProvisionInput {
  readonly request: PlatformTenantCreateRequest;
  /** An active platform admin: audit actor (the authenticated Super Admin). */
  readonly adminId: string;
  readonly ip: string | null;
  readonly requestId: string;
}

export interface ProvisionedTenant {
  readonly tenantId: string;
  readonly slug: string;
  readonly domain: string;
  /** The one-time owner activation token: exists only in this return value. */
  readonly activation: { readonly token: string; readonly expiresAt: Date };
}

@Injectable()
export class ProvisionTenantService {
  constructor(
    private readonly keys: KeyProvider,
    @InjectApiConfig() private readonly config: ApiConfig,
  ) {}

  async provision(input: ProvisionInput): Promise<ProvisionedTenant> {
    const parsed = platformTenantCreateRequestSchema.safeParse(input.request);
    const root = this.config.tenantRootDomain;
    if (!parsed.success || root === undefined) {
      throw new ProvisionError(
        parsed.success ? 'PROVISION_CONTEXT_MISMATCH' : 'PROVISION_ARGUMENT_INVALID',
      );
    }
    const req = parsed.data;
    const tenantId = uuidv7();
    const domain = `${req.slug}.${root}`;
    const material = await buildProvisionKeyMaterial(this.keys, tenantId).catch(() => {
      throw new ProvisionError('PROVISION_FAILED');
    });
    const { token, digest } = newCredentialToken();
    // The database sets expires_at = now() + TTL a moment after this instant: reported <= stored.
    const expiresAt = new Date(Date.now() + CREDENTIAL_TOKEN_TTL_SECONDS.activation * 1000);
    try {
      await withPlatformTenant(tenantId, async (tx) => {
        const [plan] = await tx
          .select({ branches: plans.maxBranches, users: plans.maxUsers })
          .from(plans)
          .where(eq(plans.id, req.planId));
        if (!plan) throw new ProvisionError('PROVISION_PLAN_UNKNOWN');
        await tx.execute(sql`SELECT public.provision_tenant(
          ${tenantId}::uuid, ${req.slug}, ${req.name}, ${domain}, ${req.planId}::uuid,
          ${req.branchQuota ?? plan.branches}::integer, ${req.userQuota ?? plan.users}::integer,
          ${material.masterKeyVersion}::integer, ${material.masterKeyKcv},
          ${material.wrappedDek}::bytea, ${material.dekKcv},
          ${material.wrappedIndexKey}::bytea, ${material.indexKeyKcv},
          ${uuidv7()}::uuid, ${req.firstBranchName},
          ${uuidv7()}::uuid, ${req.owner.fullName}, ${req.owner.email ?? null}, ${req.owner.phone ?? null},
          ${digest}::bytea, ${input.adminId}::uuid, ${input.ip}::inet, ${input.requestId}::uuid)`);
      });
    } catch (error) {
      throw toProvisionError(error);
    }
    return { tenantId, slug: req.slug, domain, activation: { token, expiresAt } };
  }
}

/** Maps a failure to a fixed code by the function's own message, else by SQLSTATE. */
export function toProvisionError(error: unknown): Error {
  if (error instanceof ProvisionError || error instanceof DbAccessError) return error;
  const state = sqlStateOf(error);
  const message = (error as { cause?: { message?: unknown } } | undefined)?.cause?.message;
  const named = typeof message === 'string' ? provisionErrorCode(message) : undefined;
  const C = PLATFORM_TENANT_ERROR_CODES;
  const byState: Record<string, ProvisionErrorCode> = {
    '23505': C.PROVISION_TENANT_EXISTS,
    '22023': C.PROVISION_ARGUMENT_INVALID,
    // P0002 other than the plan: the platform admin is unknown or inactive (a server-side fault).
    P0002: C.PROVISION_CONTEXT_MISMATCH,
    '42501': C.PROVISION_CONTEXT_MISMATCH,
  };
  return new ProvisionError(
    named ?? (state === undefined ? undefined : byState[state]) ?? 'PROVISION_FAILED',
    state,
  );
}
