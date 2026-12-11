// Roles API contracts (S1-14a; US-TEN-14..18, permissions.md §2-§6; CLAUDE.md invariants 2 and 3):
// the permission catalogue answer and the tenant's role definitions (list, detail, create/clone,
// versioned edit). Request schemas are strict: the tenant comes from the Host and the creator from
// the session, so no field names a tenant, creator, system key or id. Roles are tenant-wide
// definitions (no branch); system roles are read-only. Response schemas are never stricter than
// the DB. Authorization, escalation and assignee checks live in the API, not here.
import { z } from 'zod';
import { PAGE_LIMIT_DEFAULT, PAGE_LIMIT_MAX, pageLimitSchema } from './api-contracts.ts';
import type { ErrorCode } from './errors.ts';
import {
  PERMISSIONS,
  PERMISSION_CATALOGUE,
  auditPermissionGrantSchema,
  customRoleGrantSchema,
  permissionSchema,
  permissionScopeSchema,
} from './permissions.ts';
import type { Permission } from './permissions.ts';
import { displayNameSchema, lowerUuid } from './staff.ts';
import { SYSTEM_ROLE_KEYS } from './system-role-templates.ts';

export const ROLE_NAME_MAX_LENGTH = 120;

/** Business error codes of role management (errors.ts: modules own their codes). */
export const ROLE_ERROR_CODES = {
  /** 403: edit/delete of a system role, or cloning the owner role. */
  SYSTEM_ROLE_IMMUTABLE: 'SYSTEM_ROLE_IMMUTABLE',
  /** 403: the change would give someone a role beyond what the caller holds (anti-escalation). */
  ROLE_ESCALATION: 'ROLE_ESCALATION',
  /** 422: the body is valid but grants a system-only permission (or a stored grant that no longer fits). */
  INVALID_GRANT: 'INVALID_GRANT',
  /** 409 delete: the role is still assigned (any status, any location). */
  ROLE_IN_USE: 'ROLE_IN_USE',
  /** 409 create/rename: the tenant already has a role with this name (case-insensitive). */
  ROLE_NAME_TAKEN: 'ROLE_NAME_TAKEN',
  /** 409 edit: the role changed since the caller read it. */
  VERSION_CONFLICT: 'VERSION_CONFLICT',
} as const satisfies Record<string, ErrorCode>;
export type RoleErrorCode = (typeof ROLE_ERROR_CODES)[keyof typeof ROLE_ERROR_CODES];

/** Same printable rules as staff names (NFKC, trimmed, well-formed, no control/invisible char). */
export const roleNameSchema = displayNameSchema(ROLE_NAME_MAX_LENGTH);

/** Each permission at most once (the DB keys grants by role + permission); bounded by the catalogue. */
const uniqueGrants = <T extends { permission: Permission }>(grant: z.ZodType<T>) =>
  z
    .array(grant)
    .max(PERMISSIONS.length)
    .refine((list) => new Set(list.map((g) => g.permission)).size === list.length);

/** Grants a client may write: valid scope per permission, no system-only permission. */
export const roleGrantsInputSchema = uniqueGrants(customRoleGrantSchema);

/**
 * POST /api/roles body. Without `basedOnRoleId` the role starts from `grants` (required; an empty
 * array is explicit). With it, omitted `grants` copy the source's and supplied `grants` replace
 * them. Owner cannot be cloned (service: 403 SYSTEM_ROLE_IMMUTABLE).
 */
export const roleCreateRequestSchema = z
  .strictObject({
    name: roleNameSchema,
    basedOnRoleId: lowerUuid.optional(),
    grants: roleGrantsInputSchema.optional(),
  })
  .refine((v) => v.basedOnRoleId !== undefined || v.grants !== undefined, {
    message: 'grants are required without basedOnRoleId',
    path: ['grants'],
  });
export type RoleCreateRequest = z.infer<typeof roleCreateRequestSchema>;

