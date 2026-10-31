// Staff contracts (S1-13a; US-TEN-01, US-TEN-07, US-TEN-13; CLAUDE.md invariants 2, 3 and 7): create,
// list, detail, profile update and branch-role replacement of the tenant's staff (`users`). All
// strict: the tenant comes only from the resolved Host and the actor from the session, so no field
// can name a tenant, creator, status, credential, permission grant or usage counter. Identifiers are
// normalized exactly as login does (auth.ts), so a stored phone/email is always the one a login
// lookup finds. A staff phone is shown in full to a `user.manage` reader (independently of
// customer.phone.full): the response schema takes only an E.164 number. A membership outside the
// reader's `user.manage` scope is not listed at all; only a boolean says some exist.
import { z } from 'zod';
import { EMAIL_MAX_LENGTH, isWellFormedText, normalizeEmail, normalizePhone } from './auth.ts';
import { cursorSchema, pageLimitSchema } from './api-contracts.ts';
import { credentialLinkResponseSchema } from './credential-token.ts';
import type { ErrorCode } from './errors.ts';
import { SYSTEM_ROLE_KEYS } from './system-role-templates.ts';

export const STAFF_STATUSES = ['invited', 'active', 'disabled'] as const;
export type StaffStatus = (typeof STAFF_STATUSES)[number];

export const STAFF_NAME_MAX_LENGTH = 120;
export const STAFF_SEARCH_MAX_LENGTH = 100;
/** Most locations one staff member can hold (one per branch plus the chain-wide one). */
export const STAFF_ASSIGNMENTS_MAX = 50;
export const STAFF_PAGE_LIMIT_DEFAULT = 50;
export const STAFF_PAGE_LIMIT_MAX = 100;

/** Business error codes of staff management (errors.ts: modules own their codes). */
export const STAFF_ERROR_CODES = {
  /** 409: another non-disabled user of the tenant already uses this phone or email. */
  USER_IDENTIFIER_TAKEN: 'USER_IDENTIFIER_TAKEN',
  /** 409 create: active plus invited users reached the plan's user quota. */
  USER_QUOTA_EXCEEDED: 'USER_QUOTA_EXCEEDED',
  /** 409: the change would leave the tenant without an active chain-wide owner. */
  LAST_OWNER: 'LAST_OWNER',
  /** 409 create: the tenant has no subscription row to check the quota against. */
  SUBSCRIPTION_MISSING: 'SUBSCRIPTION_MISSING',
} as const satisfies Record<string, ErrorCode>;
export type StaffErrorCode = (typeof STAFF_ERROR_CODES)[keyof typeof STAFF_ERROR_CODES];

// NFKC rewrites compatibility forms (full-width letters, ligatures) to their plain equivalents.
const normalized = (max: number) =>
  z
    .string()
    .max(max * 4) // bound the work before normalizing; code points are counted below
    .transform((v) => v.normalize('NFKC').trim())
    .refine((v) => [...v].length <= max && isWellFormedText(v));

const trimmed = (max: number) => normalized(max).refine((v) => v.length > 0);

/** Control (Cc) and invisible/format (Cf: bidi overrides, zero-width, BOM) characters. */
const INVISIBLE = /[\p{Cc}\p{Cf}]/u;
const VISIBLE = /[^\p{Z}\p{Cc}\p{Cf}]/u;

/** A display name (NFKC, trimmed, at most STAFF_NAME_MAX_LENGTH code points): no control or
 * invisible characters, and at least one visible one. */
export const displayNameSchema = (max: number) =>
  trimmed(max).refine((v) => !INVISIBLE.test(v) && VISIBLE.test(v));
export const staffNameSchema = displayNameSchema(STAFF_NAME_MAX_LENGTH);
/** A phone as typed; the parsed value is its E.164 form (login's normalizePhone). */
export const staffPhoneSchema = z
  .string()
  .max(64)
  .transform((v) => normalizePhone(v))
  .refine((v): v is string => v !== undefined);
/** An email as typed; the parsed value is its normalized form (login's normalizeEmail). */
export const staffEmailSchema = z
  .string()
  .max(EMAIL_MAX_LENGTH * 4)
  .transform((v) => normalizeEmail(v))
  .refine((v): v is string => v !== undefined);

/** `branchId: null` is the chain-wide location (every branch). */
/** A UUID in any letter case, parsed to lower case (so a cursor or id round-trips unchanged). */
export const lowerUuid = z.uuid().transform((v) => v.toLowerCase());

