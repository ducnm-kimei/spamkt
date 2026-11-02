// Super Admin tenant contracts (S1-16e; US-ADM-02, US-ADM-03; Q-14 (a), Q-17 (a); CLAUDE.md
// invariants 1 and 8): create, list, detail, domain, subscription, suspend/reactivate and
// owner-link bodies of /api/platform/tenants. Contracts only; no route uses them yet. Requests are
// strict: the tenant comes only from the path and the admin from the platform session, so no field
// can name a tenant, admin, status, key, counter or token. Responses are not stricter than the
// database (stored names and hostnames are only bounded). No response carries owner contact data.
import { z } from 'zod';
import { cursorSchema, pageLimitSchema } from './api-contracts.ts';
import { credentialLinkResponseSchema } from './credential-token.ts';
import type { ErrorCode } from './errors.ts';
import { displayNameSchema, lowerUuid, staffEmailSchema, staffPhoneSchema } from './staff.ts';

export const TENANT_STATUSES = ['active', 'suspended'] as const;
export type TenantStatus = (typeof TENANT_STATUSES)[number];

export const TENANT_NAME_MAX_LENGTH = 200;
export const TENANT_SEARCH_MAX_LENGTH = 100;
/** Same bounds as the database CHECKs on quotas (provision_tenant, subscriptions). */
export const TENANT_QUOTA_MAX = 999_999_999;

/** Business error codes of tenant provisioning and management (errors.ts: modules own theirs). */
export const PLATFORM_TENANT_ERROR_CODES = {
  /** 400: a provisioning argument is malformed (the DETAIL names the argument, never a value). */
  PROVISION_ARGUMENT_INVALID: 'PROVISION_ARGUMENT_INVALID',
  /** 422: the slug is on the reserved list (PLATFORM_RESERVED_SLUGS). */
  PROVISION_SLUG_RESERVED: 'PROVISION_SLUG_RESERVED',
  /** 422: the plan does not exist or is retired. */
  PROVISION_PLAN_UNKNOWN: 'PROVISION_PLAN_UNKNOWN',
  /** 409: a tenant with this id or slug exists; nothing was changed. */
  PROVISION_TENANT_EXISTS: 'PROVISION_TENANT_EXISTS',
  /** 409: the default hostname is held by another tenant. */
  PROVISION_DOMAIN_TAKEN: 'PROVISION_DOMAIN_TAKEN',
  /** 500, never shown: the platform admin is unknown or inactive (SQLSTATE P0002 without a message; no SQL message carries this code). */
  PROVISION_ADMIN_UNKNOWN: 'PROVISION_ADMIN_UNKNOWN',
  /** 500, never shown: the database context was not the new tenant (a server bug). */
  PROVISION_CONTEXT_MISMATCH: 'PROVISION_CONTEXT_MISMATCH',
  /** 409 domain add: the hostname is registered to some tenant. */
  DOMAIN_TAKEN: 'DOMAIN_TAKEN',
  /** 422 domain add/remove: the platform host, the tenant root domain or an infrastructure host. */
  DOMAIN_PROTECTED: 'DOMAIN_PROTECTED',
  /** 422 domain add: the tenant already holds the maximum number of hostnames (100). */
  DOMAIN_LIMIT_REACHED: 'DOMAIN_LIMIT_REACHED',
  /** 409 domain remove: the default domain cannot be removed. */
  DOMAIN_IS_DEFAULT: 'DOMAIN_IS_DEFAULT',
  /** 409 suspend/reactivate: the tenant is already in the requested state. */
  TENANT_STATE_CONFLICT: 'TENANT_STATE_CONFLICT',
  /** 409 owner link: the original owner is no longer in the invited state. */
  OWNER_NOT_INVITED: 'OWNER_NOT_INVITED',
} as const satisfies Record<string, ErrorCode>;
export type PlatformTenantErrorCode =
  (typeof PLATFORM_TENANT_ERROR_CODES)[keyof typeof PLATFORM_TENANT_ERROR_CODES];