/** The role's version as stored (positive 32-bit integer, starts at 1). */
export const roleVersionSchema = z.int().min(1).max(2147483647);

/** PATCH /api/roles/:id body: the `version` last read, plus the fields to change (grants replace). */
export const roleUpdateRequestSchema = z
  .strictObject({
    version: roleVersionSchema,
    name: roleNameSchema.optional(),
    grants: roleGrantsInputSchema.optional(),
  })
  .refine((v) => v.name !== undefined || v.grants !== undefined, {
    message: 'name or grants is required',
    path: ['name'],
  });
export type RoleUpdateRequest = z.infer<typeof roleUpdateRequestSchema>;

/** GET /api/roles query. The cursor is the last role id of the previous page. */
export const roleListQuerySchema = z.strictObject({
  cursor: lowerUuid.optional(),
  limit: pageLimitSchema.default(PAGE_LIMIT_DEFAULT),
});
export type RoleListQuery = z.infer<typeof roleListQuerySchema>;

/** A role definition without grants (list item). Assignees are never part of it. */
const roleSummaryShape = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1),
  /** Set for the five system roles only (read-only). */
  systemKey: z.enum(SYSTEM_ROLE_KEYS).nullable(),
  isSystem: z.boolean(),
  /** Role this one was cloned from; null when none or the source was deleted. */
  basedOnRoleId: z.uuid().nullable(),
  version: roleVersionSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
/** isSystem is derived data: it must agree with systemKey (the DB check roles_is_system_matches_key). */
const systemMatchesKey = (v: { isSystem: boolean; systemKey: string | null }) =>
  v.isSystem === (v.systemKey !== null);
const systemMatchesKeyIssue = {
  message: 'isSystem must equal (systemKey !== null)',
  path: ['isSystem'],
};

export const roleSummarySchema = roleSummaryShape.refine(systemMatchesKey, systemMatchesKeyIssue);
export type RoleSummary = z.infer<typeof roleSummarySchema>;

/** Detail: grants as stored (any catalogue permission and scope, never stricter than the DB). */
export const roleSchema = roleSummaryShape
  .extend({ grants: z.array(auditPermissionGrantSchema).max(PERMISSIONS.length) })
  .refine(systemMatchesKey, systemMatchesKeyIssue);
export type Role = z.infer<typeof roleSchema>;

export const roleListResponseSchema = z.strictObject({
  items: z.array(roleSummarySchema).max(PAGE_LIMIT_MAX),
  nextCursor: lowerUuid.nullable(),
});
export type RoleListResponse = z.infer<typeof roleListResponseSchema>;

/** One catalogue entry for GET /api/permissions; label keys are for the web's i18n messages. */
export const permissionCatalogueEntrySchema = z.strictObject({
  permission: permissionSchema,
  module: z.string().min(1),
  scopes: z.array(permissionScopeSchema).min(1),
  sensitive: z.boolean(),
  systemOnly: z.boolean(),
  phase: z.union([z.literal(1), z.literal(2)]),
  labelKey: z.string().min(1),
  moduleLabelKey: z.string().min(1),
});
export type PermissionCatalogueEntry = z.infer<typeof permissionCatalogueEntrySchema>;

export const permissionCatalogueResponseSchema = z.strictObject({
  items: z.array(permissionCatalogueEntrySchema).max(PERMISSIONS.length),
});
export type PermissionCatalogueResponse = z.infer<typeof permissionCatalogueResponseSchema>;

/** The catalogue answer, derived from PERMISSION_CATALOGUE in its declaration order. */
export const permissionCatalogueResponse = (): PermissionCatalogueResponse => ({
  items: PERMISSIONS.map((permission) => {
    const def = PERMISSION_CATALOGUE[permission];
    return {
      permission,
      module: def.module,
      scopes: [...def.scopes],
      sensitive: def.sensitive,
      systemOnly: def.systemOnly,
      phase: def.phase,
      labelKey: `permission.${permission}`,
      moduleLabelKey: `permission.module.${def.module}`,
    };
  }),
});
