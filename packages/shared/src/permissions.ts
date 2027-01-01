// Permission catalogue (brief §5, docs/plan/permissions.md §1-§3, CLAUDE.md invariants 2-3). DATA
// ONLY: the names the system defines and the scopes each one accepts (permissions.md §3.7), which
// tenants tick and give a scope in their roles. It checks nothing else: the server's guard enforces
// permission and scope, refuses escalation and keeps system-only permissions off custom roles.
// The five system-role templates built from it live in system-role-templates.ts.
import { z } from 'zod';

/** Data scopes, narrowest first: `own < assigned < branch < all` (permissions.md §3 rule 2). */
export const PERMISSION_SCOPES = ['own', 'assigned', 'branch', 'all'] as const;
export const permissionScopeSchema = z.enum(PERMISSION_SCOPES);
export type PermissionScope = z.infer<typeof permissionScopeSchema>;

type Scopes = readonly [PermissionScope, ...PermissionScope[]];

export interface PermissionDefinition {
  /** Business module: the first segment of the name. */
  readonly module: string;
  /** The only scopes this permission accepts, narrowest first (permissions.md §3.7). */
  readonly scopes: Scopes;
  /**
   * Only system roles may hold it (today `channel.connect`); never a custom role (invariant 3,
   * ADR 0003 M9). Implies non-delegable.
   */
  readonly systemOnly: boolean;
  /**
   * Personal or clinical data, or destructive: a separate permission, off by default unless the
   * brief's default role grants it (KTV holds customer.clinical.* `assigned`, owner decision #87).
   */
  readonly sensitive: boolean;
  /** Phase in which the permission ships (the current catalogue has no Phase 2 permissions). */
  readonly phase: 1 | 2;
}

type Flags = Partial<Pick<PermissionDefinition, 'systemOnly' | 'sensitive' | 'phase'>>;
const p = <const S extends Scopes>(module: string, scopes: S, flags: Flags = {}) =>
  Object.freeze({
    module,
    scopes: Object.freeze(scopes),
    systemOnly: false,
    sensitive: false,
    phase: 1,
    ...flags,
  }) as Readonly<Omit<PermissionDefinition, 'scopes'> & { scopes: S }>;
const SENSITIVE = { sensitive: true } as const;

// Scope sets (permissions.md §3.7). `own` only where a record belongs to the user (their
// appointments, shifts, reports); `assigned` only where records are assigned to a user (customers,
// conversations, appointments, treatment sessions); management actions stop at `branch`.
const ALL = ['all'] as const;
const OWN = ['own'] as const;
const BRANCH = ['branch', 'all'] as const;
const ASSIGNED = ['assigned', 'branch', 'all'] as const;
const OWN_BRANCH = ['own', 'branch', 'all'] as const;
const EVERY = PERMISSION_SCOPES;

