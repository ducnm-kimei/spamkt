// The reviewed database safety contract (CLAUDE.md invariants 1, 3 and 8): runtime roles, the
// exact privileges each may hold, and the reasoned exception lists. One source for the catalog
// validator (db-catalog-validator.ts), its live test (test/db/rls-safety.test.ts), the rollback
// fixtures (db-catalog-fixtures.ts) and the migration test. No Vitest import: the fixtures run it
// under plain Node (type stripping), so imports here carry their .ts extension.

export type Names = Readonly<Record<string, string>>;

export const APP_ROLE = 'spa_app';
export const RELAY_ROLE = 'spa_relay';
/** Super Admin (S1-03, CLAUDE.md invariant 1 exception 3): provisioned by 010-roles.sh. */
export const PLATFORM_ROLE = 'spa_platform';

/** Login roles the application runs as: every check applies to each one present. */
export const RUNTIME_ROLES: readonly { name: string; required: boolean }[] = [
  { name: APP_ROLE, required: true },
  { name: RELAY_ROLE, required: true },
  { name: PLATFORM_ROLE, required: true },
];

export const ALL_PRIVILEGES = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
] as const;
export type Privilege = (typeof ALL_PRIVILEGES)[number];
/** Privileges PostgreSQL can grant per column. */
export const COLUMN_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] as const;
export type ColumnPrivilege = (typeof COLUMN_PRIVILEGES)[number];
/** Never granted to a runtime role: TRUNCATE bypasses RLS; REFERENCES and TRIGGER are DDL-ish. */
export const FORBIDDEN_PRIVILEGES: ReadonlySet<string> = new Set([
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
]);
export const COMMANDS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const;
export type Command = (typeof COMMANDS)[number];

/** What one role may hold on one relation: table-level privileges, and per-column ones. */
export interface TableContract {
  table?: readonly Privilege[];
  columns?: Readonly<Partial<Record<ColumnPrivilege, readonly string[]>>>;
}
/** role -> `schema.table` -> privileges. Deny by default: anything else held is a violation. */
export type PrivilegeContract = Readonly<Record<string, Readonly<Record<string, TableContract>>>>;

const CRUD: readonly Privilege[] = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];
// Rewrap only (owner decisions 20/10 on #39 and 1(a) on #79): no DELETE, no key identity change.
const rewrap = (wrapped: string) => ['master_key_kcv', 'master_key_version', 'updated_at', wrapped];

/**
 * Effective privileges (direct, through PUBLIC or a membership) of each runtime role, exactly:
 * an extra privilege, a table-wide grant where only columns are allowed, a grant option, or a
 * listed privilege that is missing all fail. Partitions inherit nothing: access goes through the
 * partitioned parent.
 */