export const staffAssignmentSchema = z.strictObject({
  branchId: lowerUuid.nullable(),
  roleId: lowerUuid,
});
export type StaffAssignment = z.infer<typeof staffAssignmentSchema>;

/** A user holds at most one role per location, and the chain-wide location counts as one. */
const assignmentsSchema = z
  .array(staffAssignmentSchema)
  .max(STAFF_ASSIGNMENTS_MAX)
  .refine((list) => new Set(list.map((a) => a.branchId)).size === list.length);

/** POST /api/users body: at least one identifier and one assignment; the account starts invited. */
export const staffCreateRequestSchema = z
  .strictObject({
    fullName: staffNameSchema,
    phone: staffPhoneSchema.optional(),
    email: staffEmailSchema.optional(),
    assignments: assignmentsSchema.min(1),
  })
  .refine((v) => v.phone !== undefined || v.email !== undefined);
export type StaffCreateRequest = z.infer<typeof staffCreateRequestSchema>;

/** PATCH /api/users/:id body: only the keys sent change; `null` clears an identifier. The service
 * validates the MERGED result (at least one identifier must remain). Status, roles and credentials
 * have their own endpoints. */
export const staffUpdateRequestSchema = z
  .strictObject({
    fullName: staffNameSchema.optional(),
    phone: staffPhoneSchema.nullable().optional(),
    email: staffEmailSchema.nullable().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined));
export type StaffUpdateRequest = z.infer<typeof staffUpdateRequestSchema>;

/** PUT /api/users/:id/branch-roles body: the new set of assignments the caller may manage. Empty
 * is valid (the service refuses it where an owner would remain unprotected). */
export const staffAssignmentsReplaceRequestSchema = z.strictObject({
  assignments: assignmentsSchema,
});
export type StaffAssignmentsReplaceRequest = z.infer<typeof staffAssignmentsReplaceRequestSchema>;

/** GET /api/users query. `branchId` and `roleId` match visible assignments only. */
export const staffListQuerySchema = z.strictObject({
  status: z.enum(STAFF_STATUSES).optional(),
  branchId: lowerUuid.optional(),
  roleId: lowerUuid.optional(),
  /** Blank means no filter. */
  q: normalized(STAFF_SEARCH_MAX_LENGTH)
    .transform((v) => (v === '' ? undefined : v))
    .optional(),
  /** The last id of the previous page: a malformed one is a 400, not an empty page. */
  cursor: lowerUuid.optional(),
  limit: pageLimitSchema.default(STAFF_PAGE_LIMIT_DEFAULT),
});
export type StaffListQuery = z.infer<typeof staffListQuerySchema>;

/** A membership inside the reader's scope. Out-of-scope ones are never listed. */
export const staffMembershipSchema = z.strictObject({
  /** null: chain-wide. */
  branch: z.strictObject({ id: z.uuid(), name: z.string().min(1) }).nullable(),
  role: z.strictObject({
    id: z.uuid(),
    name: z.string().min(1),
    systemKey: z.enum(SYSTEM_ROLE_KEYS).nullable(),
  }),
});
export type StaffMembership = z.infer<typeof staffMembershipSchema>;

export const staffSchema = z.strictObject({
  id: z.uuid(),
  fullName: z.string().min(1),
  /** Full number for a `user.manage` reader; null when none. Response side: as stored, never stricter than the DB. */
  phone: z.string().nullable(),
  email: z.string().nullable(),
  status: z.enum(STAFF_STATUSES),
  lastLoginAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  /** Visible memberships only. */
  memberships: z.array(staffMembershipSchema),
  /** Some memberships are outside the reader's scope; their number is not revealed. */
  hasHiddenMemberships: z.boolean(),
});
export type Staff = z.infer<typeof staffSchema>;

export const staffListResponseSchema = z.strictObject({
  items: z.array(staffSchema).max(STAFF_PAGE_LIMIT_MAX),
  nextCursor: cursorSchema.nullable(),
  /** Users matching the same visibility and filters, ignoring the cursor. */
  total: z.int().min(0),
});
export type StaffListResponse = z.infer<typeof staffListResponseSchema>;

/** POST /api/users answer (Cache-Control: no-store): the activation link is shown once. */
export const staffCreateResponseSchema = z.strictObject({
  user: staffSchema,
  activation: credentialLinkResponseSchema,
});
export type StaffCreateResponse = z.infer<typeof staffCreateResponseSchema>;
