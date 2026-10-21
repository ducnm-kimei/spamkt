// Permission catalogue (brief §5, docs/plan/permissions.md §1-§3, CLAUDE.md invariants 2-3). DATA
// ONLY: the names the system defines, which tenants tick and give a scope in their roles. It holds no
// role templates or default grants, and checks nothing: the server's guard enforces permission and
// scope, refuses escalation and keeps owner-only permissions with the owner role.
import { z } from 'zod';

/** Data scopes, narrowest first: `own < assigned < branch < all` (permissions.md §3 rule 2). */
export const PERMISSION_SCOPES = ['own', 'assigned', 'branch', 'all'] as const;
export const permissionScopeSchema = z.enum(PERMISSION_SCOPES);
export type PermissionScope = z.infer<typeof permissionScopeSchema>;

export interface PermissionDefinition {
  /** Business module: the first segment of the name. */
  readonly module: string;
  /**
   * Only the "Chủ sở hữu" role holds it; it cannot be granted to any other role (invariant 3).
   * Implies non-delegable.
   */
  readonly ownerOnly: boolean;
  /**
   * Personal or clinical data, or destructive: a separate permission, off by default unless the
   * brief's default role grants it (pending owner decision for customer.clinical.*).
   */
  readonly sensitive: boolean;
  /** Phase in which the module ships (inventory is Phase 2, enabled per plan). */
  readonly phase: 1 | 2;
}

const p = (module: string, flags: Partial<Omit<PermissionDefinition, 'module'>> = {}) =>
  Object.freeze({ module, ownerOnly: false, sensitive: false, phase: 1, ...flags } as const);
const SENSITIVE = { sensitive: true } as const;

/** Every permission named in permissions.md §2, plus `shift.view` from brief §5. */
export const PERMISSION_CATALOGUE = Object.freeze({
  'chat.view': p('chat'),
  'chat.send': p('chat'),
  'chat.assign': p('chat'),
  'user.manage': p('user'),
  'role.manage': p('role'),
  /** Connect, re-scan the QR code of, or remove a Zalo account. */
  'channel.connect': p('channel', { ownerOnly: true }),
  'customer.view': p('customer'),
  'customer.edit': p('customer'),
  /** Skin/health data: each view is audit-logged and needs the customer's consent (invariant 7). */
  'customer.clinical.view': p('customer', SENSITIVE),
  'customer.clinical.note': p('customer', SENSITIVE),
  /** Unmasked phone numbers; without it the API returns `09xx xxx 123`. */
  'customer.phone.full': p('customer', SENSITIVE),
  'customer.export': p('customer', SENSITIVE),
  'conversation.delete': p('conversation', SENSITIVE),
  'appointment.approve': p('appointment'),
  'appointment.create': p('appointment'),
  'appointment.view': p('appointment'),
  'shift.manage': p('shift'),
  /** See the shift schedule (brief §5: Sale "Xem", Bác sỹ/KTV "Xem / đăng ký"). */
  'shift.view': p('shift'),
  'shift.register': p('shift'),
  'campaign.create': p('campaign'),
  'campaign.approve': p('campaign'),
  'report.view': p('report'),
  // `inventory.*` is a reserved namespace, never a grant: only the actions permissions.md names.
  'inventory.view': p('inventory', { phase: 2 }),
  'inventory.consume': p('inventory', { phase: 2 }),
  'tenant.settings': p('tenant'),
  'subscription.manage': p('subscription'),
} as const satisfies Record<string, PermissionDefinition>);

export type Permission = keyof typeof PERMISSION_CATALOGUE;

export const PERMISSIONS = Object.freeze(Object.keys(PERMISSION_CATALOGUE)) as readonly [
  Permission,
  ...Permission[],
];

/** Exact catalogue names only: unknown names and wildcards (`inventory.*`) are rejected. */
export const permissionSchema = z.enum(PERMISSIONS);

/** Modules whose future actions are reserved: new names there extend this catalogue only. */
export const RESERVED_PERMISSION_NAMESPACES = ['inventory'] as const;

/** One permission with its scope, as stored on a role. A shape only: it decides nothing. */
export const permissionGrantSchema = z.strictObject({
  permission: permissionSchema,
  scope: permissionScopeSchema,
});
export type PermissionGrant = z.infer<typeof permissionGrantSchema>;

/**
 * A grant on a tenant's custom role (create/edit input): owner-only permissions (`channel.connect`)
 * are refused at parse time, since they can never be granted to another role (invariant 3). The
 * server's guard still enforces this and anti-escalation.
 */
export const customRoleGrantSchema = permissionGrantSchema.refine(
  (grant) => !PERMISSION_CATALOGUE[grant.permission].ownerOnly,
  { message: 'Owner-only permission cannot be granted to a custom role', path: ['permission'] },
);
