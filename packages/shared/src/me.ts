// GET /api/me (S1-08i; permissions.md §4, US-TEN-17; CLAUDE.md invariants 2, 3, 7): who the signed-in
// user is, where they work and what they may do, so the web app hides what the API would refuse.
// The API builds it from the verified principal only and parses its answer with meResponseSchema
// (strict: a field not listed here never leaves the server).
//
// Safe profile only: no credential, status or session data; the user's own phone number is masked
// like every phone the API returns without `customer.phone.full` (maskPhone), the email is the
// user's own login identifier. `memberships` are the ELIGIBLE assignments (chain-wide, or at an
// active branch); `branches` the active branches they cover (every active branch when one is
// chain-wide), what the UI branch selector offers. `isOwner` and `permissions` are exactly the
// effective permissions the API enforces (rbac.ts): display only, the API checks every request.
import { z } from 'zod';
import { effectivePermissionsSchema } from './rbac.ts';
import { SYSTEM_ROLE_KEYS } from './system-role-templates.ts';

/** A phone number shown without its middle digits: `09xx xxx 123` (VN numbers in national form). */
export function maskPhone(e164: string): string {
  const national = e164.startsWith('+84') ? `0${e164.slice(3)}` : e164;
  return `${national.slice(0, 2)}xx xxx ${national.slice(-3)}`;
}

/** What maskPhone produces: two leading characters and the last three digits, nothing else. */
const MASKED_PHONE = /^(0[1-9]|\+[1-9])xx xxx [0-9]{3}$/;

const name = z.string().min(1);

export const meBranchSchema = z.strictObject({ id: z.uuid(), name });
export type MeBranch = z.infer<typeof meBranchSchema>;

export const meRoleSchema = z.strictObject({
  id: z.uuid(),
  name,
  /** null for a custom role. */
  systemKey: z.enum(SYSTEM_ROLE_KEYS).nullable(),
});

export const meMembershipSchema = z.strictObject({
  /** null: a chain-wide assignment (every branch). */
  branch: meBranchSchema.nullable(),
  role: meRoleSchema,
});
export type MeMembership = z.infer<typeof meMembershipSchema>;

export const meUserSchema = z.strictObject({
  id: z.uuid(),
  fullName: name,
  email: z.string().nullable(),
  /** maskPhone of the user's own number; null when they have none. */
  phoneMasked: z.string().regex(MASKED_PHONE).nullable(),
});

export const meResponseSchema = z.strictObject({
  user: meUserSchema,
  isOwner: effectivePermissionsSchema.shape.isOwner,
  memberships: z.array(meMembershipSchema),
  branches: z.array(meBranchSchema),
  permissions: effectivePermissionsSchema.shape.permissions,
});
export type MeResponse = z.infer<typeof meResponseSchema>;
