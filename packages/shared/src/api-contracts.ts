// HTTP contracts shared by apps/api (response shape, later Swagger DTOs) and apps/web (parsing).
import { z } from 'zod';
import { brandColorInputSchema, brandHexSchema } from './brand-color.ts';
import { orderShortageDetailsSchema } from './customer-billing.ts';
import { consentTextVersionSchema } from './customer-clinical.ts';
import { errorCodeSchema } from './errors.ts';
import { loginOtpModeSchema } from './otp.ts';
import { slaMinutesSchema } from './sla.ts';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/** Response header carrying the request id that apps/api logs (also in a problem's `requestId`). */
export const REQUEST_ID_HEADER = 'X-Request-Id';

/** apps/api never sends a longer `detail` (it drops it instead). */
export const PROBLEM_DETAIL_MAX = 500;

// RFC 9457 problem as apps/api's toProblem builds it: `type` is always about:blank (the `code`
// identifies the error), `instance` is the route pattern (never raw ids), `requestId` correlates
// with the server log (empty when the request-id middleware did not run, e.g. a failure before it).
// `detail` is only present on a 4xx with a business code.
export const problemSchema = z.object({
  type: z.literal('about:blank'),
  title: z.string().min(1),
  status: z.int().min(400).max(599),
  code: errorCodeSchema,
  instance: z.string().startsWith('/'),
  requestId: z.string(),
  detail: z.string().max(PROBLEM_DETAIL_MAX).optional(),
  lineNo: z.int().min(1).max(200).optional(),
  // Business extras the server may attach (the dates of a SHIFT_OVERLAP, the shortages of an
  // ORDER_INSUFFICIENT_STOCK); nothing else passes.
  details: z
    .object({
      dates: z.array(z.string()).max(84).optional(),
      shortages: orderShortageDetailsSchema.shape.shortages.optional(),
    })
    .refine((d) => d.dates !== undefined || d.shortages !== undefined)
    .optional(),
});
export type Problem = z.infer<typeof problemSchema>;

// Cursor pagination (definition-of-done §4). The cursor is opaque to clients: only the endpoint that
// issued it reads it, and its encoding is that endpoint's choice. The page size is always bounded.
export const PAGE_LIMIT_DEFAULT = 30;
export const PAGE_LIMIT_MAX = 100;
export const CURSOR_MAX_LENGTH = 512;

export const cursorSchema = z.string().min(1).max(CURSOR_MAX_LENGTH);

/** 1..PAGE_LIMIT_MAX, as a number or a plain decimal query-string value ("25", not "2.5e1"). */
export const pageLimitSchema = z
  .union([
    z.int(),
    z
      .string()
      .regex(/^[1-9][0-9]{0,2}$/)
      .transform(Number),
  ])
  .pipe(z.int().min(1).max(PAGE_LIMIT_MAX));

/** List query: `?cursor=` (absent on the first page) and `?limit=` (default PAGE_LIMIT_DEFAULT). */
export const cursorQuerySchema = z.object({
  cursor: cursorSchema.optional(),
  limit: pageLimitSchema.default(PAGE_LIMIT_DEFAULT),
});
export type CursorQuery = z.infer<typeof cursorQuerySchema>;

/** One page of a list. `nextCursor` is null on the last page. */
export function pageSchema<Item extends z.ZodType>(item: Item) {
  return z.object({ items: z.array(item), nextCursor: cursorSchema.nullable() });
}
/** A page of `Item` (the item schema's output type), as `pageSchema` parses it. */
export type Page<Item> = z.infer<ReturnType<typeof pageSchema<z.ZodType<Item>>>>;

// GET /api/tenant and GET /api/tenant/subscription (S1-12a). Strict: nothing else leaves the server.
// `settings` lists the known keys only (unknown or future keys are never echoed); an invalid stored
// loginOtp is the effective mode (fail closed). `defaultHostname` is derived (slug + root domain), null
// when no root domain is configured.
// Brand colour (S21-05a): responses carry lowercase hex; requests take hex or a legacy name and the
// server darkens it to 4.5:1 against white text (warning BRAND_COLOR_DARKENED).
export const TENANT_PROFILE_WARNINGS = [
  'BRAND_COLOR_DARKENED',
  'LOGO_TOO_SMALL',
  'LOGO_NOT_SQUARE',
  'LOGO_LOW_CONTRAST',
] as const;