export const PRIVILEGE_CONTRACT: PrivilegeContract = {
  [APP_ROLE]: {
    // No INSERT or DELETE (S1-03g, migration 0009): tenants are created only by provision_tenant (spa_platform INSERT revoked in 0027).
    // UPDATE of the profile/configuration columns only (S1-04b, migration 0011): never slug,
    // status, id, tenant_id or created_at.
    'public.tenants': {
      table: ['SELECT'],
      columns: { UPDATE: ['name', 'settings', 'updated_at'] },
    },
    'public.branches': { table: CRUD },
    // Global plan catalog (S1-04c, migration 0012): read only.
    'public.plans': { table: ['SELECT'] },
    // The usage counters only (S1-04d, migration 0013): no plan, quota, date or updated_at.
    'public.subscriptions': {
      table: ['SELECT'],
      columns: { UPDATE: ['used_branches', 'used_users'] },
    },
    // Staff profiles (S1-05a, migration 0014): profile, status and login metadata only; never id,
    // tenant_id or created_at; no DELETE (disabled, not removed). No credential column here.
    'public.users': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'disabled_at',
          'email',
          'full_name',
          'last_login_at',
          'phone_e164',
          'status',
          'updated_at',
        ],
      },
    },
    // Password hash and lockout state (S1-05a, migration 0014): no key change, no DELETE;
    // password_changed_at is set by a trigger only.
    'public.user_credentials': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: ['failed_count', 'locked_until', 'lockout_level', 'password_hash', 'updated_at'],
      },
    },
    // Roles and their grants (S1-05b, migration 0015): rename / version a role, change a grant's
    // scope; never a key, the system key, the creator or the clone source. Owner rows are further
    // protected by triggers.
    'public.roles': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: { UPDATE: ['name', 'updated_at', 'version'] },
    },
    'public.role_permissions': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: { UPDATE: ['scope', 'updated_at'] },
    },
    // Role assignments (S1-05c, migration 0016): change an assignment's role only; a branch move
    // is a delete plus an insert. Owner chain-wide only (trigger).
    'public.user_branch_roles': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: { UPDATE: ['role_id', 'updated_at'] },
    },
    // Durable RBAC revision (S1-08c, migration 0021): what the SECURITY INVOKER bump and
    // lockRbacRevision need: insert the tenant's row, touch updated_at. The revision column is
    // never writable (a trigger assigns nextval on every write); no DELETE (trigger refuses it).
    'public.rbac_revisions': {
      table: ['SELECT'],
      columns: { INSERT: ['tenant_id'], UPDATE: ['updated_at'] },
    },
    // Login sessions (S1-06a, migration 0017): activity, idle expiry and revocation only (final
    // once set, trigger); never the user, the absolute expiry, the device label or the OTP marker.
    // DELETE takes the session's refresh tokens with it (cascade).
    'public.user_sessions': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: {
        UPDATE: [
          'idle_expires_at',
          'last_ip',
          'last_seen_at',
          'revoke_reason',
          'revoked_at',
          'updated_at',
        ],
      },
    },
    // Refresh-token digests (S1-06a, migration 0017): mark used (final, trigger), delete expired.
    'public.refresh_tokens': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: { UPDATE: ['updated_at', 'used_at'] },
    },
    // One-time credential links (S1-06b, migration 0018): INSERT without consumed_at, created_at
    // or updated_at (born live, lifetime CHECK from the real creation time); consume only (kept
    // once, trigger); DELETE of expired or consumed rows only (trigger).
    'public.user_credential_tokens': {
      table: ['SELECT', 'DELETE'],
      columns: {
        INSERT: ['created_by', 'expires_at', 'id', 'purpose', 'tenant_id', 'token_hash', 'user_id'],
        UPDATE: ['consumed_at', 'updated_at'],
      },
    },
    // Dormant OTP challenges (S1-06b, migration 0018, Q-05 (d)): INSERT without consumed_at,
    // created_at or updated_at; resend, count, consume; never the user, the draft binding or the
    // channel. Counters and expiry never go down (trigger).
    'public.otp_challenges': {
      table: ['SELECT', 'DELETE'],
      columns: {
        INSERT: [
          'attempts',
          'channel',
          'code_hash',
          'expires_at',
          'id',
          'resend_count',
          'session_draft_id',
          'tenant_id',
          'user_id',
        ],
        UPDATE: [
          'attempts',
          'code_hash',
          'consumed_at',
          'expires_at',
          'resend_count',
          'updated_at',
        ],
      },
    },
    'public.tenant_encryption_keys': {
      table: ['SELECT', 'INSERT'],
      columns: { UPDATE: rewrap('wrapped_dek_enc') },
    },
    'public.tenant_index_keys': {
      table: ['SELECT', 'INSERT'],
      columns: { UPDATE: rewrap('wrapped_index_key_enc') },
    },
    // Append-only and server-stamped (S0-07a): no created_at, updated_at or published_at.
    'public.outbox_events': {
      table: ['SELECT'],
      columns: { INSERT: ['event_type', 'id', 'payload', 'payload_version', 'tenant_id'] },
    },
    'public.audit_logs': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'action',
          'actor_id',
          'actor_kind',
          'after',
          'before',
          'device',
          'id',
          'ip',
          'object_id',
          'object_type',
          'outbox_event_id',
          'request_id',
          'tenant_id',
        ],
      },
    },
  },
  // The outbox relay (S0-08, CLAUDE.md invariant 1 exception 1).
  [RELAY_ROLE]: {
    'public.outbox_events': { table: ['SELECT'], columns: { UPDATE: ['published_at'] } },
  },
  // Tenant bootstrap only (S1-03b, migration 0008): INSERT under the ordinary tenant policy (no
  // SELECT, so no RETURNING), and the routing directory. Temporary INSERT until provision_tenant
  // (S1-16). UPDATE of name, status (suspension) and updated_at, still under the tenant policy
  // (S1-04b, migration 0011). Nothing on branches, keys, audit or outbox, nor on users,
  // user_credentials, roles, role_permissions or user_branch_roles (S1-05a-c, erd.md §2: written at tenant creation
  // only through provision_tenant, S1-16), nor on user_sessions, refresh_tokens (S1-06a), user_credential_tokens or otp_challenges (S1-06b).
  [PLATFORM_ROLE]: {
    // Plus the tenant directory (S1-06c, migration 0019; widened in S1-16b, migration 0023): SELECT
    // of the list/detail columns only (never tenant_id or settings), every tenant
    // (platform_directory, POLICY_EXCEPTIONS), for the Super Admin tenant list.
    'public.tenants': {
      columns: {
        SELECT: ['created_at', 'id', 'name', 'slug', 'status', 'updated_at'],
        UPDATE: ['name', 'status', 'updated_at'],
      },
    },
    'public.tenant_domains': { table: ['SELECT', 'INSERT', 'DELETE'] },
    // The global plan catalog (S1-04c, migration 0012): Super Admin manages it.
    'public.plans': { table: CRUD },
    // INSERT/UPDATE under the tenant policy, no DELETE, no counter writes (S1-04d, migration
    // 0013). SELECT of every column across tenants (S1-16b, migration 0023, platform_directory).
    'public.subscriptions': {
      table: ['INSERT'],
      columns: {
        SELECT: [
          'branch_quota',
          'created_at',
          'ends_at',
          'id',
          'plan_id',
          'starts_at',
          'tenant_id',
          'updated_at',
          'used_branches',
          'used_users',
          'user_quota',
        ],
        UPDATE: ['branch_quota', 'ends_at', 'plan_id', 'starts_at', 'updated_at', 'user_quota'],
      },
    },
    // Super Admin accounts (S1-15a, migration 0020): no DELETE (disabled, not removed), never id,
    // email or created_at.
    'public.platform_admins': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'failed_count',
          'full_name',
          'last_login_at',
          'last_totp_step',
          'locked_until',
          'lockout_level',
          'password_hash',
          'status',
          'totp_secret_enc',
          'updated_at',
        ],
      },
    },
    // Append-only and server-stamped (S1-15a, migration 0020; trigger for every role).
    'public.platform_audit_logs': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'action',
          'admin_id',
          'after',
          'before',
          'id',
          'ip',
          'request_id',
          'target_tenant_id',
        ],
      },
    },
    // As spa_app on user_sessions / refresh_tokens (S1-15a, migration 0020).
    'public.platform_sessions': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: {
        UPDATE: [
          'idle_expires_at',
          'last_ip',
          'last_seen_at',
          'revoke_reason',
          'revoked_at',
          'updated_at',
        ],
      },
    },
    'public.platform_refresh_tokens': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: { UPDATE: ['updated_at', 'used_at'] },
    },
  },
};