/** Every permission named in permissions.md §2 (`shift.view` from brief §5, `audit.view` P-02, P-03 (a), Q-24 (a)). */
export const PERMISSION_CATALOGUE = Object.freeze({
  'chat.view': p('chat', ASSIGNED),
  'chat.send': p('chat', ASSIGNED),
  'chat.assign': p('chat', BRANCH),
  /**
   * View only the branch's unassigned queue (customers with no assignee), P-03 (a).
   * Grants no assignment rights; automatic assignment when Sale first replies belongs to S3.
   */
  'chat.queue': p('chat', BRANCH),
  /**
   * Original content of one recalled message (Q-10, 08/11): owner and manager by default; each view
   * audit-logged (message.recalled_viewed). Never part of the message page.
   */
  'chat.recalled.view': p('chat', BRANCH, SENSITIVE),
  /** Answer and place in-app voice calls of a branch (S36-01, Q-108, Q-110). */
  'call.answer': p('call', BRANCH),
  'user.manage': p('user', BRANCH),
  'role.manage': p('role', BRANCH),
  /**
   * Connect, re-scan, remove a Zalo account. System roles only: Owner `all`, Manager `branch`
   * (ADR 0003 M9); list/default edit and shared-account removal need `all`.
   */
  'channel.connect': p('channel', BRANCH, { systemOnly: true }),
  /** See the Zalo connection health of a branch (status, last event, drops), Q-24 (a); never connect, rescan or remove (channel.connect). */
  'channel.view': p('channel', BRANCH),
  'customer.view': p('customer', ASSIGNED),
  'customer.edit': p('customer', ASSIGNED),
  /** Skin/health data: each view is audit-logged and needs the customer's consent (invariant 7). */
  'customer.clinical.view': p('customer', ASSIGNED, SENSITIVE),
  'customer.clinical.note': p('customer', ASSIGNED, SENSITIVE),
  /** Unmasked phone numbers; without it the API returns `09xx xxx 123`. */
  'customer.phone.full': p('customer', ASSIGNED, SENSITIVE),
  /** Import CRM customers from Excel (Q-66 (4a)); grants no messaging or campaign sending rights. */
  'customer.import': p('customer', BRANCH, SENSITIVE),
  'customer.export': p('customer', BRANCH, SENSITIVE),
  /** Issue customer-app codes/QRs at the counter (A4, permissions.md §7.12). */
  'customer.portal_invite': p('customer', ASSIGNED),
  /** Show a counter code's 6 digits again while it is live (S24-03a, permissions.md §7.12); owner and manager only. */
  'customer.portal_code_view': p('customer', ALL, { systemOnly: true, sensitive: true }),
  /** Manage customer treatment packages (A4, permissions.md §7.12). */
  'customer.package': p('customer', ASSIGNED),
  /** Create or cancel a customer's service/package orders (T5, permissions.md §7.14). */
  'customer.order': p('customer', ASSIGNED),
  /** Record or reverse customer payments at the counter (T5, permissions.md §7.14). */
  'customer.payment': p('customer', ASSIGNED),
  /** Void a voucher or otherwise close granted balance (V12, S32-07); off for Sale/KTV. */
  'customer.refund': p('customer', BRANCH, SENSITIVE),
  'conversation.delete': p('conversation', BRANCH, SENSITIVE),
  'appointment.approve': p('appointment', BRANCH),
  'appointment.create': p('appointment', ASSIGNED),
  'appointment.view': p('appointment', EVERY),
  /**
   * Booking configuration (Q-40 (1a), 14/11): services, rooms/beds, opening hours, staff skills,
   * public booking page flag, message templates. Tenant-wide parts (service catalogue, templates,
   * public page flag) need `all`; a branch's own configuration needs a scope covering that branch.
   */
  'booking.settings': p('booking', BRANCH),
  /** Configure the customer app (A4, permissions.md §7.12). */
  'portal.settings': p('portal', BRANCH),
  'shift.manage': p('shift', BRANCH),
  /** See the shift schedule (brief §5: Sale "Xem", Bác sỹ/KTV "Xem / đăng ký"). */
  'shift.view': p('shift', OWN_BRANCH),
  'shift.register': p('shift', OWN),
  'campaign.create': p('campaign', BRANCH),
  'campaign.approve': p('campaign', BRANCH),
  'report.view': p('report', OWN_BRANCH),
  // `inventory.*` is a reserved namespace: each permission is an explicitly named action.
  'inventory.view': p('inventory', BRANCH),
  'inventory.consume': p('inventory', ASSIGNED),
  'inventory.manage': p('inventory', BRANCH),
  /** View lot cost prices (Q-89 lot cost, Q-92; Owner + Manager). Sensitive: cost keys are omitted without it. */
  'inventory.cost_view': p('inventory', BRANCH, SENSITIVE),
  'tenant.settings': p('tenant', ALL),
  'subscription.manage': p('subscription', ALL),
  /**
   * Read the tenant's audit log (owner decision P-02 (a), 24/10): Quản lý may get `branch`. But
   * audit_logs has no branch_id yet: until S1-23 adds branch attribution and the branch filter,
   * the API must treat `audit.view` at `branch` as not grantable.
   */
  'audit.view': p('audit', BRANCH),
} as const satisfies Record<string, PermissionDefinition>);

export type Permission = keyof typeof PERMISSION_CATALOGUE;

/** The scopes permission `P` accepts. */
export type PermissionScopeOf<P extends Permission> =
  (typeof PERMISSION_CATALOGUE)[P]['scopes'][number];

export const PERMISSIONS = Object.freeze(Object.keys(PERMISSION_CATALOGUE)) as readonly [
  Permission,
  ...Permission[],
];

/** Exact catalogue names only: unknown names and wildcards (`inventory.*`) are rejected. */
export const permissionSchema = z.enum(PERMISSIONS);

/** Modules whose future actions are reserved: new names there extend this catalogue only. */
export const RESERVED_PERMISSION_NAMESPACES = ['inventory'] as const;

/** Whether `permission` accepts `scope` (permissions.md §3.7). */
export const isValidPermissionScope = (permission: Permission, scope: PermissionScope): boolean =>
  (PERMISSION_CATALOGUE[permission].scopes as readonly PermissionScope[]).includes(scope);

/**
 * A grant as recorded in an audit snapshot (`role.*` before/after): a known permission and one of
 * the four scopes, WITHOUT the per-permission scope check, so history written before a §3.7 change
 * (or the state being replaced) is still recordable. Never use it to validate a write.
 */
export const auditPermissionGrantSchema = z.strictObject({
  permission: permissionSchema,
  scope: permissionScopeSchema,
});

/**
 * One permission with its scope, as written on a role (create/edit). Rejects a scope the
 * permission does not accept (`tenant.settings` at `branch`, `shift.register` at `all`); it
 * decides nothing else.
 */
export const permissionGrantSchema = auditPermissionGrantSchema.refine(
  (grant) => isValidPermissionScope(grant.permission, grant.scope),
  {
    message: 'Scope is not valid for this permission',
    path: ['scope'],
  },
);
export type PermissionGrant = z.infer<typeof permissionGrantSchema>;

/**
 * A grant on a tenant's custom role (create/edit input): system-only permissions
 * (`channel.connect`) are refused at parse time, since only system roles may hold them (invariant
 * 3, ADR 0003 M9). The server's guard still enforces this and anti-escalation.
 */
export const customRoleGrantSchema = permissionGrantSchema.refine(
  (grant) => !PERMISSION_CATALOGUE[grant.permission].systemOnly,
  { message: 'System-only permission cannot be granted to a custom role', path: ['permission'] },
);
