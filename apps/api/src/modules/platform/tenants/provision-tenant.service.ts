// Application side of provision_tenant (S1-16f; migration 0025; CLAUDE.md invariants 1 (exception
// 3), 7, 8). Internal adapter, no HTTP route yet. For a NEW tenant it generates the ids, the wrapped
// keys (provision-material.ts) and the owner activation token, derives the default hostname from
// TENANT_ROOT_DOMAIN (never from input) and calls the function once inside withPlatformTenant(newId).
// The database sees only wrapped keys and the token DIGEST; the raw token is returned after COMMIT.
// EVERY failure of the database step (SQL error, DbAccessError) becomes a ProvisionError with a
// fixed code (closed contract for the future route); PROVISION_FAILED is the fallback and is local
// to this adapter (a 500 the route never explains). The driver error (SQL, parameters, values) is
// dropped, not even kept as `cause`.
import {
  CREDENTIAL_TOKEN_TTL_SECONDS,
  PLATFORM_TENANT_ERROR_CODES,
  type PlatformTenantCreateRequest,
  type PlatformTenantErrorCode,
  platformTenantCreateRequestSchema,
  provisionErrorCode,
} from '@spamkt/shared';
import { Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { plans } from '../../../db/schema/index.js';
import { type ApiConfig, InjectApiConfig } from '../../../platform/config/config.module.js';
import { KeyProvider } from '../../../platform/crypto/key-provider.js';
import { DbAccessError, withPlatformTenant } from '../../../platform/db/index.js';
import { newCredentialToken } from '../../auth/credential-token.repository.js';
import { buildProvisionKeyMaterial } from './provision-material.js';

const ACTIVATION_SKEW_MARGIN_MS = 60_000;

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

/**
 * The token only src/dev-seed.ts passes to provisionForSeed (with fixed ids for the demo fixture).
 * Not a secret: an explicit "I am the dev seed" flag so no other caller picks ids by accident; the
 * service also refuses it in production.
 */
export const DEV_SEED_PROVISION_TOKEN = 'dev-seed-fixed-ids' as const;

export interface DevSeedProvisioning {
  readonly token: typeof DEV_SEED_PROVISION_TOKEN;
  readonly tenantId: string;
  readonly branchId: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
    return this.provisionValidated(parsed.data, `${parsed.data.slug}.${root}`, input);
  }

  /**
   * DEV SEED ONLY (src/dev-seed.ts): like provision() but with caller-chosen tenant and first
   * branch ids, so the demo fixture keeps its documented ids. Refused in production, without the
   * seed token, or with ids that are not UUIDs. provision() accepts no ids.
   */
  async provisionForSeed(
    input: ProvisionInput,
    seed: DevSeedProvisioning,
  ): Promise<ProvisionedTenant> {
    if (this.config.nodeEnv === 'production' || seed.token !== DEV_SEED_PROVISION_TOKEN) {
      throw new ProvisionError('PROVISION_CONTEXT_MISMATCH');
    }
    if (!UUID_RE.test(seed.tenantId) || !UUID_RE.test(seed.branchId)) {
      throw new ProvisionError('PROVISION_ARGUMENT_INVALID');
    }
    const parsed = platformTenantCreateRequestSchema.safeParse(input.request);
    const root = this.config.tenantRootDomain;
    if (!parsed.success || root === undefined) {
      throw new ProvisionError(
        parsed.success ? 'PROVISION_CONTEXT_MISMATCH' : 'PROVISION_ARGUMENT_INVALID',
      );
    }
    return this.provisionValidated(parsed.data, `${parsed.data.slug}.${root}`, input, seed);
  }

  /** The database step for an already validated request. Internal: tests reach SQL-side refusals with it. */
  async provisionValidated(
    req: PlatformTenantCreateRequest,
    domain: string,
    input: ProvisionInput,
    fixed?: DevSeedProvisioning,
  ): Promise<ProvisionedTenant> {
    // Conservative: the owner link must never outlive the reported time. The database stamps
    // now() + TTL a moment AFTER this instant, so start-of-call + TTL is already earlier than the
    // stored value on a synchronized clock; SKEW_MARGIN covers clock skew between API and database.
    const expiresAt = new Date(
      Date.now() + CREDENTIAL_TOKEN_TTL_SECONDS.activation * 1000 - ACTIVATION_SKEW_MARGIN_MS,
    );
    const tenantId = fixed?.tenantId ?? uuidv7();
    const material = await buildProvisionKeyMaterial(this.keys, tenantId).catch(() => {
      throw new ProvisionError('PROVISION_FAILED');
    });
    const { token, digest } = newCredentialToken();
    try {
      await withPlatformTenant(tenantId, async (tx) => {
        const [plan] = await tx
          .select({ branches: plans.maxBranches, users: plans.maxUsers })
          .from(plans)
          .where(and(eq(plans.id, req.planId), eq(plans.active, true)));
        // Only for the default quotas; the function locks the plan FOR SHARE and decides.
        if (!plan) throw new ProvisionError('PROVISION_PLAN_UNKNOWN');
        await tx.execute(sql`SELECT public.provision_tenant(
          ${tenantId}::uuid, ${req.slug}, ${req.name}, ${domain}, ${req.planId}::uuid,
          ${req.branchQuota ?? plan.branches}::integer, ${req.userQuota ?? plan.users}::integer,
          ${material.masterKeyVersion}::integer, ${material.masterKeyKcv},
          ${material.wrappedDek}::bytea, ${material.dekKcv},
          ${material.wrappedIndexKey}::bytea, ${material.indexKeyKcv},
          ${fixed?.branchId ?? uuidv7()}::uuid, ${req.firstBranchName},
          ${uuidv7()}::uuid, ${req.owner.fullName}, ${req.owner.email ?? null}, ${req.owner.phone ?? null},
          ${digest}::bytea, ${input.adminId}::uuid, ${input.ip}::inet, ${input.requestId}::uuid)`);
      });
    } catch (error) {
      throw toProvisionError(error);
    }
    return { tenantId, slug: req.slug, domain, activation: { token, expiresAt } };
  }
}