export const tenantProfileResponseSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1),
  slug: z.string().min(3),
  defaultHostname: z.string().min(1).nullable(),
  settings: z.strictObject({
    loginOtp: loginOtpModeSchema,
    brandColor: brandHexSchema.nullable(),
    pushPrivacy: z.boolean(),
    slaMinutes: slaMinutesSchema.nullable(),
    /** S3-12b: label of the consent text the spa uses; null until the owner sets it. */
    consentTextVersion: consentTextVersionSchema.nullable(),
  }),
  /** Short-lived signed URL of the private logo (5 minutes), null when none; never the object key. */
  logoUrl: z.url().nullable(),
  /** Soft notices about the last change, e.g. the brand colour was darkened; [] on plain reads. */
  warnings: z.array(z.enum(TENANT_PROFILE_WARNINGS)),
});
export type TenantProfileResponse = z.infer<typeof tenantProfileResponseSchema>;

/**
 * Printable display name: trimmed, 1..120, no control characters (newline, tab) or invisible format
 * characters (zero-width U+200B-U+200F, U+2060, U+FEFF, ...), and at least one visible character.
 */
const tenantNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine((v) => !/[\p{Cc}\p{Cf}]/u.test(v) && /[^\p{White_Space}]/u.test(v));

/**
 * PATCH /api/tenant (S1-12b): only the keys present change. Strict: slug, domains, status, quotas,
 * tenant id and arbitrary settings are rejected, and so is an empty body. `loginOtp` is applied
 * through the login-OTP service (channel check); one refused field refuses the whole request.
 */
export const tenantSettingsUpdateRequestSchema = z
  .strictObject({
    name: tenantNameSchema.optional(),
    brandColor: brandColorInputSchema.optional(),
    loginOtp: loginOtpModeSchema.optional(),
    pushPrivacy: z.boolean().optional(),
    slaMinutes: slaMinutesSchema.nullable().optional(),
    // S3-12b: set or changed, never cleared (null is rejected).
    consentTextVersion: consentTextVersionSchema.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined));
export type TenantSettingsUpdateRequest = z.infer<typeof tenantSettingsUpdateRequestSchema>;

// Tenant logo (S1-12f). Upload slot -> browser POSTs the file to `url` with `fields` first and `file`
// last -> confirm with the returned `key`: the server checks the stored bytes (png/jpeg/webp magic
// bytes, <= 1 MiB) before the key is associated; the declared Content-Type is never trusted.
export const LOGO_CONTENT_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export const logoUploadRequestSchema = z.strictObject({ contentType: z.enum(LOGO_CONTENT_TYPES) });
export type LogoUploadRequest = z.infer<typeof logoUploadRequestSchema>;
export const logoUploadResponseSchema = z.strictObject({
  url: z.url(),
  fields: z.record(z.string(), z.string()),
  key: z.string().min(1),
  expiresAt: z.iso.datetime(),
});
export type LogoUploadResponse = z.infer<typeof logoUploadResponseSchema>;
export const logoAssociateRequestSchema = z.strictObject({ key: z.string().min(1).max(200) });
export type LogoAssociateRequest = z.infer<typeof logoAssociateRequestSchema>;
export const BRANDING_ERROR_CODES = {
  /** 400: not a key of this tenant, not a png/jpeg/webp image, or larger than 1 MiB (object removed). */
  LOGO_INVALID: 'LOGO_INVALID',
  /** 409: no object under that key (upload missing or expired). */
  LOGO_NOT_UPLOADED: 'LOGO_NOT_UPLOADED',
} as const;