/** Fixed messages of provision_tenant exceptions: the PROVISION_* codes, by their own text. */
const PROVISION_MESSAGES: Readonly<Record<string, PlatformTenantErrorCode>> = Object.freeze(
  Object.fromEntries(
    Object.values(PLATFORM_TENANT_ERROR_CODES)
      .filter((c) => c.startsWith('PROVISION_'))
      .map((c) => [c, c]),
  ),
);
/** The code for the fixed message of a provision_tenant exception (latest migration defining it); undefined otherwise. */
export function provisionErrorCode(sqlMessage: string): PlatformTenantErrorCode | undefined {
  return Object.hasOwn(PROVISION_MESSAGES, sqlMessage) ? PROVISION_MESSAGES[sqlMessage] : undefined;
}

/** Copy of the `reserved` list of provision_tenant (migration 0025); a test fails on any drift.
 * 'demo' is deliberately absent (dev seed slug). */
export const PLATFORM_RESERVED_SLUGS: readonly string[] = Object.freeze([
  'admin',
  'api',
  'app',
  'www',
  'static',
  'assets',
  'cdn',
  'mail',
  'smtp',
  'imap',
  'pop',
  'ftp',
  'ns',
  'ns1',
  'ns2',
  'status',
  'support',
  'help',
  'docs',
  'blog',
  'dashboard',
  'platform',
  'superadmin',
  'root',
  'system',
  'internal',
  'auth',
  'login',
  'logout',
  'signup',
  'register',
  'account',
  'billing',
  'public',
  'private',
  'test',
  'staging',
  'dev',
  'localhost',
  'webhook',
  'webhooks',
  'push',
  'media',
  'files',
  'storage',
  's3',
  'minio',
  'redis',
  'postgres',
  'grafana',
  'metrics',
  'health',
  'healthz',
  'spamkt',
  'zalo',
  'noreply',
  'postmaster',
  'abuse',
  'security',
  'webmaster',
  'gateway',
  'git',
  'ssh',
  'vpn',
  'sso',
  'oauth',
  'm',
  'mobile',
  'beta',
  'sandbox',
  'autoconfig',
  'autodiscover',
]);

/** The database format: 3-40 characters of a-z, 0-9, single inner hyphens. */
export const TENANT_SLUG_PATTERN = /^[a-z0-9](-?[a-z0-9]){2,39}$/;
export const tenantSlugSchema = z
  .string()
  .max(40)
  .regex(TENANT_SLUG_PATTERN)
  .refine((v) => !PLATFORM_RESERVED_SLUGS.includes(v));

/** The database hostname rule (tenant_domains_hostname_canonical): lower-case ASCII labels. */
export const HOSTNAME_PATTERN =
  /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
/**
 * A hostname as typed by a Super Admin: ASCII only (an internationalized name is sent as
 * punycode, `xn--`), lower-cased, no trailing dot, no port, scheme or path, not an IP address.
 * ASCII is checked on the trimmed input BEFORE lower-casing, so characters that fold into ASCII
 * (Kelvin sign U+212A, dotted capital I) are rejected, not folded.
 */
export const hostnameSchema = z
  .string()
  .max(253)
  .transform((v) => v.trim())
  .refine((v) => /^\p{ASCII}*$/u.test(v))
  .transform((v) => v.toLowerCase())
  .refine((v) => HOSTNAME_PATTERN.test(v) && !/\.[0-9]+$/.test(v));

function canonicalHost(v: string): string {
  const r = hostnameSchema.safeParse(v);
  if (!r.success) throw new Error('protectedHostnameSchema: configured host is not a hostname');
  return r.data;
}
/**
 * A hostname for custom-domain addition. Refuses (message DOMAIN_PROTECTED) the configured
 * `protectedHosts` (platform host, infrastructure hosts), the tenant `rootDomain` itself and every
 * name under it: those are platform-assigned defaults, created only by provision_tenant. The
 * configuration is normalised like input (case, trailing dot); the API builds this from its config.
 */