/** Sequences a runtime role or PUBLIC may use: `schema.sequence` -> `role-PRIVILEGE` list. */
export const SEQUENCE_CONTRACT: Readonly<Record<string, readonly string[]>> = {
  // S1-08c (migration 0021): the RBAC revision source. nextval from the invoker revision trigger;
  // USAGE allows nextval / currval, never setval.
  'public.rbac_revision_seq': ['spa_app-USAGE'],
};

/**
 * Tables WITH a tenant_id column that are exempt from the tenant RLS rules (ENABLE, FORCE, policy):
 * exact `schema.table` → reason. Never exempts ownership, privilege, role or view rules, nor the
 * tenant_id type rules. An exempt table must grant NOTHING to any role but its owner (spa_app,
 * spa_relay, PUBLIC or any other grantee, table or column level; #104), except the table-level
 * privileges PRIVILEGE_CONTRACT lists for spa_platform on it (tenant_domains, S1-03; a contract
 * entry for any other role on an exempt table is itself an error). spa_app's access is through a
 * reviewed DEFINER_FUNCTIONS entry only. An entry whose table has ENABLE + FORCE RLS is unneeded.
 */
export const RLS_EXEMPT: Names = {
  // S0-09a, owner decision 22/10 (option a), CLAUDE.md invariant 1. spa_app holds no privilege on
  // it (so it is not in GLOBAL_TABLES either): its only access is public.lookup_tenant(text).
  // spa_platform manages it directly (SELECT, INSERT, DELETE: PRIVILEGE_CONTRACT, migration 0008).
  'public.tenant_domains':
    'Global Host → tenant routing (hostname → tenant_id only), read before any tenant context exists',
};