const STATE_RE = /^(?=.*\d)[0-9A-Z]{5}$/;

/** Walks the error and its causes (at most 5 levels): message text and SQLSTATE of each level. */
export function chainFacts(error: unknown): { messages: string[]; states: string[] } {
  const messages: string[] = [];
  const states: string[] = [];
  let e: unknown = error;
  for (let depth = 0; depth < 5 && typeof e === 'object' && e !== null; depth += 1) {
    const x = e as { message?: unknown; code?: unknown; cause?: unknown };
    if (typeof x.message === 'string') messages.push(x.message);
    if (typeof x.code === 'string' && STATE_RE.test(x.code)) states.push(x.code);
    e = x.cause;
  }
  return { messages, states };
}

/**
 * Maps any failure of the database step to a ProvisionError with a fixed code, never echoing
 * values. The function's own PROVISION_* message wins (found anywhere in the cause chain); else the
 * SQLSTATE. Ambiguous states (22023, 23505) fall back to the generic code of the state. P0002
 * without a PROVISION_ message is an unknown or inactive platform admin (PROVISION_ADMIN_UNKNOWN).
 */
export function toProvisionError(error: unknown): ProvisionError {
  if (error instanceof ProvisionError) return error;
  if (error instanceof DbAccessError) return new ProvisionError('PROVISION_FAILED');
  const { messages, states } = chainFacts(error);
  const state = states[0];
  const named = messages.map(provisionErrorCode).find((c) => c !== undefined);
  const C = PLATFORM_TENANT_ERROR_CODES;
  const byState: Record<string, ProvisionErrorCode> = {
    '23505': C.PROVISION_TENANT_EXISTS,
    '22023': C.PROVISION_ARGUMENT_INVALID,
    P0002: C.PROVISION_ADMIN_UNKNOWN,
    '42501': C.PROVISION_CONTEXT_MISMATCH,
  };
  const code = named ?? states.map((st) => byState[st]).find((c) => c !== undefined);
  return new ProvisionError(code ?? 'PROVISION_FAILED', state);
}