/** Current plan and effective quotas of the tenant; usage may exceed a quota, an inactive plan stays. */
export const tenantSubscriptionResponseSchema = z.strictObject({
  plan: z.strictObject({
    code: z.string().min(1),
    name: z.string().min(1),
    active: z.boolean(),
    features: z.array(z.string()),
  }),
  branchQuota: z.int().positive(),
  userQuota: z.int().positive(),
  // Counted live (non-archived branches, non-disabled users); the maintained used_branches counter (S1-12d) is checked against it by tests.
  usedBranches: z.int().nonnegative(),
  usedUsers: z.int().nonnegative(),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime().nullable(),
});
export type TenantSubscriptionResponse = z.infer<typeof tenantSubscriptionResponseSchema>;

// ---- Branches (S1-12c; US-TEN-09) ----

export const BRANCH_LIST_MAX_LIMIT = 100;
export const BRANCH_LIST_DEFAULT_LIMIT = 30;
export const BRANCH_STATUS_FILTERS = ['active', 'archived', 'all'] as const;
/** The only unique violation of branch edits: an active branch already has this name (409). */
export const BRANCH_ERROR_CODES = {
  BRANCH_NAME_TAKEN: 'BRANCH_NAME_TAKEN',
  /** Edits of an archived branch are refused (409); there is no restore route (S1-12d). */
  BRANCH_ARCHIVED: 'BRANCH_ARCHIVED',
  /** The plan's branch quota is used up (409); the detail tells to contact the provider. */
  BRANCH_QUOTA_EXCEEDED: 'BRANCH_QUOTA_EXCEEDED',
  /** The tenant has no subscription row: creation fails closed (409, configuration error). */
  BRANCH_SUBSCRIPTION_MISSING: 'BRANCH_SUBSCRIPTION_MISSING',
  /** The last active branch cannot be archived (409). */
  BRANCH_LAST_ACTIVE: 'BRANCH_LAST_ACTIVE',
} as const;

/** Branch display name: same printable rules as the tenant name today, its own constant. */
const branchNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine((v) => !/[\p{Cc}\p{Cf}]/u.test(v) && /[^\p{White_Space}]/u.test(v));

const branchAddressSchema = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine((v) => !/[\p{Cc}\p{Cf}]/u.test(v));
/** Same rule as the branches.phone_e164 CHECK (+, then 7-15 digits not starting with 0). */
const branchPhoneSchema = z.string().regex(/^\+[1-9][0-9]{6,14}$/);

export const branchSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1),
  address: z.string().nullable(),
  phone: z.string().nullable(),
  status: z.enum(['active', 'archived']),
});
export type Branch = z.infer<typeof branchSchema>;

/** Query of the branch list: opaque cursor (last id), bounded limit, status (default active). `branchIds` is parsed apart (parseBranchFilter). */
export const branchListQuerySchema = z.strictObject({
  cursor: z.uuid().optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]{0,8}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(BRANCH_LIST_MAX_LIMIT))
    .default(BRANCH_LIST_DEFAULT_LIMIT),
  status: z.enum(BRANCH_STATUS_FILTERS).default('active'),
});
export type BranchListQuery = z.input<typeof branchListQuerySchema>;

export const branchListSchema = z.strictObject({
  items: z.array(branchSchema).max(BRANCH_LIST_MAX_LIMIT),
  nextCursor: z.uuid().nullable(),
});
export type BranchList = z.infer<typeof branchListSchema>;

/** PATCH /api/branches/:id: profile fields only (null clears address/phone); status is S1-12d. */
export const branchUpdateRequestSchema = z
  .strictObject({
    name: branchNameSchema.optional(),
    address: branchAddressSchema.nullable().optional(),
    phone: branchPhoneSchema.nullable().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined));
export type BranchUpdateRequest = z.infer<typeof branchUpdateRequestSchema>;

/** POST /api/branches (S1-12d): the profile fields; status, counters and ids are server-owned. */
export const branchCreateRequestSchema = z.strictObject({
  name: branchNameSchema,
  address: branchAddressSchema.nullable().optional(),
  phone: branchPhoneSchema.nullable().optional(),
});
export type BranchCreateRequest = z.infer<typeof branchCreateRequestSchema>;