/**
 * Relations WITHOUT a tenant_id column that a runtime role may access at all: exact
 * `schema.table` → reason. A business table that forgot tenant_id is not listed here, so it fails;
 * an entry no runtime role can access is unused. drizzle.__drizzle_migrations is
 * migrator bookkeeping that no runtime role can access, so it needs no entry.
 */
export const GLOBAL_TABLES: Names = {
  // S1-04c, migration 0012, erd.md §2-§3. spa_app SELECT, spa_platform CRUD.
  'public.plans':
    'System-wide plan catalog (code, name, quotas, features, price note): no tenant or personal data; every tenant may read every plan',
  // S1-15a, migration 0020, erd.md §5 (CLAUDE.md invariant 1 exception 3). spa_platform only; no
  // tenant data: they belong to the operator, not to a tenant.
  'public.platform_admins':
    'Super Admin accounts (operator staff, not tenant users): credentials and lockout state, spa_platform only',
  'public.platform_audit_logs':
    'Append-only audit of Super Admin actions without a tenant context (login, logout, resets), spa_platform only',
  'public.platform_sessions': 'Super Admin login sessions, spa_platform only',
  'public.platform_refresh_tokens':
    'Super Admin refresh-token digests (rotation and reuse detection), spa_platform only',
};

/**
 * SECURITY DEFINER functions in non-system schemas that a runtime role may EXECUTE, or that a
 * trigger fires on a relation a runtime role can write, directly, through partition routing or
 * through an ON DELETE / ON UPDATE action: exact `schema.name(type, type)` → reason (argument
 * TYPES only, identifiers quoted only when needed). A listed function owned by a superuser or
 * BYPASSRLS role still fails.
 */
export const DEFINER_FUNCTIONS: Names = {
  // S0-09a (migration 0007): owner spa_migrator, search_path pg_catalog, static exact equality on
  // the canonical hostname, returns only the tenant UUID or NULL; hardening asserted in
  // test/db/tenant-domains.test.sql and test/db/tenant-resolution.test.ts.
  'public.lookup_tenant(text)':
    'Host → tenant UUID routing over tenant_domains only; reads no tenant business table',
  // S1-16c (migration 0024, CLAUDE.md invariant 1 exception 3, Q-17 (a)): EXECUTE for spa_platform
  // only. Closed 7-action catalogue with exact bounded before/after shapes; inserts exactly one
  // outbox_events, one audit_logs (actor 'platform') and one platform_audit_logs row for an
  // EXISTING tenant, reads only tenants and platform_admins; asserted in
  // test/db/platform-tenant-audit.test.sql and platform-tenant-audit.test.ts.
  'public.platform_record_tenant_audit(uuid, uuid, text, uuid, jsonb, jsonb, inet, uuid)':
    'Platform tenant audit: writes the audit_logs row, its outbox event and platform_audit_logs in the caller transaction for a closed action list',
  // S1-16d (migration 0025, CLAUDE.md invariant 1 exception 3, Q-14 (a), Q-17 (a)): EXECUTE for
  // spa_platform only. Creates a NEW tenant atomically in the caller transaction (tenant, default
  // domain, subscription, wrapped keys, the five system roles, first branch, invited owner,
  // activation digest, creation audit) and refuses an existing id or slug; asserted in
  // test/db/platform-provisioning.test.sql and platform-provisioning.test.ts.
  'public.provision_tenant(uuid, text, text, text, uuid, integer, integer, integer, text, bytea, text, bytea, text, uuid, text, uuid, text, text, text, bytea, uuid, inet, uuid)':
    'Atomic provisioning of a new tenant (tenant, domain, subscription, wrapped keys, system roles, first branch, invited owner, activation digest, creation audit); never touches an existing tenant',
  // S1-16j (migration 0028, CLAUDE.md invariant 1 exception 3, Q-14 (a), Q-17 (a), Q-19 (a)): EXECUTE
  // for spa_platform only; each runs inside withPlatformTenant(<target>) (any other context fails
  // 42501), changes exactly the state its name says for that one tenant and writes the audit in both
  // places in the same transaction; asserted in test/db/platform-lifecycle.test.sql and
  // platform-lifecycle.test.ts.
  'public.platform_suspend_tenant(uuid, uuid, inet, uuid)':
    'Suspends one tenant (status, session cutoff) with its audit and tenant.suspended outbox event',
  'public.platform_reactivate_tenant(uuid, uuid, inet, uuid)':
    'Reactivates one suspended tenant; the session cutoff is kept; audit and tenant.reactivated outbox event',
  'public.platform_change_subscription(uuid, uuid, uuid, integer, integer, inet, uuid)':
    'Changes the plan and quotas of one tenant subscription (below usage allowed, warned by the app) with its audit',
  'public.platform_add_tenant_domain(uuid, uuid, text, inet, uuid)':
    'Adds a custom hostname to one tenant (taken and root-domain names refused) with audit and tenant_domains.changed event',
  'public.platform_remove_tenant_domain(uuid, uuid, text, inet, uuid)':
    'Removes a non-default hostname the tenant holds, with audit and tenant_domains.changed event',
  'public.platform_reissue_owner_activation(uuid, uuid, bytea, inet, uuid)':
    'Reissues the activation link (digest only) of the original owner while still invited, with its audit',
};