export const protectedHostnameSchema = (protectedHosts: readonly string[], rootDomain: string) => {
  const hosts = protectedHosts.map((h) => canonicalHost(h.replace(/\.$/, '')));
  const root = canonicalHost(rootDomain.replace(/\.$/, ''));
  return hostnameSchema.refine((v) => !hosts.includes(v) && v !== root && !v.endsWith(`.${root}`), {
    message: PLATFORM_TENANT_ERROR_CODES.DOMAIN_PROTECTED,
  });
};

/** ISO 8601 instant; a UTC offset (`+07:00`) is as valid as `Z`. */
export const timestampSchema = z.iso.datetime({ offset: true });

const quotaSchema = z.int().min(1).max(TENANT_QUOTA_MAX);
const nameSchema = displayNameSchema(TENANT_NAME_MAX_LENGTH);

/** POST /api/platform/tenants. The default hostname is derived (slug + root domain), the keys,
 * ids and activation token are generated; quotas default to the plan's unless overridden. */
export const platformTenantCreateRequestSchema = z.strictObject({
  slug: tenantSlugSchema,
  name: nameSchema,
  planId: lowerUuid,
  branchQuota: quotaSchema.optional(),
  userQuota: quotaSchema.optional(),
  firstBranchName: nameSchema,
  owner: z
    .strictObject({
      fullName: nameSchema,
      email: staffEmailSchema.optional(),
      phone: staffPhoneSchema.optional(),
    })
    .refine((o) => o.email !== undefined || o.phone !== undefined),
});
export type PlatformTenantCreateRequest = z.infer<typeof platformTenantCreateRequestSchema>;

/** GET /api/platform/tenants. `q` matches name or slug. */
export const platformTenantListQuerySchema = z.strictObject({
  cursor: cursorSchema.optional(),
  limit: pageLimitSchema.optional(),
  status: z.enum(TENANT_STATUSES).optional(),
  q: z
    .string()
    .max(TENANT_SEARCH_MAX_LENGTH * 4)
    .transform((v) => v.normalize('NFKC').trim())
    .refine((v) => [...v].length <= TENANT_SEARCH_MAX_LENGTH)
    .transform((v) => (v === '' ? undefined : v))
    .optional(),
});
export type PlatformTenantListQuery = z.infer<typeof platformTenantListQuerySchema>;

const count = z.int().min(0).max(2_147_483_647);
export const tenantSubscriptionSchema = z.strictObject({
  planId: lowerUuid,
  planCode: z.string().max(40),
  branchQuota: count,
  userQuota: count,
  usedBranches: count,
  usedUsers: count,
});
export type TenantSubscription = z.infer<typeof tenantSubscriptionSchema>;

export const QUOTA_WARNINGS = ['BRANCH_QUOTA_BELOW_USAGE', 'USER_QUOTA_BELOW_USAGE'] as const;
export type QuotaWarning = (typeof QUOTA_WARNINGS)[number];
/** Quotas below current usage are allowed (nothing is archived or disabled); they only warn. */
export function quotaWarnings(
  s: Pick<TenantSubscription, 'branchQuota' | 'userQuota' | 'usedBranches' | 'usedUsers'>,
): QuotaWarning[] {
  const out: QuotaWarning[] = [];
  if (s.branchQuota < s.usedBranches) out.push('BRANCH_QUOTA_BELOW_USAGE');
  if (s.userQuota < s.usedUsers) out.push('USER_QUOTA_BELOW_USAGE');
  return out;
}

export const platformTenantSummarySchema = z.strictObject({
  id: lowerUuid,
  slug: z.string().max(64),
  name: z.string().max(TENANT_NAME_MAX_LENGTH * 4),
  status: z.enum(TENANT_STATUSES),
  defaultHostname: z.string().max(253).nullable(),
  subscription: tenantSubscriptionSchema.nullable(),
  createdAt: timestampSchema,
});
export type PlatformTenantSummary = z.infer<typeof platformTenantSummarySchema>;