/**
 * Permissive policies on tenant tables that apply to a runtime role WITHOUT the tenant predicate:
 * exact `schema.table.policy` → reason. Every other permissive policy that applies to spa_app,
 * spa_relay or spa_platform must use TENANT_SHAPE. A listed policy still counts as covering its
 * commands for the roles it applies to; an entry whose policy is gone is stale.
 */
export const POLICY_EXCEPTIONS: Names = {
  // S0-08 (migration 0006, CLAUDE.md invariant 1 exception 1): the relay reads pending events of
  // every tenant and only marks published_at; asserted in test/db/outbox-relay.test.ts.
  'public.outbox_events.relay_read': 'Outbox relay: reads recent or pending events of all tenants',
  'public.outbox_events.relay_mark_published':
    'Outbox relay: sets published_at once, bounded by created_at and now()',
  // S1-06c (migration 0019, CLAUDE.md invariant 1 exception 3, Q-14 (a)): spa_platform lists tenants
  // for the Super Admin tenant list (S1-16); its column grant limits what is readable (S1-16b,
  // migration 0023); asserted in test/db/platform.test.ts.
  'public.tenants.platform_directory':
    'Tenant directory: spa_platform reads list/detail columns of every tenant (column grant, no settings)',
  'public.subscriptions.platform_directory':
    'Subscription directory: spa_platform reads every tenant subscription (plan, quotas, counters) for the Super Admin',
};

export interface Lists {
  exempt: Names;
  globals: Names;
  definers: Names;
  policies: Names;
}
export const SHIPPED: Lists = {
  exempt: RLS_EXEMPT,
  globals: GLOBAL_TABLES,
  definers: DEFINER_FUNCTIONS,
  policies: POLICY_EXCEPTIONS,
};

/** Validator options of every shipped check: the live test, the fixture baseline, the gate. */
export const SHIPPED_OPTIONS = {
  lists: SHIPPED,
  contract: PRIVILEGE_CONTRACT,
  sequences: SEQUENCE_CONTRACT,
};

// The tenant predicate as pg_get_expr deparses it, tolerant only of cosmetic differences: parens,
// an optional pg_catalog. qualifier, an optional ::text on the literal, operand order. Anything
// else fails: `... OR true`, `IS NOT NULL`, another setting or column, evil.current_setting, and
// the missing_ok form (it returns NULL, an empty result instead of an error, which invariant 1
// forbids).
const SETTING = String.raw`\(*(?:pg_catalog\.)?current_setting\('app\.tenant_id'(?:::text)?\)\)*::uuid`;
export const TENANT_SHAPE = new RegExp(
  String.raw`^\(*(?:tenant_id = ${SETTING}|${SETTING} = tenant_id)\)*$`,
);
export const normalizeExpression = (expr: string) => expr.replace(/\s+/g, ' ').trim();