export const platformTenantListResponseSchema = z.strictObject({
  items: z.array(platformTenantSummarySchema).max(100),
  nextCursor: cursorSchema.nullable(),
});
export type PlatformTenantListResponse = z.infer<typeof platformTenantListResponseSchema>;

export const tenantDomainSchema = z.strictObject({
  id: lowerUuid,
  hostname: z.string().max(253),
  isDefault: z.boolean(),
  createdAt: timestampSchema,
});
export type TenantDomain = z.infer<typeof tenantDomainSchema>;

/** GET /api/platform/tenants/:id: the directory fields only (never staff, branches or customers). */
export const platformTenantDetailSchema = platformTenantSummarySchema.extend({
  domains: z.array(tenantDomainSchema).max(100),
  warnings: z.array(z.enum(QUOTA_WARNINGS)).max(2),
});
export type PlatformTenantDetail = z.infer<typeof platformTenantDetailSchema>;

/** POST /api/platform/tenants response (201, Cache-Control: no-store): the link is shown once. */
export const platformTenantCreateResponseSchema = z.strictObject({
  tenant: platformTenantDetailSchema,
  ownerActivation: credentialLinkResponseSchema,
});
export type PlatformTenantCreateResponse = z.infer<typeof platformTenantCreateResponseSchema>;

/** POST /api/platform/tenants/:id/domains and its removal body: only the hostname. */
export const tenantDomainRequestSchema = z.strictObject({ hostname: hostnameSchema });
export type TenantDomainRequest = z.infer<typeof tenantDomainRequestSchema>;

/** PATCH /api/platform/tenants/:id/subscription. A new plan alone takes the plan's quotas; an
 * explicit quota overrides them. At least one field. */
export const subscriptionChangeRequestSchema = z
  .strictObject({
    planId: lowerUuid.optional(),
    branchQuota: quotaSchema.optional(),
    userQuota: quotaSchema.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined));
export type SubscriptionChangeRequest = z.infer<typeof subscriptionChangeRequestSchema>;

export const subscriptionChangeResponseSchema = z.strictObject({
  subscription: tenantSubscriptionSchema,
  warnings: z.array(z.enum(QUOTA_WARNINGS)).max(2),
});
export type SubscriptionChangeResponse = z.infer<typeof subscriptionChangeResponseSchema>;

export const SUSPEND_REASONS = [
  'non_payment',
  'policy_violation',
  'security',
  'owner_request',
  'other',
] as const;
/** POST .../suspend. A closed reason: no free text reaches logs or audit. */
export const tenantSuspendRequestSchema = z.strictObject({ reason: z.enum(SUSPEND_REASONS) });
export type TenantSuspendRequest = z.infer<typeof tenantSuspendRequestSchema>;
/** POST .../reactivate and .../owner-activation-link: no body fields. An absent body is `{}`. */
export const emptyBodyRequestSchema = z.preprocess(
  (v) => (v === undefined ? {} : v),
  z.strictObject({}),
);
/** Owner link reissue response: the same link contract as S1-10 (fragment token, shown once). */
export const ownerActivationReissueResponseSchema = credentialLinkResponseSchema;

/** Hard cap of GET /api/platform/plans: the catalogue is small, so there is no cursor. */
export const PLATFORM_PLAN_LIST_MAX = 100;
/** A sellable plan, for the create-tenant form: the default quotas a new subscription takes. */
export const platformPlanSchema = z.strictObject({
  id: lowerUuid,
  code: z.string().max(40),
  name: z.string().max(200),
  branchQuota: z.int().min(1),
  userQuota: z.int().min(1),
  priceNote: z.string().max(500).nullable(),
  active: z.literal(true),
});
export type PlatformPlan = z.infer<typeof platformPlanSchema>;
export const platformPlanListResponseSchema = z.strictObject({
  items: z.array(platformPlanSchema).max(PLATFORM_PLAN_LIST_MAX),
});
export type PlatformPlanListResponse = z.infer<typeof platformPlanListResponseSchema>;
