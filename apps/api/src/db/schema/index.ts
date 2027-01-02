// Drizzle schema. Every business table (CLAUDE.md invariant 1, tenant-data skill):
//   - UUID v7 primary key, generated in the app (PostgreSQL 16 has no uuidv7());
//   - tenant_id uuid NOT NULL, unique (tenant_id, id), tenant-leading composite foreign keys;
//   - created_at / updated_at timestamptz (UTC).
//   - RLS enabled with the tenant_isolation policy (below), so drizzle-kit's snapshot matches the
//     database. FORCE RLS and the GRANTs to spa_app are not expressible here: they are added by
//     hand to the generated migration SQL, in the same file as CREATE TABLE.
//   - A foreign key to any FORCE RLS table (tenants, branches, ...) must be declared inside CREATE
//     TABLE in the migration SQL, never as ALTER TABLE ... ADD CONSTRAINT (which drizzle-kit emits:
//     move it by hand, same name). Adding a FK to an existing table makes PostgreSQL validate it
//     with a query on the referenced table, whose FORCE RLS policy fails without tenant context
//     (42704). test/db/migration.test.ts enforces this for every migration file, DO blocks
//     included (0000 is grandfathered). Owner decision 20/10 on #39.
//
// updated_at: set by the database on INSERT, and by Drizzle's $onUpdate on every UPDATE built with
// Drizzle. Raw SQL updates must set it themselves; there is no trigger.
import { sql } from 'drizzle-orm';
import {
  APPOINTMENT_SOURCES,
  DEFAULT_MEDIA_MAX_BYTES,
  MESSAGE_ORIGINS,
  sendErrorCodeSchema,
  CHANNEL_KINDS,
  SESSION_STATES,
  threadTypeSchema,
  OTP_CHALLENGE_MAX_LIFETIME_MINUTES,
  OTP_MAX_ATTEMPTS,
  OTP_MAX_RESENDS,
  CUSTOMER_ORDER_STATUSES,
  CUSTOMER_ORDER_ITEM_KINDS,
  CUSTOMER_GRANT_CLOSE_REASONS,
  CUSTOMER_GRANT_SOURCES,
  CUSTOMER_LEDGER_KINDS,
  CUSTOMER_LEDGER_METHODS,
  CUSTOMER_MATCH_FIELDS,
  CUSTOMER_MATCH_KINDS,
  SEGMENT_UPLOAD_LOOKUP_STATUSES,
  CUSTOMER_MATCH_OUTCOMES,
  CUSTOMER_MATCH_REASONS,
  CUSTOMER_MATCH_WARNINGS,
  CALL_DIRECTIONS,
  CALL_OPEN_STATUSES,
  CALL_STATUSES,
} from '@spamkt/shared';
import {
  bigint,
  boolean,
  check,
  customType,
  date,
  foreignKey,
  index,
  inet,
  integer,
  jsonb,
  numeric,
  pgPolicy,
  pgTable,
  primaryKey,
  smallint,
  text,
  time,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
  type PgTableExtraConfigValue,
} from 'drizzle-orm/pg-core';
import { v7 as uuidv7 } from 'uuid';

const id = () =>
  uuid('id')
    .primaryKey()
    .$defaultFn(() => uuidv7());

// Rows of the tenant set by withTenant (set_config('app.tenant_id', <id>, true)). No missing_ok and
// no NULL fallback: a query without tenant context fails instead of returning nothing. Applies to
// every role (PUBLIC) by default; with FORCE in the migration, to the owner spa_migrator too.
// outbox_events narrows it to spa_app and spa_migrator (migration 0006): see relayPolicies; tenants
// too (migration 0019): see platformTenantPolicies, which reuse the same predicate.
const OWN_TENANT = sql`tenant_id = current_setting('app.tenant_id')::uuid`;
const tenantIsolation = (to: 'public' | ('spa_app' | 'spa_migrator')[] = 'public') =>
  pgPolicy('tenant_isolation', {
    as: 'permissive',
    for: 'all',
    to,
    using: OWN_TENANT,
    withCheck: OWN_TENANT,
  });

// The one documented exception to withTenant (CLAUDE.md invariant 1, tenant-data skill,
// architecture §4): spa_relay reads pending outbox events of every tenant and marks them published,
// nothing else (migration 0006). Its grants are SELECT and UPDATE (published_at) on outbox_events
// only. These policies apply to spa_relay alone, and the tenant policy no longer applies to it: a
// PUBLIC tenant expression would fail without app.tenant_id (42704) even when OR-ed with `true`.
const relayPolicies = () => [
  // Pending rows, plus rows published in the last day (enough for UPDATE ... RETURNING and for
  // checking a mark); older published history stays out of the relay's sight.
  pgPolicy('relay_read', {
    as: 'permissive',
    for: 'select',
    to: 'spa_relay',
    using: sql`published_at IS NULL OR published_at > now() - interval '1 day'`,
  }),
  // Only a pending row may be updated, and only into a published one with a plausible timestamp:
  // not before the event was written, at most a minute ahead of the server clock (no -infinity, no
  // far future). No un-publish, no re-mark.
  pgPolicy('relay_mark_published', {
    as: 'permissive',
    for: 'update',
    to: 'spa_relay',
    using: sql`published_at IS NULL`,
    withCheck: sql`published_at IS NOT NULL AND published_at >= created_at AND published_at <= now() + interval '1 minute'`,
  }),
];

// The SQL list `'a', 'b', ...` of fixed enum values, for status CHECKs (values are code constants,
// never input).
const inList = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(', '));

const timestamps = () => ({
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

// Tenant slug (S1-04b, erd.md §3): 3-40 characters in total (within one 63-character DNS label),
// lower-case ASCII letters and digits, single inner hyphens. The pattern alone would allow up to 79
// characters with hyphens, hence the separate length bound. Globally unique; it names the default
// subdomain <slug>.<TENANT_ROOT_DOMAIN>. No default: every INSERT names it (23502 otherwise).
// Reserved names (admin, ...) are refused by provisioning (S1-16), not by this CHECK.
export const TENANT_SLUG = String.raw`^[a-z0-9](-?[a-z0-9]){2,39}$`;
export const TENANT_SLUG_MAX_LENGTH = 40;
export const TENANT_STATUSES = ['active', 'suspended'] as const;

// A tenant (spa brand) is its own tenant-scoped root: tenant_id always equals id, so the same RLS
// policy as every other table applies. Rows carry the same value in both. No
// runtime role inserts tenants (spa_platform's INSERT was revoked in migration 0027, S1-16i): the
// row is created by provision_tenant, or by spa_migrator in test fixtures (bare-tenant-fixture.ts).
// Writes by column (migration 0011): spa_app UPDATEs name, settings, updated_at only; spa_platform
// UPDATEs name, status, updated_at only. Nobody at runtime changes id, tenant_id, slug
// or created_at. settings is a JSON object, validated by zod at the API boundary (S1-12).
// Tenant directory (S1-06c, migration 0019; CLAUDE.md invariant 1 exception 3, Q-14 (a)):
// spa_platform also SELECTs id, slug, name, status, created_at and updated_at of every tenant
// (platform_directory, USING true; S1-16b, migration 0023 widened the column grant from id only),
// for the Super Admin tenant list (S1-16, api only); never settings or tenant_id. USING true holds inside
// withPlatformTenant(A) too: there it still reads the directory columns of every tenant (the
// exception's "cross-tenant SELECT on tenants only"), while its writes reach tenant A only. Restricting the
// directory to the tenant-free case would also hide tenant A from A's own UPDATE ... WHERE (an
// UPDATE that reads a column needs a passing SELECT policy), silently matching nothing. The tenant
// policy applies to spa_app and spa_migrator only (a PUBLIC tenant expression would fail without
// app.tenant_id even when OR-ed with the directory policy, see relayPolicies). spa_platform has no
// INSERT or UPDATE on tenants or subscriptions since S1-16n2 (migration 0029): every write goes
// through the approved SECURITY DEFINER functions (owner spa_migrator, tenant_isolation policy), so
// the former platform_insert / platform_update policies are gone.
const platformTenantPolicies = () => {
  return [
    pgPolicy('platform_directory', {
      as: 'permissive',
      for: 'select',
      to: 'spa_platform',
      using: sql`true`,
    }),
  ];
};
export const tenants = pgTable(
  'tenants',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    status: text('status', { enum: TENANT_STATUSES }).notNull().default('active'),
    settings: jsonb('settings').notNull().default({}),
    // Tenant session cutoff (S1-16j, migration 0028; Q-19 (a)): set by the suspension (trigger
    // tenants_session_cutoff), never lowered or cleared, kept on reactivation. A session or access
    // token issued before it is void forever. spa_app reads it (auth); nobody writes it directly.
    sessionCutoffAt: timestamp('session_cutoff_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    check('tenants_tenant_id_is_id', sql`${t.tenantId} = ${t.id}`),
    check(
      'tenants_slug_format',
      sql`char_length(${t.slug}) BETWEEN 3 AND ${sql.raw(String(TENANT_SLUG_MAX_LENGTH))} AND ${t.slug} ~ ${sql.raw(`'${TENANT_SLUG}'`)}`,
    ),
    check('tenants_status', sql`${t.status} IN (${inList(TENANT_STATUSES)})`),
    check('tenants_settings_object', sql`jsonb_typeof(${t.settings}) = 'object'`),
    unique('tenants_tenant_id_id_key').on(t.tenantId, t.id),
    unique('tenants_slug_key').on(t.slug),
    tenantIsolation(['spa_app', 'spa_migrator']),
    ...platformTenantPolicies(),
  ],
).enableRLS();

// Lifecycle of a branch (S1-04a, erd.md §3): never hard-deleted (later business data references it),
// only archived; archived_at is set exactly when archived.
export const BRANCH_STATUSES = ['active', 'archived'] as const;
// phone_e164: the branch's own contact number (not customer data), E.164 (+, 7-15 digits).
export const E164_PHONE = String.raw`^\+[1-9][0-9]{6,14}$`;

// A branch (spa location) belongs to exactly one tenant, through the tenant-leading composite key.
// Names are unique per tenant case-insensitively among active branches only: an archived branch
// frees its name, and reactivating it into a taken name fails (23505).
export const branches = pgTable(
  'branches',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    name: text('name').notNull(),
    address: text('address'),
    phoneE164: text('phone_e164'),
    status: text('status', { enum: BRANCH_STATUSES }).notNull().default('active'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    check('branches_status', sql`${t.status} IN (${inList(BRANCH_STATUSES)})`),
    check(
      'branches_archived_at_matches_status',
      sql`(${t.status} = 'archived') = (${t.archivedAt} IS NOT NULL)`,
    ),
    check('branches_phone_e164_format', sql`${t.phoneE164} ~ ${sql.raw(`'${E164_PHONE}'`)}`),
    unique('branches_tenant_id_id_key').on(t.tenantId, t.id),
    uniqueIndex('branches_tenant_id_active_name_key')
      .on(t.tenantId, sql`lower(${t.name})`)
      .where(sql`${t.status} = 'active'`),
    foreignKey({
      name: 'branches_tenant_fk',
      columns: [t.tenantId, t.tenantId],
      foreignColumns: [tenants.tenantId, tenants.id] as [AnyPgColumn, AnyPgColumn],
    }),
    tenantIsolation(),
  ],
).enableRLS();

// Canonical hostname of tenant_domains (S0-09): lower-case ASCII (IDN as punycode), LDH labels of
// 1-63 characters without a leading or trailing hyphen, at least two labels, no trailing dot, no
// port, last label not all digits (no IPv4 literal), at most 253 characters. The same pattern
// bounds lookupTenantByHost (platform/db) before any database access; S0-09b normalizes raw Host
// into this form. The CHECK makes a non-canonical spelling impossible to store, so the exact
// equality of lookup_tenant() can never match a case or whitespace variant.
export const HOSTNAME_MAX_LENGTH = 253;
export const CANONICAL_HOSTNAME = String.raw`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`;
export const NUMERIC_LAST_LABEL = String.raw`\.[0-9]+$`;
const canonicalHostname = new RegExp(CANONICAL_HOSTNAME);
const numericLastLabel = new RegExp(NUMERIC_LAST_LABEL);
/** True when `host` satisfies tenant_domains_hostname_canonical (the same three conditions). */
export const isCanonicalHostname = (host: unknown): host is string =>
  typeof host === 'string' &&
  host.length <= HOSTNAME_MAX_LENGTH &&
  canonicalHostname.test(host) &&
  !numericLastLabel.test(host);

// Global Host → tenant routing directory (S0-09a; owner decision 22/10, option a; CLAUDE.md
// invariant 1). Routing precedes tenant identity, so this one table has NO RLS: it holds only
// hostname → tenant_id (+ id, timestamps), never tenant business data. spa_app has NO privilege on
// it: the only access is the SECURITY DEFINER function public.lookup_tenant(host) of migration 0007
// (owner spa_migrator, fixed search_path, exact equality, returns the tenant UUID or NULL), called
// through lookupTenantByHost. Exempt in RLS_EXEMPT of test/db/rls-safety.test.ts. Both SaaS
// subdomains and custom domains are explicit rows; a hostname maps to exactly one tenant. Not a
// business table: no UNIQUE (tenant_id, id), since nothing references a domain row.
export const tenantDomains = pgTable(
  'tenant_domains',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    hostname: text('hostname').notNull(),
    // The tenant's SaaS subdomain <slug>.<TENANT_ROOT_DOMAIN> (S1-04a): at most one per tenant.
    // Metadata only: lookup_tenant() and the routing privileges ignore it.
    isDefault: boolean('is_default').notNull().default(false),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('tenant_domains_tenant_id_default_key')
      .on(t.tenantId)
      .where(sql`${t.isDefault}`),
    check(
      'tenant_domains_hostname_canonical',
      sql`char_length(${t.hostname}) <= ${sql.raw(String(HOSTNAME_MAX_LENGTH))} AND ${t.hostname} ~ ${sql.raw(`'${CANONICAL_HOSTNAME}'`)} AND ${t.hostname} !~ ${sql.raw(`'${NUMERIC_LAST_LABEL}'`)}`,
    ),
    unique('tenant_domains_hostname_key').on(t.hostname),
    foreignKey({
      name: 'tenant_domains_tenant_fk',
      columns: [t.tenantId, t.tenantId],
      foreignColumns: [tenants.tenantId, tenants.id] as [AnyPgColumn, AnyPgColumn],
    }),
  ],
);

// Plan catalog (S1-04c, erd.md §3; CLAUDE.md invariant 1): system-wide, NO tenant_id and no RLS,
// listed in GLOBAL_TABLES of test/support/db-safety-contract.ts. It holds only commercial plan
// definitions (code, name, quotas, features, a display-only price note): never tenant, customer or
// personal data. spa_app may only SELECT (quota checks, showing the current plan); spa_platform
// (Super Admin) manages it with SELECT, INSERT, UPDATE, DELETE (migration 0012). A plan referenced by
// a subscription (S1-04d) cannot be deleted; a plan no longer sold is set active = false instead.
export const plans = pgTable(
  'plans',
  {
    id: id(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    maxBranches: integer('max_branches').notNull(),
    maxUsers: integer('max_users').notNull(),
    features: text('features')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    priceNote: text('price_note'),
    active: boolean('active').notNull().default(true),
    ...timestamps(),
  },
  (t) => [
    unique('plans_code_key').on(t.code),
    check('plans_code_format', sql`${t.code} ~ '^[a-z][a-z0-9_]{1,39}$'`),
    check('plans_max_branches_positive', sql`${t.maxBranches} > 0`),
    check('plans_max_users_positive', sql`${t.maxUsers} > 0`),
  ],
);

// A tenant's current plan and usage (S1-04d, erd.md §3; CLAUDE.md invariants 1-3): one row per
// tenant (UNIQUE (tenant_id); plan history lives in the audit log). Tenant data under RLS like every
// business table. branch_quota / user_quota are copied from the plan at creation and may be
// overridden by the Super Admin, also below current use (US-ADM-05: used_* above a quota is
// representable; creation is blocked in the service, S1-12). used_branches / used_users are
// counters maintained by the services in the same transaction as the change (S1-12, S1-13), so a
// quota check can lock this row (SELECT ... FOR UPDATE) and the Super Admin sees usage without
// reading branches or users across tenants.
// Writes by column (migration 0013): spa_app SELECTs and UPDATEs used_branches and used_users only,
// NOT updated_at: a Drizzle update() always sets updated_at ($onUpdate) and is refused (42501), so
// counter updates are explicit SQL. spa_platform INSERTs and UPDATEs plan_id, the quotas, starts_at,
// ends_at and updated_at under the tenant policy (withPlatformTenant); no DELETE. Cross-tenant read
// (S1-16b, migration 0023, Q-14 (a)): spa_platform SELECTs every tenant's subscription (platform_directory,
// USING true, same reasoning as tenants above; column grant, no secret) for the Super Admin tenant
// list/detail. Its INSERT/UPDATE keep the tenant predicate through platform_insert/platform_update.
export const subscriptions = pgTable(
  'subscriptions',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    planId: uuid('plan_id').notNull(),
    branchQuota: integer('branch_quota').notNull(),
    userQuota: integer('user_quota').notNull(),
    usedBranches: integer('used_branches').notNull().default(0),
    usedUsers: integer('used_users').notNull().default(0),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull().defaultNow(),
    endsAt: timestamp('ends_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    check('subscriptions_branch_quota_positive', sql`${t.branchQuota} > 0`),
    check('subscriptions_user_quota_positive', sql`${t.userQuota} > 0`),
    check('subscriptions_used_branches_nonnegative', sql`${t.usedBranches} >= 0`),
    check('subscriptions_used_users_nonnegative', sql`${t.usedUsers} >= 0`),
    check('subscriptions_ends_after_start', sql`${t.endsAt} > ${t.startsAt}`),
    unique('subscriptions_tenant_id_key').on(t.tenantId),
    unique('subscriptions_tenant_id_id_key').on(t.tenantId, t.id),
    foreignKey({
      name: 'subscriptions_tenant_fk',
      columns: [t.tenantId, t.tenantId],
      foreignColumns: [tenants.tenantId, tenants.id] as [AnyPgColumn, AnyPgColumn],
    }),
    // A plan in use cannot be deleted: retire it with active = false.
    foreignKey({
      name: 'subscriptions_plan_fk',
      columns: [t.planId],
      foreignColumns: [plans.id],
    }).onDelete('restrict'),
    tenantIsolation(['spa_app', 'spa_migrator']),
    ...platformTenantPolicies(),
  ],
).enableRLS();

// Staff account lifecycle (S1-05a, erd.md §4): invited (no password yet, activation link, Q-15),
// active, disabled (locked out, kept for history; disabled_at is set exactly when disabled).
export const USER_STATUSES = ['invited', 'active', 'disabled'] as const;

// A staff member of one tenant (S1-05a, erd.md §4 and §7 decision 1; CLAUDE.md invariants 1, 7).
// Users belong to a tenant: no global user, the same person in two brands has two accounts. At
// least one login identifier (E.164 phone or lower-case email), each unique per tenant only. Staff
// phone and email are stored in clear for login and display to user.manage holders; never logged.
// No password column: the hash lives in user_credentials, so staff lists never touch it.
// Writes by column (migration 0014): spa_app INSERTs, SELECTs and UPDATEs profile, status and login
// metadata only, never id, tenant_id or created_at; no DELETE (a user is disabled, not removed).
export const users = pgTable(
  'users',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    fullName: text('full_name').notNull(),
    phoneE164: text('phone_e164'),
    email: text('email'),
    status: text('status', { enum: USER_STATUSES }).notNull().default('invited'),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    check('users_full_name_not_blank', sql`btrim(${t.fullName}) <> ''`),
    check('users_identifier_present', sql`${t.phoneE164} IS NOT NULL OR ${t.email} IS NOT NULL`),
    check('users_phone_e164_format', sql`${t.phoneE164} ~ ${sql.raw(`'${E164_PHONE}'`)}`),
    check(
      'users_email_format',
      sql`${t.email} = lower(${t.email}) AND char_length(${t.email}) <= 254 AND ${t.email} ~ '^[^@[:space:]]+@[^@[:space:]]+$'`,
    ),
    check('users_status', sql`${t.status} IN (${inList(USER_STATUSES)})`),
    check(
      'users_disabled_at_matches_status',
      sql`(${t.status} = 'disabled') = (${t.disabledAt} IS NOT NULL)`,
    ),
    unique('users_tenant_id_id_key').on(t.tenantId, t.id),
    // Login identifiers are unique among non-disabled users only: a disabled account frees its
    // phone (carriers recycle numbers) and email (shared mailboxes); re-enabling it into a taken
    // identifier fails (23505).
    uniqueIndex('users_tenant_id_phone_e164_key')
      .on(t.tenantId, t.phoneE164)
      .where(sql`${t.status} <> 'disabled'`),
    uniqueIndex('users_tenant_id_email_key')
      .on(t.tenantId, t.email)
      .where(sql`${t.status} <> 'disabled'`),
    foreignKey({
      name: 'users_tenant_fk',
      columns: [t.tenantId, t.tenantId],
      foreignColumns: [tenants.tenantId, tenants.id] as [AnyPgColumn, AnyPgColumn],
    }),
    tenantIsolation(),
  ],
).enableRLS();

// Cap of lockout_level (S1-07): the lock lasts base * 2^level, so level 20 is already about a
// million times the base duration; S1-07 stops escalating at this value.
export const LOCKOUT_LEVEL_MAX = 20;

// A user's password credential (S1-05a, erd.md §4; CLAUDE.md invariant 7): one row per user, kept
// apart from users so that staff lists and profiles never select or join the hash. An invited user
// has no row until activation (Q-15); a row always holds an argon2id PHC hash. Lockout state for
// failed logins (S1-07): failed_count, locked_until, lockout_level (0..LOCKOUT_LEVEL_MAX).
// password_changed_at is owned by the trigger user_credentials_password_changed_at (migration
// 0014): now() on INSERT and whenever password_hash changes, otherwise kept; writes to it are
// ignored. TOTP columns (Q-05) come later with the _enc suffix. Never log any column of this table.
// Writes by column (migration 0014): spa_app INSERTs and SELECTs, UPDATEs the hash and the lockout
// state only (never tenant_id, user_id, password_changed_at or created_at); no DELETE.
export const userCredentials = pgTable(
  'user_credentials',
  {
    tenantId: uuid('tenant_id').notNull(),
    userId: uuid('user_id').notNull(),
    passwordHash: text('password_hash').notNull(),
    passwordChangedAt: timestamp('password_changed_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    failedCount: integer('failed_count').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    lockoutLevel: smallint('lockout_level').notNull().default(0),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'user_credentials_pkey', columns: [t.tenantId, t.userId] }),
    check('user_credentials_password_hash_argon2id', sql`${t.passwordHash} LIKE '$argon2id$%'`),
    check('user_credentials_failed_count_nonnegative', sql`${t.failedCount} >= 0`),
    check(
      'user_credentials_lockout_level_range',
      sql`${t.lockoutLevel} BETWEEN 0 AND ${sql.raw(String(LOCKOUT_LEVEL_MAX))}`,
    ),
    foreignKey({
      name: 'user_credentials_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    tenantIsolation(),
  ],
).enableRLS();

// PostgreSQL bytea as a Node Buffer (pg returns bytea columns as Buffer).
const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

// Tenant data-encryption keys (architecture.md §8 decision 8, CLAUDE.md invariant 7). One row per
// DEK version of a tenant: versions start at 1 and only grow, and every version is kept so older
// ciphertext stays decryptable. wrapped_dek_enc is the DEK wrapped (AES-256-GCM, S0-06c) by the
// master key of master_key_version; master_key_kcv is that master key's key check value
// (keyCheckValue in platform/crypto/key-provider.ts: 8 bytes as hex, not secret), so a master key
// replaced under an unchanged version is reported as a mismatch instead of a GCM failure.
// dek_kcv (dekCheckValue of the plain DEK) is immutable (no UPDATE grant, trigger; owner 4b on #39).
// Written only through platform/crypto/tenant-key.repository.ts, which serializes new versions.
// S2-07a (0037): spa_gateway reads eight projected columns for existing DEKs, never creates keys.
// Its only tenant_index_keys privilege is SELECT(tenant_id) for the RLS-scoped existence probe.
export const tenantEncryptionKeys = pgTable(
  'tenant_encryption_keys',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    keyVersion: integer('key_version').notNull(),
    masterKeyVersion: integer('master_key_version').notNull(),
    masterKeyKcv: text('master_key_kcv').notNull(),
    wrappedDekEnc: bytea('wrapped_dek_enc').notNull(),
    dekKcv: text('dek_kcv').notNull(),
    ...timestamps(),
  },
  (t) => [
    check('tenant_encryption_keys_key_version_positive', sql`${t.keyVersion} > 0`),
    check('tenant_encryption_keys_master_key_version_positive', sql`${t.masterKeyVersion} > 0`),
    check('tenant_encryption_keys_master_key_kcv_hex', sql`${t.masterKeyKcv} ~ '^[0-9a-f]{16}$'`),
    check('tenant_encryption_keys_dek_kcv_hex', sql`${t.dekKcv} ~ '^[0-9a-f]{16}$'`),
    check('tenant_encryption_keys_wrapped_dek_present', sql`octet_length(${t.wrappedDekEnc}) > 0`),
    unique('tenant_encryption_keys_tenant_id_id_key').on(t.tenantId, t.id),
    unique('tenant_encryption_keys_tenant_id_key_version_key').on(t.tenantId, t.keyVersion),
    foreignKey({
      name: 'tenant_encryption_keys_tenant_fk',
      columns: [t.tenantId, t.tenantId],
      foreignColumns: [tenants.tenantId, tenants.id] as [AnyPgColumn, AnyPgColumn],
    }),
    tenantIsolation(),
  ],
).enableRLS();

// Tenant blind-index root keys (S0-06e, owner decision 2(b) on #43). Exactly one row per tenant,
// never replaced once written: an independent random 32-byte key, never derived from a DEK, wrapped
// (AES-256-GCM envelope, S0-06c) by the master key of master_key_version, so DEK rotation never
// changes a blind index. master_key_kcv is that master key's KCV, index_key_kcv the KCV of the plain
// index key (both 8 bytes as hex, not secret). spa_app holds SELECT, INSERT and UPDATE of the
// rewrap columns only (as tenant_encryption_keys). Rows are created only through
// platform/crypto/tenant-key.repository.ts, under the tenant key lock. A rewrap of the wrap columns
// is done by the master-key job outside the repository, with spa_app's column grants; the update
// trigger of migration 0002 guards it for every role: id, tenant_id, index_key_kcv and created_at
// never change, and wrapped_index_key_enc, master_key_kcv and a strictly higher master_key_version
// change only all together.
export const tenantIndexKeys = pgTable(
  'tenant_index_keys',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    masterKeyVersion: integer('master_key_version').notNull(),
    masterKeyKcv: text('master_key_kcv').notNull(),
    wrappedIndexKeyEnc: bytea('wrapped_index_key_enc').notNull(),
    indexKeyKcv: text('index_key_kcv').notNull(),
    ...timestamps(),
  },
  (t) => [
    check('tenant_index_keys_master_key_version_positive', sql`${t.masterKeyVersion} > 0`),
    check('tenant_index_keys_master_key_kcv_hex', sql`${t.masterKeyKcv} ~ '^[0-9a-f]{16}$'`),
    check('tenant_index_keys_index_key_kcv_hex', sql`${t.indexKeyKcv} ~ '^[0-9a-f]{16}$'`),
    check(
      'tenant_index_keys_wrapped_index_key_present',
      sql`octet_length(${t.wrappedIndexKeyEnc}) > 0`,
    ),
    unique('tenant_index_keys_tenant_id_key').on(t.tenantId),
    unique('tenant_index_keys_tenant_id_id_key').on(t.tenantId, t.id),
    foreignKey({
      name: 'tenant_index_keys_tenant_fk',
      columns: [t.tenantId, t.tenantId],
      foreignColumns: [tenants.tenantId, tenants.id] as [AnyPgColumn, AnyPgColumn],
    }),
    tenantIsolation(),
  ],
).enableRLS();

// Dotted lower-case event / action names, e.g. channel.connected, customer.clinical.viewed.
export const DOTTED_NAME = String.raw`^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$`;

// Transactional outbox (CLAUDE.md invariant 8, S0-07). A domain event is inserted in the same
// transaction as the change that caused it; the relay (S0-08, role spa_relay) publishes committed
// rows and is the only writer of published_at (UPDATE of that column alone, pending rows only,
// migration 0006; updated_at stays the insert time). spa_app holds SELECT and a column INSERT grant
// without created_at, updated_at and published_at (migration 0003): no UPDATE, DELETE or TRUNCATE,
// and Drizzle insert() is denied (it names every column); writers name their columns in SQL.
// payload is a versioned JSON object that must be safe to publish: never secrets, personal,
// clinical or message data (the audit writer of S0-07b builds it).
export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    eventType: text('event_type').notNull(),
    payloadVersion: integer('payload_version').notNull(),
    payload: jsonb('payload').notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    check('outbox_events_event_type_format', sql`${t.eventType} ~ ${sql.raw(`'${DOTTED_NAME}'`)}`),
    check('outbox_events_payload_version_positive', sql`${t.payloadVersion} > 0`),
    check('outbox_events_payload_object', sql`jsonb_typeof(${t.payload}) = 'object'`),
    unique('outbox_events_tenant_id_id_key').on(t.tenantId, t.id),
    // Undelivered events of one tenant, oldest first: per-tenant polling inside withTenant (spa_app).
    index('outbox_events_pending_idx')
      .on(t.tenantId, t.createdAt, t.id)
      .where(sql`${t.publishedAt} IS NULL`),
    // Undelivered events of every tenant, oldest first: the relay (S0-08, spa_relay) claims batches
    // across tenants ordered by (created_at, id), so no tenant waits behind another's backlog.
    index('outbox_events_relay_claim_idx')
      .on(t.createdAt, t.id)
      .where(sql`${t.publishedAt} IS NULL`),
    foreignKey({
      name: 'outbox_events_tenant_fk',
      columns: [t.tenantId, t.tenantId],
      foreignColumns: [tenants.tenantId, tenants.id] as [AnyPgColumn, AnyPgColumn],
    }),
    tenantIsolation(['spa_app', 'spa_migrator']),
    ...relayPolicies(),
  ],
).enableRLS();

// Audit log (CLAUDE.md invariant 8, tenant-data skill, S0-07). Append-only: no updated_at; spa_app
// holds SELECT and a column INSERT grant without created_at (always the server's now(): no
// backdating), and a trigger rejects UPDATE, DELETE and TRUNCATE for every role, the owner
// included. Each row materializes one outbox event of the same tenant (id = outbox_event_id),
// written in the original operation's transaction (AuditWriter, S0-07b). before/after hold only
// whitelisted, sanitized fields; a sensitive field is recorded as the fixed marker 'đã thay đổi'.
//
// SQL-only overlay, NOT expressible in drizzle-kit and absent from its snapshot: migration 0003
// makes this table PARTITION BY RANGE (created_at), one partition per UTC month
// (audit_logs_yYYYYmMM) created by public.audit_logs_ensure_partitions() (current month + 3), each
// with ENABLE + FORCE RLS, its own tenant_isolation policy, no spa_app grant and a TRUNCATE guard.
// There is no DEFAULT partition: an insert outside the created months fails. drizzle-kit diffs
// snapshots only, so a later db:generate leaves the partitioning alone; never let a generated
// migration recreate this table. The primary key includes created_at because PostgreSQL requires
// the partition key in every unique constraint of a partitioned table.
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid('id').notNull(), // = outbox_event_id (CHECK)
    tenantId: uuid('tenant_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    outboxEventId: uuid('outbox_event_id').notNull(),
    actorKind: text('actor_kind').notNull(),
    actorId: uuid('actor_id'),
    action: text('action').notNull(),
    objectType: text('object_type').notNull(),
    objectId: uuid('object_id'),
    before: jsonb('before'),
    after: jsonb('after'),
    ip: inet('ip'),
    device: text('device'),
    requestId: uuid('request_id'),
  },
  (t) => [
    // Tenant-leading and chronological: also serves "latest audit entries of the tenant".
    primaryKey({ name: 'audit_logs_pkey', columns: [t.tenantId, t.createdAt, t.id] }),
    check('audit_logs_id_is_outbox_event', sql`${t.id} = ${t.outboxEventId}`),
    check(
      'audit_logs_actor_kind',
      sql`${t.actorKind} IN ('user', 'system', 'gateway', 'anonymous', 'platform', 'customer')`,
    ),
    check(
      'audit_logs_user_has_actor_id',
      sql`${t.actorKind} <> 'user' OR ${t.actorId} IS NOT NULL`,
    ),
    // S1-16c (migration 0024): written only by platform_record_tenant_audit (trigger).
    check(
      'audit_logs_platform_has_actor_id',
      sql`${t.actorKind} <> 'platform' OR ${t.actorId} IS NOT NULL`,
    ),
    // S10-02c: a customer actor is the linked customer (erd.md §18 decision 69).
    check(
      'audit_logs_customer_has_actor_id',
      sql`${t.actorKind} <> 'customer' OR ${t.actorId} IS NOT NULL`,
    ),
    check('audit_logs_action_format', sql`${t.action} ~ ${sql.raw(`'${DOTTED_NAME}'`)}`),
    check('audit_logs_object_type_format', sql`${t.objectType} ~ '^[a-z][a-z0-9_]*$'`),
    check('audit_logs_before_object', sql`jsonb_typeof(${t.before}) = 'object'`),
    check('audit_logs_after_object', sql`jsonb_typeof(${t.after}) = 'object'`),
    check('audit_logs_device', sql`${t.device} IN ('desktop', 'mobile', 'tablet', 'other')`),
    index('audit_logs_object_idx').on(t.tenantId, t.objectType, t.objectId, t.createdAt),
    index('audit_logs_outbox_event_idx').on(t.tenantId, t.outboxEventId),
    foreignKey({
      name: 'audit_logs_tenant_fk',
      columns: [t.tenantId, t.tenantId],
      foreignColumns: [tenants.tenantId, tenants.id] as [AnyPgColumn, AnyPgColumn],
    }),
    // Same tenant only; NO ACTION: an outbox event cannot be deleted while its audit row exists.
    foreignKey({
      name: 'audit_logs_outbox_event_fk',
      columns: [t.tenantId, t.outboxEventId],
      foreignColumns: [outboxEvents.tenantId, outboxEvents.id],
    }),
    tenantIsolation(),
  ],
).enableRLS();

// System role keys (S1-05b, erd.md §4, permissions.md §2): the five template roles seeded per
// tenant. A custom role has no key. P-01 (a): system roles are read-only in the API (clone to
// customize, S1-14); the database additionally protects the owner role (migration 0015).
export const SYSTEM_ROLE_KEYS = ['owner', 'manager', 'doctor', 'sale', 'technician'] as const;
export const OWNER_ROLE_KEY = 'owner';
/** The permissions held only by the owner and manager system roles (migration 0093 / 0113 trigger;
 * CLAUDE.md invariant 3): exactly the catalogue's systemOnly set and the keys the trigger protects
 * (a test checks both). */
export const SYSTEM_ONLY_PERMISSIONS = ['channel.connect', 'customer.portal_code_view'] as const;
// Same values and order as PERMISSION_SCOPES in @spamkt/shared (a test checks it); kept here so
// drizzle-kit loads the schema without the workspace package.
export const ROLE_PERMISSION_SCOPES = ['own', 'assigned', 'branch', 'all'] as const;

/** The role name unique index (case-insensitive per tenant): the 409 ROLE_NAME_TAKEN source. */
export const ROLE_NAME_INDEX = 'roles_tenant_id_name_key';

// A role of one tenant (S1-05b, erd.md §4; CLAUDE.md invariants 1-3). Names are unique per tenant
// case-insensitively. A system role carries its system_key (unique per tenant) and has no creator
// or clone source; a custom role has neither key nor is_system. version is the optimistic lock of
// S1-14. based_on_role_id names the role it was cloned from, display only: deleting that role sets
// it to NULL (the FK action lists the column, so tenant_id stays; hand-written in 0015).
// Owner protection (migration 0015, a second layer after the service): the owner role cannot be
// updated or deleted, and no role's system_key / is_system can change, so a custom role cannot be
// promoted into owner. Inserting the owner role (tenant seed) stays possible, once per tenant.
// Writes by column (migration 0015): spa_app SELECTs, INSERTs and DELETEs, UPDATEs name, version
// and updated_at only.
export const roles = pgTable(
  'roles',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    name: text('name').notNull(),
    systemKey: text('system_key', { enum: SYSTEM_ROLE_KEYS }),
    isSystem: boolean('is_system').notNull().default(false),
    basedOnRoleId: uuid('based_on_role_id'),
    version: integer('version').notNull().default(1),
    createdBy: uuid('created_by'),
    ...timestamps(),
  },
  (t) => [
    check('roles_name_not_blank', sql`btrim(${t.name}) <> ''`),
    check('roles_system_key', sql`${t.systemKey} IN (${inList(SYSTEM_ROLE_KEYS)})`),
    check('roles_is_system_matches_key', sql`${t.isSystem} = (${t.systemKey} IS NOT NULL)`),
    check(
      'roles_system_has_no_origin',
      sql`NOT ${t.isSystem} OR (${t.createdBy} IS NULL AND ${t.basedOnRoleId} IS NULL)`,
    ),
    check('roles_version_positive', sql`${t.version} >= 1`),
    unique('roles_tenant_id_id_key').on(t.tenantId, t.id),
    unique('roles_tenant_id_system_key_key').on(t.tenantId, t.systemKey),
    uniqueIndex(ROLE_NAME_INDEX).on(t.tenantId, sql`lower(${t.name})`),
    foreignKey({
      name: 'roles_tenant_fk',
      columns: [t.tenantId, t.tenantId],
      foreignColumns: [tenants.tenantId, tenants.id] as [AnyPgColumn, AnyPgColumn],
    }),
    // WARNING: the database has ON DELETE SET NULL ("based_on_role_id"), hand-written in 0015.
    // drizzle-kit cannot express the column list and emits plain SET NULL, which would also null
    // tenant_id (NOT NULL, 23502) on deleting a cloned role: if a generated migration ever touches
    // this FK, restore the column list by hand. test/db/roles-permissions.test.sql checks it.
    foreignKey({
      name: 'roles_based_on_role_fk',
      columns: [t.tenantId, t.basedOnRoleId],
      foreignColumns: [t.tenantId, t.id],
    }).onDelete('set null'),
    foreignKey({
      name: 'roles_created_by_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    tenantIsolation(),
  ],
).enableRLS();

// The grants of a role (S1-05b, erd.md §4 and §7 decision 3): one scope per permission key. Keys
// come from the catalogue in @spamkt/shared, validated by zod on write (no permissions table); the
// CHECK bounds the shape only. Owned by the role: deleting a role deletes its grants (CASCADE).
// Owner protection (migration 0015): grants of the owner role cannot be updated or deleted, no row
// can be moved into or out of it, and channel.connect only on the owner and manager roles (0015,
// 0093; INSERT and UPDATE). Owner grants can be inserted only in the transaction that created the owner role
// (tenant seed / provisioning), and never removed; TRUNCATE is refused on both tables.
// Writes by column (migration 0015): spa_app SELECTs, INSERTs and DELETEs, UPDATEs scope and
// updated_at only.
export const rolePermissions = pgTable(
  'role_permissions',
  {
    tenantId: uuid('tenant_id').notNull(),
    roleId: uuid('role_id').notNull(),
    permissionKey: text('permission_key').notNull(),
    scope: text('scope', { enum: ROLE_PERMISSION_SCOPES }).notNull(),
    ...timestamps(),
  },
  (t) => [
    primaryKey({
      name: 'role_permissions_pkey',
      columns: [t.tenantId, t.roleId, t.permissionKey],
    }),
    check(
      'role_permissions_permission_key_format',
      sql`${t.permissionKey} ~ ${sql.raw(`'${DOTTED_NAME}'`)}`,
    ),
    check('role_permissions_scope', sql`${t.scope} IN (${inList(ROLE_PERMISSION_SCOPES)})`),
    foreignKey({
      name: 'role_permissions_role_fk',
      columns: [t.tenantId, t.roleId],
      foreignColumns: [roles.tenantId, roles.id],
    }).onDelete('cascade'),
    tenantIsolation(),
  ],
).enableRLS();

// A user's role at one branch, or chain-wide with branch_id NULL (S1-05c, erd.md §4 and §7
// decision 4; CLAUDE.md invariants 1-3). At most one role per user per branch and one chain-wide
// role (UNIQUE NULLS NOT DISTINCT). Every reference is tenant-leading, so a user, role, branch or
// creator of another tenant cannot be named (23503). A role in use cannot be deleted (no cascade).
// The owner role is assigned chain-wide only: a trigger (migration 0016) refuses it with a branch
// on INSERT and UPDATE. The last chain-wide owner assignment of a tenant cannot be deleted or
// re-roled (deferred constraint trigger, LAST_OWNER, migration 0016); that the remaining owner
// user is also active is the service rule of S1-09 / S1-13, checked after lockRbacRevision(tx),
// which holds the tenant's rbac_revisions row until COMMIT (lock-order rule of migration 0021:
// subscriptions quota lock first, then lockRbacRevision before any RBAC statement, never
// FOR UPDATE / FOR SHARE on tenants in an RBAC transaction). TRUNCATE is refused.
// Writes by column (migration 0016): spa_app SELECTs, INSERTs and DELETEs, UPDATEs role_id and
// updated_at only (a move to another branch is a delete plus an insert).
export const userBranchRoles = pgTable(
  'user_branch_roles',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    userId: uuid('user_id').notNull(),
    branchId: uuid('branch_id'),
    roleId: uuid('role_id').notNull(),
    createdBy: uuid('created_by'),
    ...timestamps(),
  },
  (t) => [
    unique('user_branch_roles_tenant_id_id_key').on(t.tenantId, t.id),
    unique('user_branch_roles_user_branch_key')
      .on(t.tenantId, t.userId, t.branchId)
      .nullsNotDistinct(),
    // One index per tenant-leading FK, so a delete or key update of a role, branch or user does
    // not scan the table for its references.
    index('user_branch_roles_role_idx').on(t.tenantId, t.roleId),
    index('user_branch_roles_branch_idx').on(t.tenantId, t.branchId),
    index('user_branch_roles_created_by_idx').on(t.tenantId, t.createdBy),
    foreignKey({
      name: 'user_branch_roles_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    foreignKey({
      name: 'user_branch_roles_branch_fk',
      columns: [t.tenantId, t.branchId],
      foreignColumns: [branches.tenantId, branches.id],
    }),
    foreignKey({
      name: 'user_branch_roles_role_fk',
      columns: [t.tenantId, t.roleId],
      foreignColumns: [roles.tenantId, roles.id],
    }),
    foreignKey({
      name: 'user_branch_roles_created_by_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    tenantIsolation(),
  ],
).enableRLS();

// The tenant's durable RBAC revision (S1-08c, erd.md §4; CLAUDE.md invariants 1-2): the freshness
// authority of cached effective permissions (perm:<tenant>:<user>, S1-08f). Statement-level
// triggers (migration 0021) advance it immediately, in the same transaction, at least once per
// changing statement, for every change that can alter anyone's permissions: grants, assignments,
// a user's status, a branch insert, delete or status change. The bump is SECURITY INVOKER and
// advances only the caller's app.tenant_id tenant (another tenant's row or no context: 42501).
// Every write gets revision := nextval(rbac_revision_seq) from a trigger, whatever the writer put
// there: strictly increasing, never reused, even after a rollback (which undoes the row change,
// not the draw), never chosen by a writer. One row per tenant, created by the first such change;
// no row reads as revision 0. Never deleted. spa_app: SELECT, INSERT (tenant_id), UPDATE
// (updated_at), USAGE on the sequence. The tenant's RBAC mutex (lock order, migrations 0021 /
// 0022): statement triggers lock it before any RBAC statement; lockRbacRevision(tx) takes it first
// for read-then-write logic. Never insert or update it through Drizzle: an insert lists every
// column (revision, created_at, ...) and fails 42501 under spa_app's column privileges; writes are
// the triggers' and lockRbacRevision's raw SQL (INSERT (tenant_id) only).
export const rbacRevisions = pgTable(
  'rbac_revisions',
  {
    tenantId: uuid('tenant_id').primaryKey(),
    revision: bigint('revision', { mode: 'number' }).notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    check('rbac_revisions_revision_positive', sql`${t.revision} > 0`),
    foreignKey({
      name: 'rbac_revisions_tenant_fk',
      columns: [t.tenantId, t.tenantId],
      foreignColumns: [tenants.tenantId, tenants.id] as [AnyPgColumn, AnyPgColumn],
    }),
    tenantIsolation(),
  ],
).enableRLS();

// Why a session was revoked (erd.md §4; US-TEN-03, 05-07; tenant suspension, S1-16).
export const SESSION_REVOKE_REASONS = [
  'self',
  'manager',
  'user_disabled',
  'password_changed',
  'refresh_reuse',
  'tenant_suspended',
] as const;
// device_label is derived from the User-Agent ("iPhone · Safari"), never the raw header.
export const SESSION_DEVICE_LABEL_MAX = 80;
// Tokens are stored as the SHA-256 digest of a random value, never the value itself.
export const TOKEN_HASH_BYTES = 32;

// A staff login session on one device (S1-06a, erd.md §4; US-TEN-03, 06, 07; CLAUDE.md invariants 1
// and 7). Sliding idle expiry (idle_expires_at, 30 days) within an absolute one (expires_at, 90
// days). A session is effective only while revoked_at IS NULL and both expiries lie in the future;
// now() cannot appear in an index predicate, so the partial index covers the unrevoked part and
// the caller adds `idle_expires_at > now() AND expires_at > now()`. idle_expires_at never exceeds
// expires_at (CHECK): a sliding refresh must clamp, `LEAST(now() + idle, expires_at)` (S1-07). A
// revocation is final: once revoked_at is set, a write to revoked_at / revoke_reason keeps the
// first values (trigger keep_once_set, migration 0017, every role), so a bulk revoke over a mix of
// active and revoked sessions succeeds and keeps each first reason. Only a revoked or absolutely
// expired session can be deleted (trigger, 42501). last_ip and device_label are personal data:
// never log them.
// Writes by column (migration 0017): spa_app SELECTs, INSERTs and DELETEs (its refresh tokens
// follow by cascade), UPDATEs activity (last_seen_at, last_ip), idle expiry and revocation only;
// never id, tenant_id, user_id, expires_at, device_label, otp_verified_at (set at issue) or
// created_at.
export const userSessions = pgTable(
  'user_sessions',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    userId: uuid('user_id').notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    idleExpiresAt: timestamp('idle_expires_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokeReason: text('revoke_reason', { enum: SESSION_REVOKE_REASONS }),
    deviceLabel: text('device_label'),
    lastIp: inet('last_ip'),
    otpVerifiedAt: timestamp('otp_verified_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    unique('user_sessions_tenant_id_id_key').on(t.tenantId, t.id),
    // S3-05a, migration 0048: target of the push_subscriptions (session, user) composite FK.
    unique('user_sessions_tenant_id_id_user_id_key').on(t.tenantId, t.id, t.userId),
    check(
      'user_sessions_revoke_reason',
      sql`${t.revokeReason} IN (${inList(SESSION_REVOKE_REASONS)})`,
    ),
    check(
      'user_sessions_revoked_with_reason',
      sql`(${t.revokedAt} IS NULL) = (${t.revokeReason} IS NULL)`,
    ),
    check('user_sessions_idle_within_absolute', sql`${t.idleExpiresAt} <= ${t.expiresAt}`),
    check(
      'user_sessions_device_label_length',
      sql`char_length(${t.deviceLabel}) BETWEEN 1 AND ${sql.raw(String(SESSION_DEVICE_LABEL_MAX))}`,
    ),
    // "Active sessions of a user" (US-TEN-06/07, revoke all on disable or password change).
    index('user_sessions_active_idx')
      .on(t.tenantId, t.userId)
      .where(sql`${t.revokedAt} IS NULL`),
    // The user foreign key (a partial index cannot serve its RI check) and expiry for cleanup.
    index('user_sessions_user_idx').on(t.tenantId, t.userId),
    index('user_sessions_expires_idx').on(t.tenantId, t.expiresAt),
    foreignKey({
      name: 'user_sessions_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    tenantIsolation(),
  ],
).enableRLS();

// One refresh token of a session (S1-06a, erd.md §4; US-TEN-03; CLAUDE.md invariant 7). Only its
// SHA-256 digest is stored (32 bytes), unique per tenant (tenant-leading, resolving the ERD's
// shorthand UNIQUE): the refresh endpoint knows the tenant from the Host before the lookup. used_at
// marks a rotated token; presenting it again revokes the whole session (S1-07 detects reuse with
// `UPDATE ... SET used_at = now() WHERE used_at IS NULL RETURNING`), so once set a write to it keeps
// the first value (trigger keep_once_set, migration 0017). Deleted with its own session (ON DELETE
// CASCADE on the tenant-leading key); otherwise only an expired token, or one whose session is
// revoked or absolutely expired, can be deleted (trigger, 42501), so evidence of a live session's
// rotation stays. The cleanup job (S1-06d) deletes rows expired more than seven days ago. Never log
// token_hash.
// Writes by column (migration 0017): spa_app SELECTs, INSERTs and DELETEs, UPDATEs used_at and
// updated_at only.
export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    sessionId: uuid('session_id').notNull(),
    tokenHash: bytea('token_hash').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    unique('refresh_tokens_tenant_id_id_key').on(t.tenantId, t.id),
    unique('refresh_tokens_tenant_id_token_hash_key').on(t.tenantId, t.tokenHash),
    check(
      'refresh_tokens_token_hash_sha256',
      sql`octet_length(${t.tokenHash}) = ${sql.raw(String(TOKEN_HASH_BYTES))}`,
    ),
    check('refresh_tokens_expires_after_issue', sql`${t.expiresAt} > ${t.issuedAt}`),
    // The cascade from user_sessions and a session's token list; expiry for the cleanup job.
    index('refresh_tokens_session_idx').on(t.tenantId, t.sessionId),
    index('refresh_tokens_expires_idx').on(t.tenantId, t.expiresAt),
    foreignKey({
      name: 'refresh_tokens_session_fk',
      columns: [t.tenantId, t.sessionId],
      foreignColumns: [userSessions.tenantId, userSessions.id],
    }).onDelete('cascade'),
    tenantIsolation(),
  ],
).enableRLS();

// What a one-time credential link is for (US-TEN-05, Q-15 (a)), and its longest lifetime.
export const CREDENTIAL_TOKEN_PURPOSES = ['activation', 'password_reset'] as const;
export const CREDENTIAL_TOKEN_MAX_HOURS = { activation: 72, password_reset: 1 } as const;

// A one-time activation or password-reset link (S1-06b, erd.md §4; US-TEN-05; CLAUDE.md invariants
// 1 and 7). Only the SHA-256 digest of the random token is stored (32 bytes), unique per tenant
// (the link's Host gives the tenant). consumed_at marks the link used OR superseded: at most one
// unconsumed link per user and purpose (partial unique index), so issuing a new one must first set
// consumed_at on the previous one in the same transaction, and an old link can never come back. Once
// set, consumed_at keeps its first value (keep_once_set, 0017), but a second write still matches
// the row: consume with `... WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > now()
// RETURNING`, never by hash alone. expires_at is at most 72 h (activation) / 1 h (reset) after
// created_at (CHECK; spa_app cannot set created_at). Only an expired or consumed row can be deleted
// (trigger, 42501); TRUNCATE is refused. created_by is null when Super Admin issued it (S1-16).
// Writes by column (migration 0018): spa_app SELECTs and DELETEs, INSERTs every column but
// consumed_at, created_at and updated_at, UPDATEs consumed_at and updated_at only. Drizzle's insert
// names every column (DEFAULT included), so INSERT with an explicit column list (raw SQL, as for
// outbox_events; this also applies to otp_challenges). Never log token_hash.
export const userCredentialTokens = pgTable(
  'user_credential_tokens',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    userId: uuid('user_id').notNull(),
    purpose: text('purpose', { enum: CREDENTIAL_TOKEN_PURPOSES }).notNull(),
    tokenHash: bytea('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdBy: uuid('created_by'),
    ...timestamps(),
  },
  (t) => [
    unique('user_credential_tokens_tenant_id_id_key').on(t.tenantId, t.id),
    unique('user_credential_tokens_tenant_id_token_hash_key').on(t.tenantId, t.tokenHash),
    check(
      'user_credential_tokens_purpose',
      sql`${t.purpose} IN (${inList(CREDENTIAL_TOKEN_PURPOSES)})`,
    ),
    check(
      'user_credential_tokens_token_hash_sha256',
      sql`octet_length(${t.tokenHash}) = ${sql.raw(String(TOKEN_HASH_BYTES))}`,
    ),
    check('user_credential_tokens_expires_after_create', sql`${t.expiresAt} > ${t.createdAt}`),
    check(
      'user_credential_tokens_lifetime',
      sql.raw(
        Object.entries(CREDENTIAL_TOKEN_MAX_HOURS)
          .map(
            ([purpose, hours]) =>
              `("purpose" = '${purpose}' AND "expires_at" <= "created_at" + interval '${hours} hours')`,
          )
          .join(' OR '),
      ),
    ),
    // A newer link of the same purpose supersedes the older one: one live link per user and purpose.
    uniqueIndex('user_credential_tokens_live_key')
      .on(t.tenantId, t.userId, t.purpose)
      .where(sql`${t.consumedAt} IS NULL`),
    // The two user foreign keys (a partial index cannot serve an RI check) and expiry for cleanup.
    index('user_credential_tokens_user_idx').on(t.tenantId, t.userId),
    index('user_credential_tokens_created_by_idx').on(t.tenantId, t.createdBy),
    index('user_credential_tokens_expires_idx').on(t.tenantId, t.expiresAt),
    foreignKey({
      name: 'user_credential_tokens_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    foreignKey({
      name: 'user_credential_tokens_created_by_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    tenantIsolation(),
  ],
).enableRLS();

// OTP challenge limits (US-TEN-04; values live in @spamkt/shared otp.ts): 5 wrong codes cancel the challenge, at most 3 resends, and a
// challenge (resends included) lives at most 15 minutes from its creation.

// A login OTP challenge (S1-06b, erd.md §4; US-TEN-04). DORMANT: Q-05 (d), S1 has no OTP channel,
// nothing writes this table yet. session_draft_id binds the challenge to the passed password step
// (no FK: the session is issued only after the code is verified); one challenge per draft. A resend
// replaces code_hash and expires_at in place. code_hash is a keyed digest (HMAC-SHA-256, 32 bytes)
// of the code, never the code: a bare SHA-256 of 6 digits is trivially reversible. channel names the
// future OtpChannel (lower-case key). attempts and resend_count are capped (CHECK); they and
// expires_at never go down (trigger, 42501), and expires_at is at most 15 minutes after created_at
// (CHECK), so a challenge can be neither reset into more guesses nor expired early to be deleted
// and re-created. consumed_at keeps its first value (keep_once_set); only an expired or consumed
// row can be deleted (trigger, 42501); TRUNCATE is refused.
// Writes by column (migration 0018): spa_app SELECTs and DELETEs, INSERTs every column but
// consumed_at, created_at and updated_at, UPDATEs code_hash, expires_at, attempts, resend_count,
// consumed_at and updated_at only. Never log code_hash.
export const otpChallenges = pgTable(
  'otp_challenges',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    userId: uuid('user_id').notNull(),
    sessionDraftId: uuid('session_draft_id').notNull(),
    codeHash: bytea('code_hash').notNull(),
    channel: text('channel').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    attempts: smallint('attempts').notNull().default(0),
    resendCount: smallint('resend_count').notNull().default(0),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    unique('otp_challenges_tenant_id_id_key').on(t.tenantId, t.id),
    unique('otp_challenges_session_draft_key').on(t.tenantId, t.sessionDraftId),
    check(
      'otp_challenges_code_hash_sha256',
      sql`octet_length(${t.codeHash}) = ${sql.raw(String(TOKEN_HASH_BYTES))}`,
    ),
    check('otp_challenges_channel_format', sql`${t.channel} ~ '^[a-z][a-z0-9_]{0,31}$'`),
    check(
      'otp_challenges_attempts_range',
      sql`${t.attempts} BETWEEN 0 AND ${sql.raw(String(OTP_MAX_ATTEMPTS))}`,
    ),
    check(
      'otp_challenges_resend_count_range',
      sql`${t.resendCount} BETWEEN 0 AND ${sql.raw(String(OTP_MAX_RESENDS))}`,
    ),
    check('otp_challenges_expires_after_create', sql`${t.expiresAt} > ${t.createdAt}`),
    check(
      'otp_challenges_lifetime',
      sql`${t.expiresAt} <= ${t.createdAt} + ${sql.raw(`interval '${OTP_CHALLENGE_MAX_LIFETIME_MINUTES} minutes'`)}`,
    ),
    index('otp_challenges_user_idx').on(t.tenantId, t.userId),
    index('otp_challenges_expires_idx').on(t.tenantId, t.expiresAt),
    foreignKey({
      name: 'otp_challenges_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    tenantIsolation(),
  ],
).enableRLS();

// ===== Platform (Super Admin; S1-15, erd.md §2 and §5; CLAUDE.md invariant 1 exception 3, Q-16).
// System-wide tables without tenant_id, so no RLS: GLOBAL_TABLES of db-safety-contract.ts with
// their reasons. Only spa_platform has access (withPlatform, modules/platform only); spa_app,
// spa_relay and PUBLIC hold nothing (migration 0020). Never log a credential, TOTP or token column.

export const PLATFORM_ADMIN_STATUSES = ['active', 'disabled'] as const;

// A Super Admin account. Created only by the container CLI (no registration API), and only with a
// confirmed TOTP secret (Q-16 (a): TOTP mandatory), so totp_secret_enc is NOT NULL: an envelope
// sealed with the platform key through a KeyProvider, never a tenant DEK. Only its length is
// checked here (more than the 32-byte key-version + nonce + tag overhead of platform/crypto's
// envelope): that codec binds a tenant id in its AAD, so S1-15g defines the platform envelope (a
// platform purpose) and may tighten this CHECK. last_totp_step is the last accepted RFC 6238 time
// step (below 2^40, CHECK): a login consumes a step atomically with `UPDATE ... SET last_totp_step =
// $step WHERE id = $id AND (last_totp_step IS NULL OR last_totp_step < $step) RETURNING`, so one
// code is accepted once. It never goes back or to NULL (trigger, every role), except in the same
// UPDATE that replaces totp_secret_enc (TOTP re-enrolment / CLI reset: the new secret's steps
// start over). Lockout state as user_credentials (S1-07): failed_count, locked_until, lockout_level
// (0..LOCKOUT_LEVEL_MAX). No DELETE: an admin is disabled, its audit rows and sessions stay.
// Writes by column (migration 0020): spa_platform SELECTs and INSERTs, UPDATEs everything but id,
// email and created_at.
export const platformAdmins = pgTable(
  'platform_admins',
  {
    id: id(),
    email: text('email').notNull(),
    fullName: text('full_name').notNull(),
    passwordHash: text('password_hash').notNull(),
    totpSecretEnc: bytea('totp_secret_enc').notNull(),
    lastTotpStep: bigint('last_totp_step', { mode: 'number' }),
    status: text('status', { enum: PLATFORM_ADMIN_STATUSES }).notNull().default('active'),
    failedCount: integer('failed_count').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    lockoutLevel: smallint('lockout_level').notNull().default(0),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    unique('platform_admins_email_key').on(t.email),
    check(
      'platform_admins_email_format',
      sql`${t.email} = lower(${t.email}) AND char_length(${t.email}) <= 254 AND ${t.email} ~ '^[^@[:space:]]+@[^@[:space:]]+$'`,
    ),
    check('platform_admins_full_name_not_blank', sql`btrim(${t.fullName}) <> ''`),
    check('platform_admins_password_hash_argon2id', sql`${t.passwordHash} LIKE '$argon2id$%'`),
    check('platform_admins_totp_secret_envelope', sql`octet_length(${t.totpSecretEnc}) > 32`),
    // 2^40 thirty-second steps is about 10^6 years: any larger value is a garbage write.
    check(
      'platform_admins_last_totp_step_range',
      sql`${t.lastTotpStep} >= 0 AND ${t.lastTotpStep} < ${sql.raw(String(2 ** 40))}`,
    ),
    check('platform_admins_status', sql`${t.status} IN (${inList(PLATFORM_ADMIN_STATUSES)})`),
    check('platform_admins_failed_count_nonnegative', sql`${t.failedCount} >= 0`),
    check(
      'platform_admins_lockout_level_range',
      sql`${t.lockoutLevel} BETWEEN 0 AND ${sql.raw(String(LOCKOUT_LEVEL_MAX))}`,
    ),
  ],
);

// Super Admin actions without a tenant (US-AUD-03: login, logout, password or TOTP reset; Q-17 (a):
// tenant-targeted actions also land in that tenant's audit_logs, S1-16). Append-only for every
// role, the owner included (trigger: UPDATE, DELETE and TRUNCATE fail, 42501); not partitioned
// (small volume, erd.md §5). admin_id is null when no admin is known (a failed login with an
// unknown email: the submitted identifier is never stored). action comes from a closed catalogue
// in code (S1-15c); before / after hold sanitized objects only. target_tenant_id has no foreign
// key: the evidence does not depend on tenant rows.
// Writes by column (migration 0020): spa_platform SELECTs, and INSERTs every column but created_at
// (server-stamped), so INSERT with an explicit column list (raw SQL, as for audit_logs).
export const platformAuditLogs = pgTable(
  'platform_audit_logs',
  {
    id: id(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    adminId: uuid('admin_id').references(() => platformAdmins.id),
    action: text('action').notNull(),
    targetTenantId: uuid('target_tenant_id'),
    before: jsonb('before'),
    after: jsonb('after'),
    ip: inet('ip'),
    requestId: uuid('request_id'),
  },
  (t) => [
    check('platform_audit_logs_action_format', sql`${t.action} ~ ${sql.raw(`'${DOTTED_NAME}'`)}`),
    check('platform_audit_logs_before_object', sql`jsonb_typeof(${t.before}) = 'object'`),
    check('platform_audit_logs_after_object', sql`jsonb_typeof(${t.after}) = 'object'`),
    index('platform_audit_logs_created_idx').on(t.createdAt),
    index('platform_audit_logs_admin_idx').on(t.adminId, t.createdAt),
    index('platform_audit_logs_tenant_idx')
      .on(t.targetTenantId, t.createdAt)
      .where(sql`${t.targetTenantId} IS NOT NULL`),
  ],
);

// Why a platform session was revoked: logout, account disabled, a CLI credential reset, refresh
// token reuse.
export const PLATFORM_SESSION_REVOKE_REASONS = [
  'self',
  'admin_disabled',
  'password_changed',
  'totp_reset',
  'refresh_reuse',
] as const;

// A Super Admin login session: user_sessions without tenant_id (erd.md §5), and without
// otp_verified_at (every platform session passed TOTP). Same rules: idle expiry within the
// absolute one (CHECK), revocation final (keep_once_set), only a revoked or absolutely expired
// session can be deleted (own trigger, 42501), its refresh tokens follow (cascade); TRUNCATE is
// refused. last_ip and device_label are personal data: never log them.
// Writes by column (migration 0020): spa_platform SELECTs, INSERTs and DELETEs, UPDATEs activity,
// idle expiry and revocation only.
export const platformSessions = pgTable(
  'platform_sessions',
  {
    id: id(),
    adminId: uuid('admin_id')
      .notNull()
      .references(() => platformAdmins.id),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    idleExpiresAt: timestamp('idle_expires_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokeReason: text('revoke_reason', { enum: PLATFORM_SESSION_REVOKE_REASONS }),
    deviceLabel: text('device_label'),
    lastIp: inet('last_ip'),
    ...timestamps(),
  },
  (t) => [
    check(
      'platform_sessions_revoke_reason',
      sql`${t.revokeReason} IN (${inList(PLATFORM_SESSION_REVOKE_REASONS)})`,
    ),
    check(
      'platform_sessions_revoked_with_reason',
      sql`(${t.revokedAt} IS NULL) = (${t.revokeReason} IS NULL)`,
    ),
    check('platform_sessions_idle_within_absolute', sql`${t.idleExpiresAt} <= ${t.expiresAt}`),
    check(
      'platform_sessions_device_label_length',
      sql`char_length(${t.deviceLabel}) BETWEEN 1 AND ${sql.raw(String(SESSION_DEVICE_LABEL_MAX))}`,
    ),
    // "Active sessions of an admin" (revoke all on disable / reset). No full admin_id index: admins
    // are never deleted (no DELETE grant), so the foreign key has no referencing-side lookup.
    index('platform_sessions_active_idx')
      .on(t.adminId)
      .where(sql`${t.revokedAt} IS NULL`),
    index('platform_sessions_expires_idx').on(t.expiresAt),
  ],
);

// A refresh token of a platform session: refresh_tokens without tenant_id (erd.md §5). SHA-256
// digest only, globally unique; used_at final (keep_once_set), so a rotated token stays
// replay-detectable; only an expired token, or one whose session is revoked, absolutely expired or
// gone, can be deleted (trigger, 42501); TRUNCATE is refused. Never log token_hash.
// Writes by column (migration 0020): spa_platform SELECTs, INSERTs and DELETEs, UPDATEs used_at
// and updated_at only.
export const platformRefreshTokens = pgTable(
  'platform_refresh_tokens',
  {
    id: id(),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => platformSessions.id, { onDelete: 'cascade' }),
    tokenHash: bytea('token_hash').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    unique('platform_refresh_tokens_token_hash_key').on(t.tokenHash),
    check(
      'platform_refresh_tokens_token_hash_sha256',
      sql`octet_length(${t.tokenHash}) = ${sql.raw(String(TOKEN_HASH_BYTES))}`,
    ),
    check('platform_refresh_tokens_expires_after_issue', sql`${t.expiresAt} > ${t.issuedAt}`),
    index('platform_refresh_tokens_session_idx').on(t.sessionId),
    index('platform_refresh_tokens_expires_idx').on(t.expiresAt),
  ],
);

// Super Admin copy of each active channel account's session health (S2-18a, migration 0039,
// Q-25 (b), erd.md §8, decision 15): global (no tenant_id, no RLS; account_tenant_id only names
// the owning tenant), ids, state and instants only. spa_platform SELECTs it, no runtime role writes
// it: the only writer is channel_health_sync(id), which reads the account under its tenant's RLS.
// No foreign key (a global table never points into an RLS table); TRUNCATE is refused.
export const platformChannelHealth = pgTable(
  'platform_channel_health',
  {
    channelAccountId: uuid('channel_account_id').primaryKey(),
    accountTenantId: uuid('account_tenant_id').notNull(),
    kind: text('kind', { enum: CHANNEL_KINDS }).notNull(),
    sessionState: text('session_state', { enum: SESSION_STATES }).notNull(),
    statusReason: text('status_reason'),
    closeCode: integer('close_code'),
    statusChangedAt: timestamp('status_changed_at', { withTimezone: true }).notNull(),
    lastEventAt: timestamp('last_event_at', { withTimezone: true }),
    lastProbeAt: timestamp('last_probe_at', { withTimezone: true }),
    recentDrops: timestamp('recent_drops', { withTimezone: true })
      .array()
      .notNull()
      .default(sql`'{}'`),
    syncedAt: timestamp('synced_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('platform_channel_health_kind', sql`${t.kind} IN (${inList(CHANNEL_KINDS)})`),
    check(
      'platform_channel_health_session_state',
      sql`${t.sessionState} IN (${inList(SESSION_STATES)})`,
    ),
    check(
      'platform_channel_health_status_reason_format',
      sql`${t.statusReason} ~ '^[a-z0-9_]{1,64}$'`,
    ),
    check('platform_channel_health_close_code_range', sql`${t.closeCode} BETWEEN 1000 AND 4999`),
    check(
      'platform_channel_health_recent_drops_cardinality',
      sql`cardinality(${t.recentDrops}) <= 512`,
    ),
    index('platform_channel_health_tenant_idx').on(t.accountTenantId),
  ],
);

export const CHANNEL_LIFECYCLES = ['active', 'removed'] as const;
export const CHANNEL_DESIRED_STATES = ['running', 'stopped'] as const;

// S2-07a: session_enc is readable/writable by spa_gateway only (migration 0037). Never log it or
// return it from an API. As spa_app, never select() without a projection, use Drizzle insert(),
// or empty .returning(): each touches session_enc and fails closed (42501).
export const channelAccounts = pgTable(
  'channel_accounts',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    kind: text('kind', { enum: CHANNEL_KINDS }).notNull(),
    lifecycle: text('lifecycle', { enum: CHANNEL_LIFECYCLES }).notNull().default('active'),
    desiredState: text('desired_state', { enum: CHANNEL_DESIRED_STATES })
      .notNull()
      .default('running'),
    sessionState: text('session_state', { enum: SESSION_STATES }).notNull().default('qr_required'),
    statusReason: text('status_reason'),
    closeCode: integer('close_code'),
    statusChangedAt: timestamp('status_changed_at', { withTimezone: true }).notNull().defaultNow(),
    lastEventAt: timestamp('last_event_at', { withTimezone: true }),
    lastProbeAt: timestamp('last_probe_at', { withTimezone: true }),
    lastConnectedAt: timestamp('last_connected_at', { withTimezone: true }),
    // S2-21e (0041): the gateway instant of the latest applied status, the out-of-order guard;
    // status_changed_at / last_connected_at move only when the state changes.
    lastStatusAt: timestamp('last_status_at', { withTimezone: true }),
    displayName: text('display_name'),
    selfUid: text('self_uid'),
    sessionEnc: bytea('session_enc'),
    sessionKeyVersion: integer('session_key_version'),
    sendLimits: jsonb('send_limits').notNull().default({}),
    removedAt: timestamp('removed_at', { withTimezone: true }),
    createdBy: uuid('created_by'),
    ...timestamps(),
  },
  (t) => [
    unique('channel_accounts_tenant_id_id_key').on(t.tenantId, t.id),
    unique('channel_accounts_tenant_id_id_branch_id_key').on(t.tenantId, t.id, t.branchId),
    check('channel_accounts_kind', sql`${t.kind} IN (${inList(CHANNEL_KINDS)})`),
    check('channel_accounts_lifecycle', sql`${t.lifecycle} IN (${inList(CHANNEL_LIFECYCLES)})`),
    check(
      'channel_accounts_desired_state',
      sql`${t.desiredState} IN (${inList(CHANNEL_DESIRED_STATES)})`,
    ),
    check('channel_accounts_session_state', sql`${t.sessionState} IN (${inList(SESSION_STATES)})`),
    check(
      'channel_accounts_removed_at_matches_lifecycle',
      sql`(${t.lifecycle} = 'removed') = (${t.removedAt} IS NOT NULL)`,
    ),
    check(
      'channel_accounts_removed_is_stopped',
      sql`${t.lifecycle} = 'active' OR ${t.desiredState} = 'stopped'`,
    ),
    check(
      'channel_accounts_session_with_version',
      sql`(${t.sessionEnc} IS NULL) = (${t.sessionKeyVersion} IS NULL)`,
    ),
    check(
      'channel_accounts_no_session_when_removed',
      sql`${t.lifecycle} = 'active' OR ${t.sessionEnc} IS NULL`,
    ),
    check('channel_accounts_session_key_version_positive', sql`${t.sessionKeyVersion} >= 1`),
    check('channel_accounts_status_reason_format', sql`${t.statusReason} ~ '^[a-z0-9_]{1,64}$'`),
    check('channel_accounts_close_code_range', sql`${t.closeCode} BETWEEN 1000 AND 4999`),
    check(
      'channel_accounts_display_name_length',
      sql`char_length(${t.displayName}) BETWEEN 1 AND 200`,
    ),
    check('channel_accounts_self_uid_length', sql`char_length(${t.selfUid}) BETWEEN 1 AND 64`),
    check('channel_accounts_send_limits_object', sql`jsonb_typeof(${t.sendLimits}) = 'object'`),
    index('channel_accounts_active_branch_idx')
      .on(t.tenantId, t.branchId)
      .where(sql`${t.lifecycle} = 'active'`),
    index('channel_accounts_created_by_idx').on(t.tenantId, t.createdBy),
    uniqueIndex('channel_accounts_active_self_uid_key')
      .on(t.tenantId, t.kind, t.selfUid)
      .where(sql`${t.lifecycle} = 'active' AND ${t.selfUid} IS NOT NULL`),
    foreignKey({
      name: 'channel_accounts_branch_fk',
      columns: [t.tenantId, t.branchId],
      foreignColumns: [branches.tenantId, branches.id],
    }),
    foreignKey({
      name: 'channel_accounts_created_by_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    tenantIsolation(),
  ],
).enableRLS();

// S15-02a, migration 0092 (ADR 0003 M1, erd.md §19): the n-n link of a Zalo account to the
// branches it serves; at most one default account per branch. spa_app: SELECT, INSERT, DELETE and
// UPDATE (is_default, updated_at). The triggers (branch_link and unset_default on
// channel_accounts, default_guard here) live in the SQL migration only.
export const channelAccountBranches = pgTable(
  'channel_account_branches',
  {
    tenantId: uuid('tenant_id').notNull(),
    channelAccountId: uuid('channel_account_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    createdBy: uuid('created_by'),
    ...timestamps(),
  },
  (t) => [
    primaryKey({
      name: 'channel_account_branches_pkey',
      columns: [t.tenantId, t.channelAccountId, t.branchId],
    }),
    foreignKey({
      name: 'channel_account_branches_account_fk',
      columns: [t.tenantId, t.channelAccountId],
      foreignColumns: [channelAccounts.tenantId, channelAccounts.id],
    }),
    foreignKey({
      name: 'channel_account_branches_branch_fk',
      columns: [t.tenantId, t.branchId],
      foreignColumns: [branches.tenantId, branches.id],
    }),
    foreignKey({
      name: 'channel_account_branches_created_by_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    uniqueIndex('channel_account_branches_default_key')
      .on(t.tenantId, t.branchId)
      .where(sql`${t.isDefault}`),
    index('channel_account_branches_branch_idx').on(t.tenantId, t.branchId),
    tenantIsolation(),
  ],
).enableRLS();

// Append-only session-state history. created_at is server-stamped; no updated_at.
export const channelAccountStatusEvents = pgTable(
  'channel_account_status_events',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    channelAccountId: uuid('channel_account_id').notNull(),
    fromState: text('from_state', { enum: SESSION_STATES }),
    toState: text('to_state', { enum: SESSION_STATES }).notNull(),
    reason: text('reason'),
    closeCode: integer('close_code'),
    at: timestamp('at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('channel_account_status_events_tenant_id_id_key').on(t.tenantId, t.id),
    check(
      'channel_account_status_events_from_state',
      sql`${t.fromState} IS NULL OR ${t.fromState} IN (${inList(SESSION_STATES)})`,
    ),
    check(
      'channel_account_status_events_to_state',
      sql`${t.toState} IN (${inList(SESSION_STATES)})`,
    ),
    check('channel_account_status_events_reason_format', sql`${t.reason} ~ '^[a-z0-9_]{1,64}$'`),
    check(
      'channel_account_status_events_close_code_range',
      sql`${t.closeCode} BETWEEN 1000 AND 4999`,
    ),
    index('channel_account_status_events_account_at_idx').on(
      t.tenantId,
      t.channelAccountId,
      t.at.desc(),
    ),
    foreignKey({
      name: 'channel_account_status_events_account_fk',
      columns: [t.tenantId, t.channelAccountId],
      foreignColumns: [channelAccounts.tenantId, channelAccounts.id],
    }),
    tenantIsolation(),
  ],
).enableRLS();

export const CUSTOMER_GENDERS = ['male', 'female', 'other', 'unknown'] as const;
export const CUSTOMER_TIERS = ['new', 'loyal', 'vip'] as const;
export const CUSTOMER_STAGES = ['consulting', 'booked', 'in_treatment', 'dormant'] as const;
export const CUSTOMER_SOURCES = [
  'zalo',
  'manual',
  'booking',
  'import',
  'zalo_sync',
  'customer_app',
] as const;
export const CUSTOMER_IDENTITY_KINDS = ['zalo_uid', 'phone'] as const;
export const ZALO_PROFILE_LOOKUP_STATUSES = ['pending', 'done', 'missing', 'failed'] as const;
export const CUSTOMER_IDENTITY_CONFLICT_KINDS = ['global_id', 'phone', 'uid'] as const;
export const CUSTOMER_IDENTITY_CONFLICT_STATUSES = ['open', 'resolved'] as const;
export const CUSTOMER_ASSIGNEE_KINDS = ['sale', 'technician', 'doctor'] as const;
export const CUSTOMER_ASSIGNEE_EVENT_ACTIONS = ['assigned', 'unassigned'] as const;
export const CUSTOMER_ASSIGNEE_EVENT_SOURCES = ['self_first_reply', 'manager', 'system'] as const;
export const CONVERSATION_RESPONSE_ORIGINS = ['staff', 'other_device'] as const;
export const CONVERSATION_STATUSES = ['new', 'open', 'waiting', 'done'] as const;
export const MESSAGE_DIRECTIONS = ['inbound', 'outbound'] as const;

// S2-04; erd.md §9, §10, decisions 10–12, 20; Q-07; Q-22 (b).
// spa_app: SELECT/INSERT customers, customer_identities, conversations, conversation_reads;
// UPDATE customers (display_name, updated_at), conversations (last_inbound_at,
// last_message_at, last_message_direction, last_message_id, last_message_preview, status,
// status_at, title, updated_at), conversation_reads (last_read_at, updated_at). No DELETE.
// S2 writes only `zalo_uid` identities (decision 12).
// S3-02a, migration 0042: customer_assignees INSERT/DELETE, never UPDATE;
// conversations SLA columns UPDATE. Both event tables are append-only with
// column INSERT grants and server-stamped created_at: write them using explicit raw SQL.
// name_fold/phone_tail are STORED generated search projections, with no column UPDATE grant.
// S3-03a, migration 0044: profile/merge/version column UPDATEs; identities UPDATE
// customer_id/display_name/updated_at and DELETE only phone (delete_guard).
// S15-07f, migration 0100 (ADR 0003 M19): primary_branch_id, its FK and both indexes are dropped;
// a customer belongs to the tenant, not to a branch.
// Set merged_into_id first, then move identities/conversations (customer_follows_merge),
// then flatten children. customer_merges is append-only: INSERT with explicit raw SQL columns.
export const customers = pgTable(
  'customers',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    displayName: text('display_name'),
    // Zalo friend alias (tên gợi nhớ) synced from the spa's Zalo account; never staff-edited.
    nickname: text('nickname'),
    // Staff-entered customer code; nullable and not derived from any Zalo identity.
    customerCode: text('customer_code'),
    source: text('source', { enum: CUSTOMER_SOURCES }).notNull(),
    ...timestamps(),
    fullName: text('full_name'),
    birthDate: date('birth_date', { mode: 'string' }),
    gender: text('gender', { enum: CUSTOMER_GENDERS }).notNull().default('unknown'),
    address: text('address'),
    tier: text('tier', { enum: CUSTOMER_TIERS }).notNull().default('new'),
    stage: text('stage', { enum: CUSTOMER_STAGES }).notNull().default('consulting'),
    customFields: jsonb('custom_fields').$type<Record<string, unknown>>().notNull().default({}),
    mergedIntoId: uuid('merged_into_id'),
    mergedAt: timestamp('merged_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    // S15-14a, migration 0098 (ADR 0003 M15): created before its Zalo globalId resolved.
    provisional: boolean('provisional').notNull().default(false),
    nameFold: text('name_fold').generatedAlwaysAs(
      sql`public.customer_name_fold(COALESCE(full_name, display_name))`,
    ),
    // S29-01, migration 0125: the alias without phone numbers, for search.
    nicknameFold: text('nickname_fold').generatedAlwaysAs(
      sql.raw(
        String.raw`public.customer_name_fold(regexp_replace(regexp_replace(nickname, '[0-9]([^[:alnum:]]*[0-9]){6,}', ' ', 'g'), '\s+', ' ', 'g') || COALESCE(' ' || substring(nickname from '(?:^|[^[:alnum:]])([[:upper:]]{2,3}[0-9]{1,4})(?![0-9])'), ''))`,
      ),
    ),
  },
  (t) => [
    unique('customers_tenant_id_id_key').on(t.tenantId, t.id),
    check('customers_source', sql`${t.source} IN (${inList(CUSTOMER_SOURCES)})`),
    check('customers_display_name_length', sql`char_length(${t.displayName}) BETWEEN 1 AND 2000`),
    check('customers_full_name_length', sql`char_length(${t.fullName}) BETWEEN 1 AND 200`),
    check(
      'customers_nickname_length',
      sql`${t.nickname} IS NULL OR (char_length(${t.nickname}) BETWEEN 1 AND 200 AND btrim(${t.nickname}) <> '')`,
    ),
    check(
      'customers_customer_code_length',
      sql`${t.customerCode} IS NULL OR (char_length(${t.customerCode}) BETWEEN 1 AND 50 AND btrim(${t.customerCode}) <> '')`,
    ),
    check('customers_address_length', sql`char_length(${t.address}) <= 500`),
    check('customers_gender', sql`${t.gender} IN (${inList(CUSTOMER_GENDERS)})`),
    check('customers_tier', sql`${t.tier} IN (${inList(CUSTOMER_TIERS)})`),
    check('customers_stage', sql`${t.stage} IN (${inList(CUSTOMER_STAGES)})`),
    check('customers_custom_fields_object', sql`jsonb_typeof(${t.customFields}) = 'object'`),
    check('customers_custom_fields_size', sql`octet_length(${t.customFields}::text) <= 16384`),
    check('customers_not_merged_into_self', sql`${t.mergedIntoId} <> ${t.id}`),
    check('customers_merged_pair', sql`(${t.mergedIntoId} IS NULL) = (${t.mergedAt} IS NULL)`),
    check('customers_version_positive', sql`${t.version} >= 1`),
    foreignKey({
      name: 'customers_merged_into_fk',
      columns: [t.tenantId, t.mergedIntoId],
      foreignColumns: [t.tenantId, t.id],
    }),
    index('customers_recent_idx')
      .on(t.tenantId, t.createdAt.desc(), t.id.desc())
      .where(sql`${t.mergedIntoId} IS NULL`),
    index('customers_name_idx')
      .on(t.tenantId, t.nameFold.op('text_pattern_ops'))
      .where(sql`${t.mergedIntoId} IS NULL`),
    index('customers_nickname_idx')
      .on(t.tenantId, t.nicknameFold.op('text_pattern_ops'))
      .where(sql`${t.mergedIntoId} IS NULL`),
    index('customers_tier_idx')
      .on(t.tenantId, t.tier)
      .where(sql`${t.mergedIntoId} IS NULL`),
    index('customers_stage_idx')
      .on(t.tenantId, t.stage)
      .where(sql`${t.mergedIntoId} IS NULL`),
    index('customers_merged_into_idx')
      .on(t.tenantId, t.mergedIntoId)
      .where(sql`${t.mergedIntoId} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

// S7-02b, migration 0073; erd.md §9: tenant-scoped file import state. Only processing/confirmation
// state can change; the upload metadata and branch snapshot are immutable. Files live in the
// tenant-prefixed object-store namespace and are purged without deleting the request row.
export const CUSTOMER_IMPORT_STATUSES = [
  'previewed',
  'running',
  'completed',
  'failed',
  'expired',
] as const;

export const customerImports = pgTable(
  'customer_imports',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    createdBy: uuid('created_by').notNull(),
    confirmedBy: uuid('confirmed_by'),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    kind: text('kind', { enum: ['create', 'match'] })
      .notNull()
      .default('create'),
    status: text('status', { enum: CUSTOMER_IMPORT_STATUSES }).notNull().default('previewed'),
    fileKey: text('file_key').notNull(),
    fileBytes: integer('file_bytes').notNull(),
    rowCount: integer('row_count').notNull(),
    branchIds: uuid('branch_ids').array().notNull(),
    previewValid: integer('preview_valid').notNull(),
    previewDuplicate: integer('preview_duplicate').notNull(),
    previewInvalid: integer('preview_invalid').notNull(),
    processedRows: integer('processed_rows').notNull().default(0),
    createdCount: integer('created_count').notNull().default(0),
    duplicateCount: integer('duplicate_count').notNull().default(0),
    invalidCount: integer('invalid_count').notNull().default(0),
    errors: jsonb('errors').$type<Array<{ row: number; code: string }>>().notNull().default([]),
    failureCode: text('failure_code'),
    fileExpiresAt: timestamp('file_expires_at', { withTimezone: true }).notNull(),
    fileDeletedAt: timestamp('file_deleted_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    ...timestamps(),
    // Migration 0145 (segment-import-spec.md): the segment this list feeds, and its phone lookups.
    lookupAccountId: uuid('lookup_account_id'),
    segmentId: uuid('segment_id'),
    lookupStatus: text('lookup_status', { enum: SEGMENT_UPLOAD_LOOKUP_STATUSES }),
  },
  (t) => [
    unique('customer_imports_tenant_id_id_key').on(t.tenantId, t.id),
    foreignKey({
      name: 'customer_imports_created_by_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    foreignKey({
      name: 'customer_imports_confirmed_by_fk',
      columns: [t.tenantId, t.confirmedBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    check(
      'customer_imports_confirmed_pair',
      sql`(${t.confirmedBy} IS NULL) = (${t.confirmedAt} IS NULL)`,
    ),
    check(
      'customer_imports_confirmed_by_creator',
      sql`${t.confirmedBy} IS NULL OR ${t.confirmedBy} = ${t.createdBy}`,
    ),
    // customer_imports_lookup_account_fk and customer_imports_segment_fk are in migration 0145 only:
    // both tables are declared further down.
    check(
      'customer_imports_lookup_status',
      sql`${t.lookupStatus} IN (${inList(SEGMENT_UPLOAD_LOOKUP_STATUSES)})`,
    ),
    check(
      'customer_imports_segment_shape',
      sql`(${t.segmentId} IS NULL) = (${t.lookupStatus} IS NULL) AND (${t.segmentId} IS NULL) = (${t.lookupAccountId} IS NULL) AND (${t.segmentId} IS NULL OR ${t.kind} = 'match')`,
    ),
    index('customer_imports_segment_idx')
      .on(t.tenantId, t.segmentId)
      .where(sql`${t.segmentId} IS NOT NULL`),
    check('customer_imports_kind', sql`${t.kind} IN ('create', 'match')`),
    check('customer_imports_status', sql`${t.status} IN (${inList(CUSTOMER_IMPORT_STATUSES)})`),
    check(
      'customer_imports_confirmed_state',
      sql`(${t.status} IN ('running', 'completed', 'failed')) = (${t.confirmedBy} IS NOT NULL)`,
    ),
    check(
      'customer_imports_file_key_prefix',
      sql`starts_with(${t.fileKey}, 'tenants/' || ${t.tenantId} || '/imports/')`,
    ),
    check('customer_imports_file_bytes', sql`${t.fileBytes} BETWEEN 1 AND 5242880`),
    check('customer_imports_row_count', sql`${t.rowCount} BETWEEN 0 AND 5000`),
    check(
      'customer_imports_branch_ids',
      sql`cardinality(${t.branchIds}) <= 200 AND array_position(${t.branchIds}, NULL) IS NULL`,
    ),
    check(
      'customer_imports_preview_counts',
      sql`${t.previewValid} >= 0 AND ${t.previewDuplicate} >= 0 AND ${t.previewInvalid} >= 0`,
    ),
    check(
      'customer_imports_progress_counts',
      sql`${t.processedRows} >= 0 AND ${t.createdCount} >= 0 AND ${t.duplicateCount} >= 0 AND ${t.invalidCount} >= 0`,
    ),
    check(
      'customer_imports_errors',
      sql`jsonb_typeof(${t.errors}) = 'array' AND octet_length(${t.errors}::text) <= 262144`,
    ),
    check('customer_imports_failure_code_format', sql`${t.failureCode} ~ '^[a-z][a-z0-9_]{0,63}$'`),
    check(
      'customer_imports_failure_code_state',
      sql`(${t.status} = 'failed') = (${t.failureCode} IS NOT NULL)`,
    ),
    check(
      'customer_imports_completed_at',
      sql`(${t.status} IN ('completed', 'failed')) = (${t.completedAt} IS NOT NULL)`,
    ),
    check(
      'customer_imports_file_expiry',
      sql`${t.fileExpiresAt} > ${t.createdAt} AND ${t.fileExpiresAt} <= ${t.createdAt} + CASE WHEN ${t.segmentId} IS NULL THEN interval '168 hours' ELSE interval '720 hours' END`,
    ),
    check(
      'customer_imports_file_deleted_state',
      sql`${t.fileDeletedAt} IS NULL OR ${t.status} IN ('completed', 'failed', 'expired')`,
    ),
    check(
      'customer_imports_expired_deleted',
      sql`${t.status} <> 'expired' OR ${t.fileDeletedAt} IS NOT NULL`,
    ),
    check('customer_imports_version', sql`${t.version} >= 1`),
    uniqueIndex('customer_imports_one_running')
      .on(t.tenantId)
      .where(sql`${t.status} = 'running'`),
    index('customer_imports_created_idx').on(t.tenantId, t.createdAt),
    index('customer_imports_creator_idx').on(t.tenantId, t.createdBy, t.createdAt),
    tenantIsolation(),
  ],
).enableRLS();

/** One decision per file row of a match import (migration 0143): ids, codes and field names only. */
export const customerImportRows = pgTable(
  'customer_import_rows',
  {
    tenantId: uuid('tenant_id').notNull(),
    importId: uuid('import_id').notNull(),
    rowNumber: integer('row_number').notNull(),
    outcome: text('outcome', { enum: CUSTOMER_MATCH_OUTCOMES }).notNull(),
    matchedBy: text('matched_by', { enum: CUSTOMER_MATCH_KINDS }),
    reason: text('reason', { enum: CUSTOMER_MATCH_REASONS }),
    customerId: uuid('customer_id'),
    hintCustomerId: uuid('hint_customer_id'),
    filledFields: text('filled_fields').array().notNull().default([]),
    keptFields: text('kept_fields').array().notNull().default([]),
    warning: text('warning', { enum: CUSTOMER_MATCH_WARNINGS }),
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    ...timestamps(),
    lookupAt: timestamp('lookup_at', { withTimezone: true }),
    lookupAttempts: smallint('lookup_attempts').notNull().default(0),
    // What Zalo answered, only while a person decides (needs_review).
    foundUid: text('found_uid'),
    foundGlobalId: text('found_global_id'),
    foundName: text('found_name'),
    candidateIds: uuid('candidate_ids').array(),
  },
  (t) => {
    const matched = sql`(${t.outcome} = 'matched')`;
    const fields = sql.raw(`ARRAY[${CUSTOMER_MATCH_FIELDS.map((f) => `'${f}'`).join(', ')}]`);
    return [
      primaryKey({
        name: 'customer_import_rows_pkey',
        columns: [t.tenantId, t.importId, t.rowNumber],
      }),
      foreignKey({
        name: 'customer_import_rows_import_fk',
        columns: [t.tenantId, t.importId],
        foreignColumns: [customerImports.tenantId, customerImports.id],
      }),
      foreignKey({
        name: 'customer_import_rows_customer_fk',
        columns: [t.tenantId, t.customerId],
        foreignColumns: [customers.tenantId, customers.id],
      }),
      foreignKey({
        name: 'customer_import_rows_hint_fk',
        columns: [t.tenantId, t.hintCustomerId],
        foreignColumns: [customers.tenantId, customers.id],
      }),
      check('customer_import_rows_row_number', sql`${t.rowNumber} BETWEEN 2 AND 1048576`),
      check(
        'customer_import_rows_outcome',
        sql`${t.outcome} IN (${inList(CUSTOMER_MATCH_OUTCOMES)})`,
      ),
      check(
        'customer_import_rows_matched_by',
        sql`${t.matchedBy} IN (${inList(CUSTOMER_MATCH_KINDS)})`,
      ),
      check('customer_import_rows_reason', sql`${t.reason} IN (${inList(CUSTOMER_MATCH_REASONS)})`),
      check(
        'customer_import_rows_matched_shape',
        sql`${matched} = (${t.matchedBy} IS NOT NULL) AND ${matched} = (${t.customerId} IS NOT NULL) AND ${matched} = (${t.reason} IS NULL)`,
      ),
      check(
        'customer_import_rows_hint_shape',
        sql`${t.hintCustomerId} IS NULL OR ${t.outcome} = 'unmatched'`,
      ),
      check(
        'customer_import_rows_applied_shape',
        sql`${t.appliedAt} IS NULL OR ${t.outcome} = 'matched'`,
      ),
      check('customer_import_rows_filled_fields', sql`${t.filledFields} <@ ${fields}`),
      check('customer_import_rows_kept_fields', sql`${t.keptFields} <@ ${fields}`),
      check(
        'customer_import_rows_warning',
        sql`${t.warning} IN (${inList(CUSTOMER_MATCH_WARNINGS)})`,
      ),
      check(
        'customer_import_rows_candidates',
        sql`cardinality(${t.candidateIds}) BETWEEN 2 AND 10 AND array_position(${t.candidateIds}, NULL) IS NULL`,
      ),
      check(
        'customer_import_rows_found_shape',
        sql`${t.foundUid} IS NULL OR ${t.reason} = 'needs_review'`,
      ),
      check(
        'customer_import_rows_found_pair',
        sql`${t.foundUid} IS NOT NULL OR (${t.foundGlobalId} IS NULL AND ${t.foundName} IS NULL)`,
      ),
      index('customer_import_rows_lookup_idx')
        .on(t.tenantId, t.lookupAt)
        .where(sql`${t.lookupAt} IS NOT NULL`),
      index('customer_import_rows_outcome_idx').on(t.tenantId, t.importId, t.outcome, t.rowNumber),
      index('customer_import_rows_customer_idx')
        .on(t.tenantId, t.customerId)
        .where(sql`${t.customerId} IS NOT NULL`),
      index('customer_import_rows_hint_idx')
        .on(t.tenantId, t.hintCustomerId)
        .where(sql`${t.hintCustomerId} IS NOT NULL`),
      tenantIsolation(),
    ];
  },
).enableRLS();

export const CUSTOMER_EXPORT_STATUSES = [
  'pending',
  'running',
  'ready',
  'failed',
  'expired',
] as const;

export const customerExports = pgTable(
  'customer_exports',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    createdBy: uuid('created_by').notNull(),
    status: text('status', { enum: CUSTOMER_EXPORT_STATUSES }).notNull().default('pending'),
    format: text('format').notNull(),
    filter: jsonb('filter').$type<Record<string, unknown>>().notNull(),
    branchIds: uuid('branch_ids').array().notNull(),
    fullPhone: boolean('full_phone').notNull().default(false),
    rowCount: integer('row_count').notNull(),
    fileKey: text('file_key'),
    fileExpiresAt: timestamp('file_expires_at', { withTimezone: true }),
    fileDeletedAt: timestamp('file_deleted_at', { withTimezone: true }),
    failureCode: text('failure_code'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    unique('customer_exports_tenant_id_id_key').on(t.tenantId, t.id),
    foreignKey({
      name: 'customer_exports_created_by_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    check('customer_exports_status', sql`${t.status} IN (${inList(CUSTOMER_EXPORT_STATUSES)})`),
    check('customer_exports_format', sql`${t.format} = 'xlsx'`),
    check(
      'customer_exports_filter',
      sql`jsonb_typeof(${t.filter}) = 'object' AND octet_length(${t.filter}::text) <= 4096 AND NOT (${t.filter} ? 'q')`,
    ),
    check(
      'customer_exports_branch_ids',
      sql`cardinality(${t.branchIds}) BETWEEN 1 AND 200 AND array_position(${t.branchIds}, NULL) IS NULL`,
    ),
    check('customer_exports_full_phone', sql`${t.fullPhone} = false`),
    check('customer_exports_row_count', sql`${t.rowCount} BETWEEN 0 AND 20000`),
    check(
      'customer_exports_file_key_prefix',
      sql`${t.fileKey} IS NULL OR starts_with(${t.fileKey}, 'tenants/' || ${t.tenantId} || '/exports/')`,
    ),
    check('customer_exports_file_pair', sql`(${t.fileKey} IS NULL) = (${t.fileExpiresAt} IS NULL)`),
    check(
      'customer_exports_file_state',
      sql`(${t.status} <> 'pending' OR ${t.fileKey} IS NULL) AND (${t.status} NOT IN ('ready', 'expired') OR ${t.fileKey} IS NOT NULL)`,
    ),
    check(
      'customer_exports_completed_at',
      sql`(${t.status} IN ('ready', 'failed', 'expired')) = (${t.completedAt} IS NOT NULL)`,
    ),
    check('customer_exports_failure_code_format', sql`${t.failureCode} ~ '^[a-z][a-z0-9_]{0,63}$'`),
    check(
      'customer_exports_failure_code_state',
      sql`(${t.status} = 'failed') = (${t.failureCode} IS NOT NULL)`,
    ),
    check(
      'customer_exports_expired_deleted',
      sql`${t.status} <> 'expired' OR ${t.fileDeletedAt} IS NOT NULL`,
    ),
    check('customer_exports_version', sql`${t.version} >= 1`),
    check(
      'customer_exports_ready_expiry',
      sql`${t.status} NOT IN ('ready', 'expired') OR (${t.fileExpiresAt} > ${t.completedAt} AND ${t.fileExpiresAt} <= ${t.completedAt} + interval '24 hours')`,
    ),
    check(
      'customer_exports_file_deleted_state',
      sql`${t.fileDeletedAt} IS NULL OR (${t.fileKey} IS NOT NULL AND ${t.status} IN ('failed', 'expired'))`,
    ),
    index('customer_exports_creator_idx').on(t.tenantId, t.createdBy, t.createdAt),
    tenantIsolation(),
  ],
).enableRLS();

export const customerIdentities = pgTable(
  'customer_identities',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    kind: text('kind', { enum: CUSTOMER_IDENTITY_KINDS }).notNull(),
    channelAccountId: uuid('channel_account_id'),
    value: text('value').notNull(),
    valueBidx: bytea('value_bidx'),
    displayName: text('display_name'),
    ...timestamps(),
    phoneTail: text('phone_tail').generatedAlwaysAs(
      sql`CASE WHEN kind = 'phone' THEN right(value, 4) END`,
    ),
  },
  (t) => [
    unique('customer_identities_tenant_id_id_key').on(t.tenantId, t.id),
    check('customer_identities_kind', sql`${t.kind} IN (${inList(CUSTOMER_IDENTITY_KINDS)})`),
    check(
      'customer_identities_zalo_uid_has_account',
      sql`(${t.kind} = 'zalo_uid') = (${t.channelAccountId} IS NOT NULL)`,
    ),
    check(
      'customer_identities_phone_has_bidx',
      sql`(${t.kind} = 'phone') = (${t.valueBidx} IS NOT NULL)`,
    ),
    check('customer_identities_bidx_length', sql`octet_length(${t.valueBidx}) = 32`),
    check(
      'customer_identities_zalo_uid_value',
      sql`${t.kind} <> 'zalo_uid' OR char_length(${t.value}) BETWEEN 1 AND 128`,
    ),
    check(
      'customer_identities_phone_value',
      sql`${t.kind} <> 'phone' OR ${t.value} ~ '^\\+[1-9][0-9]{6,14}$'`,
    ),
    check(
      'customer_identities_display_name_length',
      sql`char_length(${t.displayName}) BETWEEN 1 AND 2000`,
    ),
    foreignKey({
      name: 'customer_identities_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      name: 'customer_identities_channel_account_fk',
      columns: [t.tenantId, t.channelAccountId],
      foreignColumns: [channelAccounts.tenantId, channelAccounts.id],
    }),
    uniqueIndex('customer_identities_zalo_uid_key')
      .on(t.tenantId, t.channelAccountId, t.value)
      .where(sql`${t.kind} = 'zalo_uid'`),
    uniqueIndex('customer_identities_phone_key')
      .on(t.tenantId, t.valueBidx)
      .where(sql`${t.kind} = 'phone'`),
    index('customer_identities_customer_idx').on(t.tenantId, t.customerId),
    index('customer_identities_phone_tail_idx')
      .on(t.tenantId, t.phoneTail)
      .where(sql`${t.phoneTail} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

// S15-14a, migration 0098; ADR 0003 M13. (tenant_id, global_id) is the lock against two customers
// for one Zalo globalId. spa_app: SELECT/INSERT, UPDATE only customer_id (follows a merge) and updated_at.
export const customerGlobalIds = pgTable(
  'customer_global_ids',
  {
    tenantId: uuid('tenant_id').notNull(),
    globalId: text('global_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    sourceChannelAccountId: uuid('source_channel_account_id').notNull(),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'customer_global_ids_pkey', columns: [t.tenantId, t.globalId] }),
    foreignKey({
      name: 'customer_global_ids_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      name: 'customer_global_ids_account_fk',
      columns: [t.tenantId, t.sourceChannelAccountId],
      foreignColumns: [channelAccounts.tenantId, channelAccounts.id],
    }),
    check('customer_global_ids_value', sql`${t.globalId} ~ '^[A-Za-z0-9_-]{1,128}$'`),
    index('customer_global_ids_customer_idx').on(t.tenantId, t.customerId),
    index('customer_global_ids_account_idx').on(t.tenantId, t.sourceChannelAccountId),
    tenantIsolation(),
  ],
).enableRLS();

// S15-15a, migration 0099: gateway sync projection; API owns customer and exclusion updates.
export const channelContacts = pgTable(
  'channel_contacts',
  {
    id: uuid('id').primaryKey().notNull(),
    tenantId: uuid('tenant_id').notNull(),
    channelAccountId: uuid('channel_account_id').notNull(),
    kind: text('kind', { enum: ['user', 'group'] }).notNull(),
    externalId: text('external_id').notNull(),
    displayName: text('display_name'),
    // S29-01: Zalo alias (tên gợi nhớ) for a friend, per channel account; synced by the gateway.
    aliasName: text('alias_name'),
    // API applies alias_name to customers.nickname and stamps this equal to updated_at.
    aliasSyncedAt: timestamp('alias_synced_at', { withTimezone: true }),
    // When the gateway last saw the alias change: the most recent one names the customer.
    aliasChangedAt: timestamp('alias_changed_at', { withTimezone: true }),
    // Migration 0141: E.164 phone from the friend list (gateway); the API stamps phone_synced_at
    // equal to phone_changed_at once it offered the phone to the linked customer.
    phone: text('phone'),
    phoneChangedAt: timestamp('phone_changed_at', { withTimezone: true }),
    phoneSyncedAt: timestamp('phone_synced_at', { withTimezone: true }),
    globalId: text('global_id'),
    isFriend: boolean('is_friend'),
    // Migration 0151: Zalo's accountStatus from the friend list; 3 = deactivated.
    accountStatus: smallint('account_status'),
    memberCount: integer('member_count'),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }).notNull(),
    goneAt: timestamp('gone_at', { withTimezone: true }),
    historyPulledAt: timestamp('history_pulled_at', { withTimezone: true }),
    excludedAt: timestamp('excluded_at', { withTimezone: true }),
    excludedByUserId: uuid('excluded_by_user_id'),
    customerId: uuid('customer_id'),
    ...timestamps(),
  },
  (t) => [
    unique('channel_contacts_tenant_id_id_key').on(t.tenantId, t.id),
    unique('channel_contacts_account_key').on(t.tenantId, t.channelAccountId, t.kind, t.externalId),
    foreignKey({
      name: 'channel_contacts_account_fk',
      columns: [t.tenantId, t.channelAccountId],
      foreignColumns: [channelAccounts.tenantId, channelAccounts.id],
    }),
    foreignKey({
      name: 'channel_contacts_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      name: 'channel_contacts_excluded_by_fk',
      columns: [t.tenantId, t.excludedByUserId],
      foreignColumns: [users.tenantId, users.id],
    }),
    check('channel_contacts_kind', sql`${t.kind} IN ('user', 'group')`),
    check('channel_contacts_external_id', sql`${t.externalId} ~ '^[0-9A-Za-z_-]{1,64}$'`),
    check('channel_contacts_display_name', sql`char_length(${t.displayName}) <= 2000`),
    check(
      'channel_contacts_alias_name_length',
      sql`${t.aliasName} IS NULL OR (char_length(${t.aliasName}) BETWEEN 1 AND 200 AND btrim(${t.aliasName}) <> '')`,
    ),
    check(
      'channel_contacts_phone',
      sql`${t.phone} IS NULL OR (${t.kind} = 'user' AND ${t.phone} ~ '^\\+[1-9][0-9]{6,14}$')`,
    ),
    check('channel_contacts_global_id', sql`${t.globalId} ~ '^[A-Za-z0-9_-]{1,128}$'`),
    check('channel_contacts_member_count', sql`${t.memberCount} >= 0`),
    check('channel_contacts_account_status', sql`${t.accountStatus} >= 0`),
    check(
      'channel_contacts_kind_shape',
      sql`(${t.kind} = 'user' AND ${t.memberCount} IS NULL AND ${t.historyPulledAt} IS NULL AND ${t.isFriend} IS NOT NULL) OR (${t.kind} = 'group' AND ${t.globalId} IS NULL AND ${t.isFriend} IS NULL AND ${t.customerId} IS NULL)`,
    ),
    check(
      'channel_contacts_exclusion_pair',
      sql`(${t.excludedAt} IS NULL) = (${t.excludedByUserId} IS NULL)`,
    ),
    index('channel_contacts_customer_idx')
      .on(t.tenantId, t.customerId)
      .where(sql`${t.customerId} IS NOT NULL`),
    index('channel_contacts_pending_idx')
      .on(t.tenantId, t.channelAccountId, t.kind)
      .where(sql`${t.customerId} IS NULL AND ${t.excludedAt} IS NULL AND ${t.goneAt} IS NULL`),
    index('channel_contacts_alias_pending_idx')
      .on(t.tenantId, t.channelAccountId, t.id)
      .where(sql`${t.customerId} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

// S26-01a, migration 0118: Zalo avatar source URL + fetch state per channel contact (bytes land in S26-02).
// Trigger channel_avatars_source_change resets the state whenever source_url changes.
export const channelAvatars = pgTable(
  'channel_avatars',
  {
    id: uuid('id').primaryKey().notNull(),
    tenantId: uuid('tenant_id').notNull(),
    channelAccountId: uuid('channel_account_id').notNull(),
    kind: text('kind', { enum: ['user', 'group'] }).notNull(),
    externalId: text('external_id').notNull(),
    sourceUrl: text('source_url'),
    storageKey: text('storage_key'),
    mimeType: text('mime_type'),
    status: text('status', { enum: ['pending', 'stored', 'failed'] })
      .notNull()
      .default('pending'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    unique('channel_avatars_tenant_id_id_key').on(t.tenantId, t.id),
    unique('channel_avatars_account_key').on(t.tenantId, t.channelAccountId, t.kind, t.externalId),
    foreignKey({
      name: 'channel_avatars_account_fk',
      columns: [t.tenantId, t.channelAccountId],
      foreignColumns: [channelAccounts.tenantId, channelAccounts.id],
    }),
    check('channel_avatars_kind', sql`${t.kind} IN ('user', 'group')`),
    check('channel_avatars_external_id', sql`${t.externalId} ~ '^[0-9A-Za-z_-]{1,64}$'`),
    check(
      'channel_avatars_source_url',
      sql`char_length(${t.sourceUrl}) <= 2000 AND ${t.sourceUrl} ~ '^https://'`,
    ),
    check(
      'channel_avatars_storage_key',
      sql`char_length(${t.storageKey}) <= 512 AND starts_with(${t.storageKey}, 'tenants/' || ${t.tenantId}::text || '/avatars/')`,
    ),
    check('channel_avatars_mime_type', sql`${t.mimeType} ~ '^image/(jpeg|png|webp|gif)$'`),
    check('channel_avatars_status', sql`${t.status} IN ('pending', 'stored', 'failed')`),
    check('channel_avatars_attempts', sql`${t.attempts} >= 0`),
    check('channel_avatars_last_error', sql`${t.lastError} ~ '^[a-z_]{1,64}$'`),
    check(
      'channel_avatars_stored_shape',
      sql`${t.status} <> 'stored' OR (${t.sourceUrl} IS NOT NULL AND ${t.storageKey} IS NOT NULL AND ${t.mimeType} IS NOT NULL AND ${t.fetchedAt} IS NOT NULL)`,
    ),
    check(
      'channel_avatars_no_source_shape',
      sql`${t.sourceUrl} IS NOT NULL OR (${t.storageKey} IS NULL AND ${t.mimeType} IS NULL AND ${t.fetchedAt} IS NULL AND ${t.lastError} IS NULL AND ${t.nextAttemptAt} IS NULL AND ${t.status} = 'pending' AND ${t.attempts} = 0)`,
    ),
    index('channel_avatars_due_idx')
      .on(t.tenantId, t.nextAttemptAt)
      .where(sql`${t.sourceUrl} IS NOT NULL AND ${t.status} <> 'stored'`),
    tenantIsolation(),
  ],
).enableRLS();

// S15-09a, migration 0096; ADR 0003 M14/M16. Only spa_app writes lookup/resolution state.
export const zaloProfileLookups = pgTable(
  'zalo_profile_lookups',
  {
    tenantId: uuid('tenant_id').notNull(),
    channelAccountId: uuid('channel_account_id').notNull(),
    uid: text('uid').notNull(),
    status: text('status', { enum: ZALO_PROFILE_LOOKUP_STATUSES }).notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lastError: text('last_error'),
    ...timestamps(),
  },
  (t) => [
    primaryKey({
      name: 'zalo_profile_lookups_pkey',
      columns: [t.tenantId, t.channelAccountId, t.uid],
    }),
    foreignKey({
      name: 'zalo_profile_lookups_account_fk',
      columns: [t.tenantId, t.channelAccountId],
      foreignColumns: [channelAccounts.tenantId, channelAccounts.id],
    }),
    check('zalo_profile_lookups_uid_length', sql`char_length(${t.uid}) BETWEEN 1 AND 128`),
    check(
      'zalo_profile_lookups_status',
      sql`${t.status} IN (${inList(ZALO_PROFILE_LOOKUP_STATUSES)})`,
    ),
    check('zalo_profile_lookups_attempts', sql`${t.attempts} BETWEEN 0 AND 1000`),
    check(
      'zalo_profile_lookups_last_error',
      sql`${t.lastError} IS NULL OR ${t.lastError} ~ '^[a-z_]{1,40}$'`,
    ),
    index('zalo_profile_lookups_due_idx')
      .on(t.tenantId, t.nextAttemptAt)
      .where(sql`${t.status} = 'pending'`),
    tenantIsolation(),
  ],
).enableRLS();

// Reference pairs only: never store a phone number, uid or globalId in a conflict.
export const customerIdentityConflicts = pgTable(
  'customer_identity_conflicts',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    kind: text('kind', { enum: CUSTOMER_IDENTITY_CONFLICT_KINDS }).notNull(),
    customerId: uuid('customer_id').notNull(),
    otherCustomerId: uuid('other_customer_id').notNull(),
    channelAccountId: uuid('channel_account_id'),
    status: text('status', { enum: CUSTOMER_IDENTITY_CONFLICT_STATUSES }).notNull().default('open'),
    ...timestamps(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolvedBy: uuid('resolved_by'),
  },
  (t) => [
    unique('customer_identity_conflicts_tenant_id_id_key').on(t.tenantId, t.id),
    foreignKey({
      name: 'customer_identity_conflicts_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      name: 'customer_identity_conflicts_other_customer_fk',
      columns: [t.tenantId, t.otherCustomerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      name: 'customer_identity_conflicts_account_fk',
      columns: [t.tenantId, t.channelAccountId],
      foreignColumns: [channelAccounts.tenantId, channelAccounts.id],
    }),
    foreignKey({
      name: 'customer_identity_conflicts_resolved_by_fk',
      columns: [t.tenantId, t.resolvedBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    check(
      'customer_identity_conflicts_kind',
      sql`${t.kind} IN (${inList(CUSTOMER_IDENTITY_CONFLICT_KINDS)})`,
    ),
    check(
      'customer_identity_conflicts_status',
      sql`${t.status} IN (${inList(CUSTOMER_IDENTITY_CONFLICT_STATUSES)})`,
    ),
    check('customer_identity_conflicts_distinct', sql`${t.customerId} <> ${t.otherCustomerId}`),
    check(
      'customer_identity_conflicts_resolved_pair',
      sql`(${t.status} = 'resolved') = (${t.resolvedAt} IS NOT NULL)`,
    ),
    uniqueIndex('customer_identity_conflicts_open_key')
      .on(t.tenantId, t.kind, t.customerId, t.otherCustomerId)
      .where(sql`${t.status} = 'open'`),
    index('customer_identity_conflicts_other_customer_idx').on(t.tenantId, t.otherCustomerId),
    tenantIsolation(),
  ],
).enableRLS();

export const customerAssignees = pgTable(
  'customer_assignees',
  {
    tenantId: uuid('tenant_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    userId: uuid('user_id').notNull(),
    kind: text('kind', { enum: CUSTOMER_ASSIGNEE_KINDS }).notNull(),
    assignedBy: uuid('assigned_by'),
    ...timestamps(),
  },
  (t) => [
    primaryKey({
      name: 'customer_assignees_pkey',
      columns: [t.tenantId, t.customerId, t.userId],
    }),
    check('customer_assignees_kind', sql`${t.kind} IN (${inList(CUSTOMER_ASSIGNEE_KINDS)})`),
    foreignKey({
      name: 'customer_assignees_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      name: 'customer_assignees_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    foreignKey({
      name: 'customer_assignees_assigned_by_fk',
      columns: [t.tenantId, t.assignedBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    index('customer_assignees_user_idx').on(t.tenantId, t.userId, t.customerId),
    tenantIsolation(),
  ],
).enableRLS();

export const conversations = pgTable(
  'conversations',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    channelAccountId: uuid('channel_account_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    threadType: text('thread_type', {
      enum: [threadTypeSchema.enum.user, threadTypeSchema.enum.group] as const,
    }).notNull(),
    threadId: text('thread_id').notNull(),
    customerId: uuid('customer_id'),
    title: text('title'),
    status: text('status', { enum: CONVERSATION_STATUSES }).notNull().default('new'),
    statusAt: timestamp('status_at', { withTimezone: true }).notNull(),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }).notNull(),
    lastMessageId: uuid('last_message_id'),
    lastMessagePreview: text('last_message_preview'),
    lastMessageDirection: text('last_message_direction', { enum: MESSAGE_DIRECTIONS }),
    lastInboundAt: timestamp('last_inbound_at', { withTimezone: true }),
    ...timestamps(),
    // Added by migration 0042.
    awaitingReplySince: timestamp('awaiting_reply_since', { withTimezone: true }),
    slaNotifiedSince: timestamp('sla_notified_since', { withTimezone: true }),
  },
  (t) => [
    check(
      'conversations_awaiting_user_only',
      sql`${t.threadType} = 'user' OR ${t.awaitingReplySince} IS NULL`,
    ),
    uniqueIndex('conversations_branch_key').on(t.tenantId, t.id, t.branchId),
    index('conversations_awaiting_idx')
      .on(t.tenantId, t.branchId, t.awaitingReplySince)
      .where(sql`${t.awaitingReplySince} IS NOT NULL`),
    unique('conversations_tenant_id_id_key').on(t.tenantId, t.id),
    uniqueIndex('conversations_message_account_key').on(t.tenantId, t.id, t.channelAccountId),
    unique('conversations_thread_key').on(t.tenantId, t.channelAccountId, t.threadType, t.threadId),
    check(
      'conversations_thread_type',
      sql`${t.threadType} IN (${inList(threadTypeSchema.options)})`,
    ),
    check('conversations_status', sql`${t.status} IN (${inList(CONVERSATION_STATUSES)})`),
    check(
      'conversations_customer_matches_thread',
      sql`(${t.threadType} = 'user') = (${t.customerId} IS NOT NULL)`,
    ),
    check('conversations_title_group_only', sql`${t.threadType} = 'group' OR ${t.title} IS NULL`),
    check('conversations_thread_id_length', sql`char_length(${t.threadId}) BETWEEN 1 AND 128`),
    check('conversations_title_length', sql`char_length(${t.title}) BETWEEN 1 AND 2000`),
    check('conversations_preview_length', sql`char_length(${t.lastMessagePreview}) <= 100`),
    check(
      'conversations_last_direction',
      sql`${t.lastMessageDirection} IN (${inList(MESSAGE_DIRECTIONS)})`,
    ),
    foreignKey({
      name: 'conversations_channel_account_fk',
      columns: [t.tenantId, t.channelAccountId, t.branchId],
      foreignColumns: [channelAccounts.tenantId, channelAccounts.id, channelAccounts.branchId],
    }),
    foreignKey({
      name: 'conversations_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    index('conversations_branch_recent_idx').on(
      t.tenantId,
      t.branchId,
      sql`${t.lastMessageAt} DESC`,
      sql`${t.id} DESC`,
    ),
    index('conversations_recent_idx').on(
      t.tenantId,
      sql`${t.lastMessageAt} DESC`,
      sql`${t.id} DESC`,
    ),
    index('conversations_account_recent_idx').on(
      t.tenantId,
      t.channelAccountId,
      sql`${t.lastMessageAt} DESC`,
      sql`${t.id} DESC`,
    ),
    index('conversations_customer_idx').on(t.tenantId, t.customerId),
    tenantIsolation(),
  ],
).enableRLS();

export const conversationReads = pgTable(
  'conversation_reads',
  {
    tenantId: uuid('tenant_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    userId: uuid('user_id').notNull(),
    lastReadAt: timestamp('last_read_at', { withTimezone: true }).notNull(),
    ...timestamps(),
  },
  (t) => [
    primaryKey({
      name: 'conversation_reads_pkey',
      columns: [t.tenantId, t.conversationId, t.userId],
    }),
    foreignKey({
      name: 'conversation_reads_conversation_fk',
      columns: [t.tenantId, t.conversationId],
      foreignColumns: [conversations.tenantId, conversations.id],
    }),
    foreignKey({
      name: 'conversation_reads_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    index('conversation_reads_user_idx').on(t.tenantId, t.userId),
    tenantIsolation(),
  ],
).enableRLS();

export const customerAssigneeEvents = pgTable(
  'customer_assignee_events',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    userId: uuid('user_id').notNull(),
    kind: text('kind', { enum: CUSTOMER_ASSIGNEE_KINDS }).notNull(),
    action: text('action', { enum: CUSTOMER_ASSIGNEE_EVENT_ACTIONS }).notNull(),
    source: text('source', { enum: CUSTOMER_ASSIGNEE_EVENT_SOURCES }).notNull(),
    actorUserId: uuid('actor_user_id'),
    conversationId: uuid('conversation_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('customer_assignee_events_tenant_id_id_key').on(t.tenantId, t.id),
    check('customer_assignee_events_kind', sql`${t.kind} IN (${inList(CUSTOMER_ASSIGNEE_KINDS)})`),
    check(
      'customer_assignee_events_action',
      sql`${t.action} IN (${inList(CUSTOMER_ASSIGNEE_EVENT_ACTIONS)})`,
    ),
    check(
      'customer_assignee_events_source',
      sql`${t.source} IN (${inList(CUSTOMER_ASSIGNEE_EVENT_SOURCES)})`,
    ),
    check(
      'customer_assignee_events_manager_has_actor',
      sql`${t.source} <> 'manager' OR ${t.actorUserId} IS NOT NULL`,
    ),
    foreignKey({
      name: 'customer_assignee_events_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      name: 'customer_assignee_events_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    foreignKey({
      name: 'customer_assignee_events_actor_fk',
      columns: [t.tenantId, t.actorUserId],
      foreignColumns: [users.tenantId, users.id],
    }),
    foreignKey({
      name: 'customer_assignee_events_conversation_fk',
      columns: [t.tenantId, t.conversationId],
      foreignColumns: [conversations.tenantId, conversations.id],
    }),
    index('customer_assignee_events_customer_recent_idx').on(
      t.tenantId,
      t.customerId,
      t.createdAt.desc(),
    ),
    index('customer_assignee_events_user_idx').on(t.tenantId, t.userId),
    tenantIsolation(),
  ],
).enableRLS();

export const customerMerges = pgTable(
  'customer_merges',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    keptCustomerId: uuid('kept_customer_id').notNull(),
    mergedCustomerId: uuid('merged_customer_id').notNull(),
    // S15-14a, migration 0098: NULL exactly when actor_kind = 'system' (merge by Zalo globalId).
    actorUserId: uuid('actor_user_id'),
    actorKind: text('actor_kind', { enum: ['user', 'system'] })
      .notNull()
      .default('user'),
    moved: jsonb('moved').$type<Record<string, number>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('customer_merges_tenant_id_id_key').on(t.tenantId, t.id),
    unique('customer_merges_merged_once').on(t.tenantId, t.mergedCustomerId),
    check('customer_merges_distinct', sql`${t.keptCustomerId} <> ${t.mergedCustomerId}`),
    check('customer_merges_moved_object', sql`jsonb_typeof(${t.moved}) = 'object'`),
    check('customer_merges_actor_kind', sql`${t.actorKind} IN ('user', 'system')`),
    check(
      'customer_merges_actor_kind_pair',
      sql`(${t.actorKind} = 'system') = (${t.actorUserId} IS NULL)`,
    ),
    foreignKey({
      name: 'customer_merges_kept_fk',
      columns: [t.tenantId, t.keptCustomerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      name: 'customer_merges_merged_fk',
      columns: [t.tenantId, t.mergedCustomerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      name: 'customer_merges_actor_fk',
      columns: [t.tenantId, t.actorUserId],
      foreignColumns: [users.tenantId, users.id],
    }),
    index('customer_merges_kept_recent_idx').on(t.tenantId, t.keptCustomerId, t.createdAt.desc()),
    tenantIsolation(),
  ],
).enableRLS();

// S3-03b, migration 0045. spa_app: SELECT/INSERT tag and field definitions;
// UPDATE only tag name/color/archived_at/updated_at and field label/options/sort_order/archived_at/version/updated_at.
// customer_tags: SELECT/INSERT/DELETE, no UPDATE. customer_notes: SELECT, column INSERT only
// (use raw SQL with id/tenant_id/customer_id/author_user_id/body), UPDATE deleted_at/updated_at only.
// definition_final makes key/type immutable for every role. Notes exclude skin/health data.
export const CUSTOMER_TAG_COLORS = [
  'rose',
  'amber',
  'emerald',
  'sky',
  'violet',
  'slate',
  'orange',
  'teal',
] as const;
export const CUSTOMER_FIELD_TYPES = ['text', 'number', 'date', 'select', 'boolean'] as const;

export const customerTagDefs = pgTable(
  'customer_tag_defs',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    name: text('name').notNull(),
    color: text('color', { enum: CUSTOMER_TAG_COLORS }).notNull(),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    unique('customer_tag_defs_tenant_id_id_key').on(t.tenantId, t.id),
    check('customer_tag_defs_name_length', sql`char_length(${t.name}) BETWEEN 1 AND 40`),
    check('customer_tag_defs_color', sql`${t.color} IN (${inList(CUSTOMER_TAG_COLORS)})`),
    uniqueIndex('customer_tag_defs_name_key').on(t.tenantId, sql`lower(${t.name})`),
    tenantIsolation(),
  ],
).enableRLS();

export const customerTags = pgTable(
  'customer_tags',
  {
    tenantId: uuid('tenant_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    tagId: uuid('tag_id').notNull(),
    createdBy: uuid('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'customer_tags_pkey', columns: [t.tenantId, t.customerId, t.tagId] }),
    foreignKey({
      name: 'customer_tags_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      name: 'customer_tags_tag_fk',
      columns: [t.tenantId, t.tagId],
      foreignColumns: [customerTagDefs.tenantId, customerTagDefs.id],
    }),
    foreignKey({
      name: 'customer_tags_created_by_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    index('customer_tags_tag_idx').on(t.tenantId, t.tagId, t.customerId),
    index('customer_tags_created_by_idx').on(t.tenantId, t.createdBy),
    tenantIsolation(),
  ],
).enableRLS();

export const customerFieldDefs = pgTable(
  'customer_field_defs',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    key: text('key').notNull(),
    label: text('label').notNull(),
    type: text('type', { enum: CUSTOMER_FIELD_TYPES }).notNull(),
    options: jsonb('options').$type<string[]>(),
    sortOrder: integer('sort_order').notNull().default(0),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    unique('customer_field_defs_tenant_id_id_key').on(t.tenantId, t.id),
    unique('customer_field_defs_key').on(t.tenantId, t.key),
    check('customer_field_defs_key_format', sql`${t.key} ~ '^[a-z][a-z0-9_]{1,39}$'`),
    check('customer_field_defs_label_length', sql`char_length(${t.label}) BETWEEN 1 AND 60`),
    check('customer_field_defs_type', sql`${t.type} IN (${inList(CUSTOMER_FIELD_TYPES)})`),
    check(
      'customer_field_defs_options_match_type',
      sql`(${t.type} = 'select') = (${t.options} IS NOT NULL)`,
    ),
    check(
      'customer_field_defs_options_array',
      sql`${t.options} IS NULL OR jsonb_typeof(${t.options}) = 'array'`,
    ),
    check('customer_field_defs_version_positive', sql`${t.version} >= 1`),
    tenantIsolation(),
  ],
).enableRLS();

export const customerNotes = pgTable(
  'customer_notes',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    authorUserId: uuid('author_user_id').notNull(),
    body: text('body').notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    unique('customer_notes_tenant_id_id_key').on(t.tenantId, t.id),
    check('customer_notes_body_length', sql`char_length(${t.body}) BETWEEN 1 AND 4000`),
    foreignKey({
      name: 'customer_notes_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      name: 'customer_notes_author_fk',
      columns: [t.tenantId, t.authorUserId],
      foreignColumns: [users.tenantId, users.id],
    }),
    index('customer_notes_customer_recent_idx').on(
      t.tenantId,
      t.customerId,
      sql`${t.createdAt} DESC`,
      sql`${t.id} DESC`,
    ),
    index('customer_notes_author_idx').on(t.tenantId, t.authorUserId),
    tenantIsolation(),
  ],
).enableRLS();

// S3-11a, migration 0050 (erd.md decision 33): staff entered on customer_id a phone whose blind
// index value_bidx belongs to another customer; the duplicate pair is computed at read time.
// Blind index only, never the phone; never from a Zalo uid (Q-07). Append-only for every role
// (append_only, no_truncate triggers). spa_app: SELECT + column INSERT only (no created_at): use
// raw SQL listing tenant_id/customer_id/value_bidx/created_by, ON CONFLICT DO NOTHING.
export const customerPhoneClaims = pgTable(
  'customer_phone_claims',
  {
    tenantId: uuid('tenant_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    valueBidx: bytea('value_bidx').notNull(),
    createdBy: uuid('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'customer_phone_claims_pkey',
      columns: [t.tenantId, t.customerId, t.valueBidx],
    }),
    check('customer_phone_claims_bidx_length', sql`octet_length(${t.valueBidx}) = 32`),
    foreignKey({
      name: 'customer_phone_claims_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      name: 'customer_phone_claims_created_by_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    index('customer_phone_claims_bidx_idx').on(t.tenantId, t.valueBidx),
    tenantIsolation(),
  ],
).enableRLS();

// S3-04a, migration 0046: both tables are append-only for every role via triggers.
// spa_app has SELECT + column INSERT only: use raw SQL listing columns, excluding created_at.
// body_enc is a platform/crypto envelope bound to customer_clinical_notes.body_enc:<id>.
// Effective consent is the latest row ordered by consents_latest_idx.
// S3 writes only method = 'staff_attested'; Q-28 remains open.
export const CONSENT_KINDS = ['clinical_data'] as const;
export const CONSENT_STATUSES = ['granted', 'withdrawn'] as const;
export const CONSENT_METHODS = ['staff_attested', 'customer_link', 'paper'] as const;
export const CLINICAL_NOTE_KINDS = ['doctor_note', 'session_note'] as const;

export const consents = pgTable(
  'consents',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    kind: text('kind', { enum: CONSENT_KINDS }).notNull(),
    status: text('status', { enum: CONSENT_STATUSES }).notNull(),
    textVersion: text('text_version').notNull(),
    method: text('method', { enum: CONSENT_METHODS }).notNull(),
    recordedBy: uuid('recorded_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    unique('consents_tenant_id_id_key').on(t.tenantId, t.id),
    check('consents_kind', sql`${t.kind} IN ('clinical_data')`),
    check('consents_status', sql`${t.status} IN ('granted','withdrawn')`),
    check('consents_method', sql`${t.method} IN ('staff_attested','customer_link','paper')`),
    check('consents_text_version_length', sql`char_length(${t.textVersion}) BETWEEN 1 AND 40`),
    foreignKey({
      name: 'consents_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      name: 'consents_branch_fk',
      columns: [t.tenantId, t.branchId],
      foreignColumns: [branches.tenantId, branches.id],
    }),
    foreignKey({
      name: 'consents_recorded_by_fk',
      columns: [t.tenantId, t.recordedBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    index('consents_latest_idx').on(
      t.tenantId,
      t.customerId,
      t.kind,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    index('consents_recorded_by_idx').on(t.tenantId, t.recordedBy),
    index('consents_branch_idx').on(t.tenantId, t.branchId),
    tenantIsolation(),
  ],
).enableRLS();

export const customerClinicalNotes = pgTable(
  'customer_clinical_notes',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    kind: text('kind', { enum: CLINICAL_NOTE_KINDS }).notNull(),
    bodyEnc: bytea('body_enc').notNull(),
    keyVersion: integer('key_version').notNull(),
    authorUserId: uuid('author_user_id').notNull(),
    appointmentId: uuid('appointment_id'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    unique('customer_clinical_notes_tenant_id_id_key').on(t.tenantId, t.id),
    check('customer_clinical_notes_kind', sql`${t.kind} IN ('doctor_note','session_note')`),
    check(
      'customer_clinical_notes_body_envelope',
      sql`octet_length(${t.bodyEnc}) BETWEEN 33 AND 16416`,
    ),
    check('customer_clinical_notes_key_version_positive', sql`${t.keyVersion} >= 1`),
    foreignKey({
      name: 'customer_clinical_notes_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      name: 'customer_clinical_notes_branch_fk',
      columns: [t.tenantId, t.branchId],
      foreignColumns: [branches.tenantId, branches.id],
    }),
    foreignKey({
      name: 'customer_clinical_notes_author_fk',
      columns: [t.tenantId, t.authorUserId],
      foreignColumns: [users.tenantId, users.id],
    }),
    // S4-03c, migration 0057: appointments is declared further down; the callback runs lazily.
    foreignKey({
      name: 'customer_clinical_notes_appointment_fk',
      columns: [t.tenantId, t.appointmentId],
      foreignColumns: [appointments.tenantId, appointments.id],
    }),
    index('customer_clinical_notes_customer_recent_idx').on(
      t.tenantId,
      t.customerId,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    index('customer_clinical_notes_author_idx').on(t.tenantId, t.authorUserId),
    index('customer_clinical_notes_branch_idx').on(t.tenantId, t.branchId),
    index('customer_clinical_notes_appointment_idx')
      .on(t.tenantId, t.appointmentId)
      .where(sql`${t.appointmentId} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

// S3-04b, migration 0047. customer_clinical_profiles: one row per customer; spa_app SELECT, column
// INSERT (never version, created_at, updated_at) and UPDATE of the three _enc columns, key_version,
// version, updated_by, updated_at only; no DELETE. Column INSERT: use raw SQL listing columns.
// Each _enc is a platform/crypto envelope bound to customer_clinical_profiles.<column>:<id>;
// key_version applies to all three (rewrite all three when rotating). Optimistic lock:
// UPDATE ... WHERE version = :v (0 rows -> 409), no trigger.
// customer_clinical_photos: metadata plus the object key only (signed URLs of <= 5 minutes are
// issued in S3-12, never stored); spa_app SELECT, column INSERT (no created_at), DELETE, no UPDATE.
// Deleting a photo = DELETE the row in the same transaction as its audit; the object is removed
// after COMMIT through the outbox (S3-12).
export const CLINICAL_PHOTO_KINDS = ['before', 'after'] as const;
export const CLINICAL_PHOTO_MIME_TYPES = ['image/jpeg', 'image/png', 'image/heic'] as const;
export const CLINICAL_PHOTO_MAX_BYTES = 15728640;

export const customerClinicalProfiles = pgTable(
  'customer_clinical_profiles',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    skinConditionEnc: bytea('skin_condition_enc'),
    allergiesEnc: bytea('allergies_enc'),
    contraindicationsEnc: bytea('contraindications_enc'),
    keyVersion: integer('key_version').notNull(),
    version: integer('version').notNull().default(1),
    updatedBy: uuid('updated_by').notNull(),
    ...timestamps(),
  },
  (t) => [
    unique('customer_clinical_profiles_tenant_id_id_key').on(t.tenantId, t.id),
    unique('customer_clinical_profiles_customer_key').on(t.tenantId, t.customerId),
    check(
      'customer_clinical_profiles_skin_condition_envelope',
      sql`${t.skinConditionEnc} IS NULL OR octet_length(${t.skinConditionEnc}) BETWEEN 33 AND 16416`,
    ),
    check(
      'customer_clinical_profiles_allergies_envelope',
      sql`${t.allergiesEnc} IS NULL OR octet_length(${t.allergiesEnc}) BETWEEN 33 AND 16416`,
    ),
    check(
      'customer_clinical_profiles_contraindications_envelope',
      sql`${t.contraindicationsEnc} IS NULL OR octet_length(${t.contraindicationsEnc}) BETWEEN 33 AND 16416`,
    ),
    check('customer_clinical_profiles_key_version_positive', sql`${t.keyVersion} >= 1`),
    check('customer_clinical_profiles_version_positive', sql`${t.version} >= 1`),
    foreignKey({
      name: 'customer_clinical_profiles_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      name: 'customer_clinical_profiles_updated_by_fk',
      columns: [t.tenantId, t.updatedBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    index('customer_clinical_profiles_updated_by_idx').on(t.tenantId, t.updatedBy),
    tenantIsolation(),
  ],
).enableRLS();

export const customerClinicalPhotos = pgTable(
  'customer_clinical_photos',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    kind: text('kind', { enum: CLINICAL_PHOTO_KINDS }).notNull(),
    storageKey: text('storage_key').notNull(),
    mimeType: text('mime_type', { enum: CLINICAL_PHOTO_MIME_TYPES }).notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    takenOn: date('taken_on', { mode: 'string' }),
    uploadedBy: uuid('uploaded_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('customer_clinical_photos_tenant_id_id_key').on(t.tenantId, t.id),
    unique('customer_clinical_photos_storage_key').on(t.tenantId, t.storageKey),
    check('customer_clinical_photos_kind', sql`${t.kind} IN (${inList(CLINICAL_PHOTO_KINDS)})`),
    check(
      'customer_clinical_photos_mime_type',
      sql`${t.mimeType} IN (${inList(CLINICAL_PHOTO_MIME_TYPES)})`,
    ),
    check(
      'customer_clinical_photos_size',
      sql`${t.sizeBytes} BETWEEN 1 AND ${sql.raw(String(CLINICAL_PHOTO_MAX_BYTES))}`,
    ),
    check(
      'customer_clinical_photos_storage_key_prefix',
      sql`${t.storageKey} LIKE 'tenants/' || ${t.tenantId}::text || '/clinical/' || ${t.customerId}::text || '/%' AND char_length(${t.storageKey}) <= 1024 AND position('..' IN ${t.storageKey}) = 0`,
    ),
    foreignKey({
      name: 'customer_clinical_photos_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      name: 'customer_clinical_photos_uploaded_by_fk',
      columns: [t.tenantId, t.uploadedBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    index('customer_clinical_photos_customer_recent_idx').on(
      t.tenantId,
      t.customerId,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    index('customer_clinical_photos_uploaded_by_idx').on(t.tenantId, t.uploadedBy),
    tenantIsolation(),
  ],
).enableRLS();

export const conversationResponseEvents = pgTable(
  'conversation_response_events',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    inboundAt: timestamp('inbound_at', { withTimezone: true }).notNull(),
    respondedAt: timestamp('responded_at', { withTimezone: true }).notNull(),
    responderUserId: uuid('responder_user_id'),
    origin: text('origin', { enum: CONVERSATION_RESPONSE_ORIGINS }).notNull(),
    responseSeconds: integer('response_seconds').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('conversation_response_events_tenant_id_id_key').on(t.tenantId, t.id),
    unique('conversation_response_events_inbound_key').on(
      t.tenantId,
      t.conversationId,
      t.inboundAt,
    ),
    check(
      'conversation_response_events_responded_after_inbound',
      sql`${t.respondedAt} >= ${t.inboundAt}`,
    ),
    check(
      'conversation_response_events_origin',
      sql`${t.origin} IN (${inList(CONVERSATION_RESPONSE_ORIGINS)})`,
    ),
    check(
      'conversation_response_events_responder_staff_only',
      sql`${t.origin} = 'staff' OR ${t.responderUserId} IS NULL`,
    ),
    check(
      'conversation_response_events_response_seconds_nonnegative',
      sql`${t.responseSeconds} >= 0`,
    ),
    foreignKey({
      name: 'conversation_response_events_conversation_fk',
      columns: [t.tenantId, t.conversationId, t.branchId],
      foreignColumns: [conversations.tenantId, conversations.id, conversations.branchId],
    }),
    foreignKey({
      name: 'conversation_response_events_responder_fk',
      columns: [t.tenantId, t.responderUserId],
      foreignColumns: [users.tenantId, users.id],
    }),
    index('conversation_response_events_branch_idx').on(t.tenantId, t.branchId, t.respondedAt),
    index('conversation_response_events_responder_idx').on(
      t.tenantId,
      t.responderUserId,
      t.respondedAt,
    ),
    tenantIsolation(),
  ],
).enableRLS();

// S3-02b, migration 0043. spa_app: SELECT; INSERT on explicit columns only;
// UPDATE deleted_at/updated_at; no DELETE. internal_notes INSERT is column-granted: write with raw SQL.
// body_final refuses body changes for every role; deleted_at_final keeps the first deletion.
export const internalNotes = pgTable(
  'internal_notes',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    authorUserId: uuid('author_user_id').notNull(),
    body: text('body').notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    unique('internal_notes_tenant_id_id_key').on(t.tenantId, t.id),
    check('internal_notes_body_length', sql`char_length(${t.body}) BETWEEN 1 AND 4000`),
    foreignKey({
      name: 'internal_notes_conversation_fk',
      columns: [t.tenantId, t.conversationId, t.branchId],
      foreignColumns: [conversations.tenantId, conversations.id, conversations.branchId],
    }),
    foreignKey({
      name: 'internal_notes_author_fk',
      columns: [t.tenantId, t.authorUserId],
      foreignColumns: [users.tenantId, users.id],
    }),
    index('internal_notes_conversation_recent_idx').on(
      t.tenantId,
      t.conversationId,
      sql`${t.createdAt} DESC`,
      sql`${t.id} DESC`,
    ),
    index('internal_notes_author_idx').on(t.tenantId, t.authorUserId),
    tenantIsolation(),
  ],
).enableRLS();

// spa_app: SELECT, INSERT; no UPDATE or DELETE.
export const internalNoteMentions = pgTable(
  'internal_note_mentions',
  {
    tenantId: uuid('tenant_id').notNull(),
    noteId: uuid('note_id').notNull(),
    userId: uuid('user_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'internal_note_mentions_pkey', columns: [t.tenantId, t.noteId, t.userId] }),
    foreignKey({
      name: 'internal_note_mentions_note_fk',
      columns: [t.tenantId, t.noteId],
      foreignColumns: [internalNotes.tenantId, internalNotes.id],
    }),
    foreignKey({
      name: 'internal_note_mentions_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    index('internal_note_mentions_user_idx').on(t.tenantId, t.userId),
    tenantIsolation(),
  ],
).enableRLS();

// spa_app: SELECT, INSERT, DELETE; UPDATE body/title/updated_at/version only.
// branch_final refuses branch changes, including writes by the owner.
export const quickReplies = pgTable(
  'quick_replies',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    branchId: uuid('branch_id'),
    title: text('title').notNull(),
    body: text('body').notNull(),
    createdBy: uuid('created_by').notNull(),
    version: integer('version').notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    unique('quick_replies_tenant_id_id_key').on(t.tenantId, t.id),
    check('quick_replies_title_length', sql`char_length(${t.title}) BETWEEN 1 AND 100`),
    check('quick_replies_body_length', sql`char_length(${t.body}) BETWEEN 1 AND 2000`),
    check('quick_replies_version_positive', sql`${t.version} >= 1`),
    foreignKey({
      name: 'quick_replies_branch_fk',
      columns: [t.tenantId, t.branchId],
      foreignColumns: [branches.tenantId, branches.id],
    }),
    foreignKey({
      name: 'quick_replies_created_by_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    uniqueIndex('quick_replies_title_key').on(
      t.tenantId,
      sql`COALESCE(${t.branchId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
      sql`lower(${t.title})`,
    ),
    index('quick_replies_branch_idx').on(t.tenantId, t.branchId),
    index('quick_replies_created_by_idx').on(t.tenantId, t.createdBy),
    tenantIsolation(),
  ],
).enableRLS();

export const NOTIFICATION_KINDS = ['mention', 'assigned', 'queue', 'sla'] as const;
// S4-03c, migration 0057 (permissions.md): appointment kinds, written by S4-11 with
// conversation_id null and ref_id = appointment id. Not in packages/shared yet (S4-11).
export const APPOINTMENT_NOTIFICATION_KINDS = [
  'appointment_pending',
  'appointment_pending_overdue',
  'appointment_assigned',
  'appointment_proposal_failed',
] as const;
export const SHIFT_NOTIFICATION_KINDS = [
  'time_off_requested',
  'time_off_decided',
  'shift_changed',
  'appointments_affected',
] as const;
export const CAMPAIGN_NOTIFICATION_KINDS = [
  'campaign_pending_approval',
  'campaign_decided',
  'campaign_auto_paused',
  'campaign_ending',
  'campaign_ended',
] as const;
const INVENTORY_NOTIFICATION_KINDS = ['inventory_alert'] as const;
const ALL_NOTIFICATION_KINDS = [
  ...NOTIFICATION_KINDS,
  ...APPOINTMENT_NOTIFICATION_KINDS,
  ...SHIFT_NOTIFICATION_KINDS,
  ...CAMPAIGN_NOTIFICATION_KINDS,
  ...INVENTORY_NOTIFICATION_KINDS,
] as const;
// spa_app: SELECT, INSERT, DELETE; UPDATE read_at/updated_at only. No copied customer content.
export const notifications = pgTable(
  'notifications',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    userId: uuid('user_id').notNull(),
    kind: text('kind', { enum: ALL_NOTIFICATION_KINDS }).notNull(),
    conversationId: uuid('conversation_id'),
    refId: uuid('ref_id'),
    dedupeKey: text('dedupe_key').notNull(),
    readAt: timestamp('read_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    unique('notifications_tenant_id_id_key').on(t.tenantId, t.id),
    unique('notifications_dedupe_key').on(t.tenantId, t.userId, t.dedupeKey),
    check('notifications_kind', sql`${t.kind} IN (${inList(ALL_NOTIFICATION_KINDS)})`),
    check('notifications_dedupe_key_length', sql`char_length(${t.dedupeKey}) BETWEEN 1 AND 200`),
    foreignKey({
      name: 'notifications_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    foreignKey({
      name: 'notifications_conversation_fk',
      columns: [t.tenantId, t.conversationId],
      foreignColumns: [conversations.tenantId, conversations.id],
    }),
    index('notifications_user_unread_idx').on(
      t.tenantId,
      t.userId,
      t.readAt,
      sql`${t.createdAt} DESC`,
    ),
    index('notifications_conversation_idx').on(t.tenantId, t.conversationId),
    tenantIsolation(),
  ],
).enableRLS();

// S3-05a, migration 0048 (erd.md §12, decision 25). push_subscriptions: one row per device endpoint
// in a tenant. endpoint_enc, p256dh_enc, auth_enc are platform/crypto envelopes (AAD tenant_id + id,
// one key_version for all three); endpoint_bidx = blindIndex('push_endpoint', endpoint) is the
// immutable upsert key: INSERT ... ON CONFLICT (tenant_id, endpoint_bidx) DO UPDATE SET user_id,
// session_id, ... when another user signs in on the device. The (tenant_id, session_id, user_id) FK
// keeps the device bound to the session that registered it; deleting the session cascades. Endpoint
// and keys never reach logs, audit or DTOs. spa_app: SELECT, INSERT, DELETE; UPDATE of every column
// but id, tenant_id, endpoint_bidx, created_at. At most 10 per user (service, S3-14).
export const PUSH_PLATFORMS = ['android', 'ios', 'desktop', 'other'] as const;
export const PUSH_DEVICE_LABEL_MAX = 60;
export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    userId: uuid('user_id').notNull(),
    sessionId: uuid('session_id').notNull(),
    platform: text('platform', { enum: PUSH_PLATFORMS }).notNull(),
    deviceLabel: text('device_label'),
    endpointEnc: bytea('endpoint_enc').notNull(),
    p256dhEnc: bytea('p256dh_enc').notNull(),
    authEnc: bytea('auth_enc').notNull(),
    keyVersion: integer('key_version').notNull(),
    endpointBidx: bytea('endpoint_bidx').notNull(),
    lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
    lastFailureAt: timestamp('last_failure_at', { withTimezone: true }),
    failureCount: integer('failure_count').notNull().default(0),
    ...timestamps(),
  },
  (t) => [
    unique('push_subscriptions_tenant_id_id_key').on(t.tenantId, t.id),
    unique('push_subscriptions_endpoint_key').on(t.tenantId, t.endpointBidx),
    check('push_subscriptions_platform', sql`${t.platform} IN (${inList(PUSH_PLATFORMS)})`),
    check(
      'push_subscriptions_device_label_length',
      sql`char_length(${t.deviceLabel}) BETWEEN 1 AND ${sql.raw(String(PUSH_DEVICE_LABEL_MAX))}`,
    ),
    check(
      'push_subscriptions_endpoint_envelope',
      sql`octet_length(${t.endpointEnc}) BETWEEN 33 AND 16416`,
    ),
    check(
      'push_subscriptions_p256dh_envelope',
      sql`octet_length(${t.p256dhEnc}) BETWEEN 33 AND 16416`,
    ),
    check('push_subscriptions_auth_envelope', sql`octet_length(${t.authEnc}) BETWEEN 33 AND 16416`),
    check('push_subscriptions_endpoint_bidx_length', sql`octet_length(${t.endpointBidx}) = 32`),
    check('push_subscriptions_key_version_positive', sql`${t.keyVersion} >= 1`),
    check('push_subscriptions_failure_count_nonnegative', sql`${t.failureCount} >= 0`),
    foreignKey({
      name: 'push_subscriptions_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    foreignKey({
      name: 'push_subscriptions_session_fk',
      columns: [t.tenantId, t.sessionId, t.userId],
      foreignColumns: [userSessions.tenantId, userSessions.id, userSessions.userId],
    }).onDelete('cascade'),
    index('push_subscriptions_user_idx').on(t.tenantId, t.userId),
    index('push_subscriptions_session_idx').on(t.tenantId, t.sessionId),
    tenantIsolation(),
  ],
).enableRLS();

// S3-05a, migration 0048. One row per user; no row = defaults. Quiet hours are wall-clock times in
// the fixed zone Asia/Ho_Chi_Minh (no zone column) and may cross midnight; quiet_mode 'shift' is for
// S5 (S3 writes 'custom'). quiet_enabled defaults to false (Q-06 proposal, not settled). spa_app:
// SELECT, INSERT; UPDATE of every column but tenant_id, user_id, created_at; no DELETE. The tenant
// privacy mode is tenants.settings push.privacyMode (zod), not a column here.
export const PUSH_NOTIFICATION_KINDS = ['message', 'queue', 'mention', 'assigned', 'sla'] as const;
const PUSH_SETTING_COLUMN_KINDS = [
  ...PUSH_NOTIFICATION_KINDS,
  ...SHIFT_NOTIFICATION_KINDS,
  ...CAMPAIGN_NOTIFICATION_KINDS,
  ...INVENTORY_NOTIFICATION_KINDS,
] as const;
export const QUIET_MODES = ['custom', 'shift'] as const;
export const userNotificationSettings = pgTable(
  'user_notification_settings',
  {
    tenantId: uuid('tenant_id').notNull(),
    userId: uuid('user_id').notNull(),
    pushEnabled: boolean('push_enabled').notNull().default(true),
    kindsDisabled: text('kinds_disabled', { enum: PUSH_SETTING_COLUMN_KINDS })
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    quietEnabled: boolean('quiet_enabled').notNull().default(false),
    quietStart: time('quiet_start'),
    quietEnd: time('quiet_end'),
    quietMode: text('quiet_mode', { enum: QUIET_MODES }).notNull().default('custom'),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'user_notification_settings_pkey', columns: [t.tenantId, t.userId] }),
    check(
      'user_notification_settings_kinds_disabled',
      sql`${t.kindsDisabled} <@ ARRAY[${inList(PUSH_SETTING_COLUMN_KINDS)}]::text[]`,
    ),
    check(
      'user_notification_settings_quiet_window',
      sql`NOT ${t.quietEnabled} OR (${t.quietStart} IS NOT NULL AND ${t.quietEnd} IS NOT NULL AND ${t.quietStart} <> ${t.quietEnd})`,
    ),
    check('user_notification_settings_quiet_mode', sql`${t.quietMode} IN (${inList(QUIET_MODES)})`),
    foreignKey({
      name: 'user_notification_settings_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    tenantIsolation(),
  ],
).enableRLS();

// S2-05a: PARTITION BY RANGE (stream_at) exists only in migration 0034.
// channel_events_raw_yYYYYmMM partitions are created by tenant_partitions_ensure()
// for the previous UTC month, current month + 3; no DEFAULT partition. drizzle-kit must never
// regenerate this table. Every unique constraint includes the partition key.
// Decision 16: stream_at is derived from the Redis entry id, enforced by CHECK.
// Q-23 (a): 30 days; S2-10 drops expired partitions. spa_app has SELECT and
// INSERT on the eight explicit columns only; created_at is server-stamped.
export const channelEventsRaw = pgTable(
  'channel_events_raw',
  {
    id: uuid('id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    channelAccountId: uuid('channel_account_id').notNull(),
    streamId: text('stream_id').notNull(),
    streamAt: timestamp('stream_at', { withTimezone: true }).notNull(),
    eventType: text('event_type').notNull(),
    externalEventId: text('external_event_id'),
    payload: jsonb('payload').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'channel_events_raw_pkey', columns: [t.tenantId, t.id, t.streamAt] }),
    unique('channel_events_raw_stream_key').on(
      t.tenantId,
      t.channelAccountId,
      t.streamId,
      t.streamAt,
    ),
    foreignKey({
      name: 'channel_events_raw_channel_account_fk',
      columns: [t.tenantId, t.channelAccountId],
      foreignColumns: [channelAccounts.tenantId, channelAccounts.id],
    }),
    check('channel_events_raw_stream_id_format', sql`${t.streamId} ~ '^[0-9]{1,15}-[0-9]{1,20}$'`),
    check(
      'channel_events_raw_stream_at_matches_id',
      sql`CASE WHEN ${t.streamId} ~ '^[0-9]{1,15}-[0-9]{1,20}$' THEN extract(epoch FROM ${t.streamAt}) * 1000 = split_part(${t.streamId}, '-', 1)::numeric ELSE false END`,
    ),
    check('channel_events_raw_event_type_format', sql`${t.eventType} ~ '^[a-z][a-z0-9_.]{0,63}$'`),
    check(
      'channel_events_raw_external_event_id_length',
      sql`char_length(${t.externalEventId}) BETWEEN 1 AND 128`,
    ),
    check('channel_events_raw_payload_object', sql`jsonb_typeof(${t.payload}) = 'object'`),
    index('channel_events_raw_external_event_idx').on(
      t.tenantId,
      t.channelAccountId,
      t.externalEventId,
    ),
    tenantIsolation(),
  ],
).enableRLS();

// S2-05b: PARTITION BY RANGE (sent_at) exists only in migration 0035.
// messages_yYYYYmMM partitions cover previous UTC month through current + 3; no DEFAULT.
// tenant_partitions_ensure() verifies cloned triggers and root constraints (including UNIQUE).
// Never regenerate with drizzle-kit. Decisions 8, 9, 17, 18: stable sent_at,
// unpartitioned dedupe keys, immutable origin, set-once recalls and merges.
// spa_app SELECT/INSERT; UPDATE only the migration's explicit columns; no DELETE.
export const MESSAGE_CONTENT_KINDS = [
  'text',
  'sticker',
  'photo',
  'video',
  'file',
  'voice',
  'link',
  'unsupported',
] as const;
export const MESSAGE_SEND_STATUSES = ['queued', 'sent', 'failed', 'unknown'] as const;
export const MESSAGE_SEND_ERRORS: readonly [string, ...string[]] = [
  'channel_removed',
  ...sendErrorCodeSchema.options,
];
export const MESSAGE_KEY_KINDS = ['zalo_msg_id', 'external_message_id', 'cli_msg_id'] as const;
export const messages = pgTable(
  'messages',
  {
    id: uuid('id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }).notNull(),
    conversationId: uuid('conversation_id').notNull(),
    channelAccountId: uuid('channel_account_id').notNull(),
    direction: text('direction', { enum: MESSAGE_DIRECTIONS }).notNull(),
    origin: text('origin', { enum: MESSAGE_ORIGINS }).notNull(),
    msgType: text('msg_type').notNull(),
    contentKind: text('content_kind', { enum: MESSAGE_CONTENT_KINDS }).notNull(),
    text: text('text'),
    quoteMsgId: text('quote_msg_id'),
    senderUid: text('sender_uid'),
    senderName: text('sender_name'),
    zaloMsgId: text('zalo_msg_id'),
    cliMsgId: text('cli_msg_id'),
    externalMessageId: uuid('external_message_id'),
    sendStatus: text('send_status', { enum: MESSAGE_SEND_STATUSES }),
    sendError: text('send_error', { enum: MESSAGE_SEND_ERRORS }),
    sendAttempts: smallint('send_attempts').notNull().default(0),
    sentByUserId: uuid('sent_by_user_id'),
    providerTs: timestamp('provider_ts', { withTimezone: true }),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
    recalledAt: timestamp('recalled_at', { withTimezone: true }),
    mergedIntoId: uuid('merged_into_id'),
    mergedIntoSentAt: timestamp('merged_into_sent_at', { withTimezone: true }),
    ...timestamps(),
    // S2-21c (0040): the shared page of a `link` message; content, not a media source.
    linkUrl: text('link_url'),
    // S35-02 (0148): the SDK's numeric code of the last failed send. The raw value is never in a chat
    // DTO, event, push or audit log; campaign reports return only counts grouped by code.
    sendSdkCode: integer('send_sdk_code'),
  },
  (t) => [
    primaryKey({ name: 'messages_pkey', columns: [t.tenantId, t.id, t.sentAt] }),
    unique('messages_account_target_key').on(t.tenantId, t.id, t.sentAt, t.channelAccountId),
    unique('messages_conversation_target_key').on(
      t.tenantId,
      t.id,
      t.sentAt,
      t.channelAccountId,
      t.conversationId,
    ),
    check(
      'messages_merge_target_pair',
      sql`(${t.mergedIntoId} IS NULL) = (${t.mergedIntoSentAt} IS NULL)`,
    ),
    // DEFERRABLE INITIALLY DEFERRED is hand-written in 0035 (Drizzle cannot express it).
    foreignKey({
      name: 'messages_merged_into_fk',
      columns: [
        t.tenantId,
        t.mergedIntoId,
        t.mergedIntoSentAt,
        t.channelAccountId,
        t.conversationId,
      ],
      foreignColumns: [t.tenantId, t.id, t.sentAt, t.channelAccountId, t.conversationId],
    }),
    check('messages_direction', sql`${t.direction} IN (${inList(MESSAGE_DIRECTIONS)})`),
    check('messages_origin', sql`${t.origin} IN (${inList(MESSAGE_ORIGINS)})`),
    check('messages_content_kind', sql`${t.contentKind} IN (${inList(MESSAGE_CONTENT_KINDS)})`),
    check(
      'messages_link_url',
      sql`${t.linkUrl} IS NULL OR (${t.contentKind} = 'link' AND char_length(${t.linkUrl}) BETWEEN 1 AND 2000 AND ${t.linkUrl} ~* '^https?://')`,
    ),
    check('messages_send_status', sql`${t.sendStatus} IN (${inList(MESSAGE_SEND_STATUSES)})`),
    check('messages_send_error', sql`${t.sendError} IN (${inList(MESSAGE_SEND_ERRORS)})`),
    check(
      'messages_direction_matches_origin',
      sql`(${t.direction} = 'inbound') = (${t.origin} = 'customer')`,
    ),
    check('messages_msg_type_length', sql`char_length(${t.msgType}) BETWEEN 1 AND 2000`),
    check('messages_text_length', sql`char_length(${t.text}) <= 20000`),
    check(
      'messages_send_text_length',
      sql`${t.origin} NOT IN ('staff', 'campaign', 'system') OR char_length(${t.text}) <= 4000`,
    ),
    check('messages_quote_msg_id_length', sql`char_length(${t.quoteMsgId}) BETWEEN 1 AND 128`),
    check('messages_sender_uid_length', sql`char_length(${t.senderUid}) BETWEEN 1 AND 128`),
    check('messages_zalo_msg_id_length', sql`char_length(${t.zaloMsgId}) BETWEEN 1 AND 128`),
    check('messages_cli_msg_id_length', sql`char_length(${t.cliMsgId}) BETWEEN 1 AND 128`),
    check('messages_sender_name_length', sql`char_length(${t.senderName}) BETWEEN 1 AND 2000`),
    check(
      'messages_provider_has_zalo_id',
      sql`(${t.origin} <> 'customer' OR ${t.zaloMsgId} IS NOT NULL) AND (${t.origin} <> 'other_device' OR ${t.zaloMsgId} IS NOT NULL OR ${t.cliMsgId} IS NOT NULL)`,
    ),
    check(
      'messages_external_id_matches_origin',
      sql`(${t.origin} IN ('staff', 'campaign', 'system')) = (${t.externalMessageId} IS NOT NULL)`,
    ),
    check(
      'messages_send_status_matches_external',
      sql`(${t.externalMessageId} IS NULL) = (${t.sendStatus} IS NULL)`,
    ),
    check(
      'messages_send_error_outbound',
      sql`${t.sendError} IS NULL OR ${t.externalMessageId} IS NOT NULL`,
    ),
    check('messages_send_attempts', sql`${t.sendAttempts} >= 0`),
    check(
      'messages_staff_has_user',
      sql`(${t.origin} = 'staff') = (${t.sentByUserId} IS NOT NULL)`,
    ),
    check(
      'messages_merge_other_device',
      sql`${t.mergedIntoId} IS NULL OR (${t.origin} = 'other_device' AND ${t.mergedIntoId} <> ${t.id})`,
    ),
    foreignKey({
      name: 'messages_conversation_fk',
      columns: [t.tenantId, t.conversationId, t.channelAccountId],
      foreignColumns: [conversations.tenantId, conversations.id, conversations.channelAccountId],
    }),
    foreignKey({
      name: 'messages_channel_account_fk',
      columns: [t.tenantId, t.channelAccountId],
      foreignColumns: [channelAccounts.tenantId, channelAccounts.id],
    }),
    foreignKey({
      name: 'messages_sent_by_user_fk',
      columns: [t.tenantId, t.sentByUserId],
      foreignColumns: [users.tenantId, users.id],
    }),
    index('messages_conversation_recent_idx')
      .on(t.tenantId, t.conversationId, sql`${t.sentAt} DESC`, sql`${t.id} DESC`)
      .where(sql`${t.mergedIntoId} IS NULL`),
    index('messages_queued_idx')
      .on(t.tenantId, t.conversationId, t.sentAt)
      .where(sql`${t.sendStatus} = 'queued'`),
    tenantIsolation(),
  ],
).enableRLS();

export const messageKeys = pgTable(
  'message_keys',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    channelAccountId: uuid('channel_account_id').notNull(),
    kind: text('kind', { enum: MESSAGE_KEY_KINDS }).notNull(),
    conversationId: uuid('conversation_id'),
    key: text('key').notNull(),
    messageId: uuid('message_id'),
    messageSentAt: timestamp('message_sent_at', { withTimezone: true }),
    pendingRecallAt: timestamp('pending_recall_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    unique('message_keys_key')
      .on(t.tenantId, t.channelAccountId, t.kind, t.conversationId, t.key)
      .nullsNotDistinct(),
    check('message_keys_kind', sql`${t.kind} IN (${inList(MESSAGE_KEY_KINDS)})`),
    check(
      'message_keys_conversation_for_cli',
      sql`(${t.kind} = 'cli_msg_id') = (${t.conversationId} IS NOT NULL)`,
    ),
    check('message_keys_key_length', sql`char_length(${t.key}) BETWEEN 1 AND 128`),
    check(
      'message_keys_external_id_uuid',
      sql`${t.kind} <> 'external_message_id' OR ${t.key} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`,
    ),
    check('message_keys_target_pair', sql`(${t.messageId} IS NULL) = (${t.messageSentAt} IS NULL)`),
    check(
      'message_keys_target_or_recall',
      sql`${t.messageId} IS NOT NULL OR ${t.pendingRecallAt} IS NOT NULL`,
    ),
    foreignKey({
      name: 'message_keys_channel_account_fk',
      columns: [t.tenantId, t.channelAccountId],
      foreignColumns: [channelAccounts.tenantId, channelAccounts.id],
    }),
    foreignKey({
      name: 'message_keys_conversation_fk',
      columns: [t.tenantId, t.conversationId, t.channelAccountId],
      foreignColumns: [conversations.tenantId, conversations.id, conversations.channelAccountId],
    }),
    foreignKey({
      // DEFERRABLE INITIALLY DEFERRED in 0035: insert the key before its message.
      name: 'message_keys_message_fk',
      columns: [t.tenantId, t.messageId, t.messageSentAt, t.channelAccountId],
      foreignColumns: [messages.tenantId, messages.id, messages.sentAt, messages.channelAccountId],
    }),
    foreignKey({
      // MATCH SIMPLE: conversation is present only for cli_msg_id. Also deferred in 0035.
      name: 'message_keys_message_conversation_fk',
      columns: [t.tenantId, t.messageId, t.messageSentAt, t.channelAccountId, t.conversationId],
      foreignColumns: [
        messages.tenantId,
        messages.id,
        messages.sentAt,
        messages.channelAccountId,
        messages.conversationId,
      ],
    }),
    index('message_keys_message_idx').on(t.tenantId, t.messageId),
    tenantIsolation(),
  ],
).enableRLS();

// S2-05c, erd.md §10: S2-09 writes media metadata. source_url never enters a DTO.
// Migration 0036's media_final trigger (not expressible in Drizzle) keeps stored status/key/time
// final, freezes a non-null thumbnail, and requires attempts to increase for failed -> pending.
// S2-09 must store invalid href as source_url NULL + failed/error_code, preserving the message.
// spa_app SELECT/INSERT; UPDATE only the 13 processing columns in migration 0036; no DELETE.
export const ATTACHMENT_KINDS = ['photo', 'video', 'file', 'voice', 'sticker'] as const;
export const ATTACHMENT_STATUSES = ['pending', 'stored', 'failed'] as const;
export const attachments = pgTable(
  'attachments',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    messageId: uuid('message_id').notNull(),
    messageSentAt: timestamp('message_sent_at', { withTimezone: true }).notNull(),
    position: smallint('position').notNull().default(0),
    kind: text('kind', { enum: ATTACHMENT_KINDS }).notNull(),
    status: text('status', { enum: ATTACHMENT_STATUSES }).notNull().default('pending'),
    errorCode: text('error_code'),
    attempts: smallint('attempts').notNull().default(0),
    sourceUrl: text('source_url'),
    storageKey: text('storage_key'),
    thumbnailKey: text('thumbnail_key'),
    mimeType: text('mime_type'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    fileName: text('file_name'),
    width: integer('width'),
    height: integer('height'),
    durationMs: integer('duration_ms'),
    storedAt: timestamp('stored_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    unique('attachments_message_position_key').on(t.tenantId, t.messageId, t.position),
    foreignKey({
      name: 'attachments_message_fk',
      columns: [t.tenantId, t.messageId, t.messageSentAt],
      foreignColumns: [messages.tenantId, messages.id, messages.sentAt],
    }),
    check('attachments_kind', sql`${t.kind} IN (${inList(ATTACHMENT_KINDS)})`),
    check('attachments_status', sql`${t.status} IN (${inList(ATTACHMENT_STATUSES)})`),
    check('attachments_position', sql`${t.position} BETWEEN 0 AND 99`),
    check('attachments_attempts', sql`${t.attempts} BETWEEN 0 AND 100`),
    check('attachments_error_code', sql`${t.errorCode} ~ '^[a-z0-9_]{1,64}$'`),
    check(
      'attachments_failed_has_error',
      sql`${t.status} <> 'failed' OR ${t.errorCode} IS NOT NULL`,
    ),
    check(
      'attachments_source_url',
      sql`char_length(${t.sourceUrl}) BETWEEN 1 AND 2000 AND ${t.sourceUrl} ~* '^https://'`,
    ),
    check('attachments_source_cleared', sql`${t.status} <> 'stored' OR ${t.sourceUrl} IS NULL`),
    check(
      'attachments_stored_has_key',
      sql`(${t.status} = 'stored') = (${t.storageKey} IS NOT NULL)`,
    ),
    check('attachments_stored_at', sql`(${t.status} = 'stored') = (${t.storedAt} IS NOT NULL)`),
    check(
      'attachments_storage_key_prefix',
      sql`(${t.storageKey} LIKE 'tenants/' || ${t.tenantId}::text || '/media/%' OR ${t.storageKey} LIKE 'tenants/' || ${t.tenantId}::text || '/campaign/%') AND char_length(${t.storageKey}) <= 1024 AND position('..' IN ${t.storageKey}) = 0`,
    ),
    check(
      'attachments_thumbnail_key_prefix',
      sql`${t.thumbnailKey} LIKE 'tenants/' || ${t.tenantId}::text || '/media/%' AND char_length(${t.thumbnailKey}) <= 1024 AND position('..' IN ${t.thumbnailKey}) = 0`,
    ),
    check(
      'attachments_thumbnail_needs_storage',
      sql`${t.thumbnailKey} IS NULL OR ${t.storageKey} IS NOT NULL`,
    ),
    check(
      'attachments_mime_type',
      sql`${t.mimeType} ~ '^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$'`,
    ),
    check(
      'attachments_size',
      sql`${t.sizeBytes} BETWEEN 0 AND ${sql.raw(String(DEFAULT_MEDIA_MAX_BYTES))}`,
    ),
    check('attachments_file_name_length', sql`char_length(${t.fileName}) BETWEEN 1 AND 2000`),
    check('attachments_dimensions', sql`${t.width} >= 0 AND ${t.height} >= 0`),
    check('attachments_duration', sql`${t.durationMs} >= 0`),
    index('attachments_pending_idx')
      .on(t.tenantId, t.status, t.createdAt)
      .where(sql`${t.status} = 'pending'`),
    tenantIsolation(),
  ],
).enableRLS();

// S4-02a, migration 0052 (erd.md §14, decision 34): service catalogue, per-branch services and
// resources. spa_app only: SELECT, INSERT, column UPDATE (erd.md §2.2), no DELETE: services and
// resources are archived, a branch service is disabled. Opening hours, closures and booking
// settings: S4-02a2.
export const BOOKING_RESOURCE_KINDS = ['room', 'bed', 'machine'] as const;
export const BOOKING_CONFIG_STATUSES = ['active', 'archived'] as const;

const branchFk = (name: string, t: { tenantId: AnyPgColumn; branchId: AnyPgColumn }) =>
  foreignKey({
    name,
    columns: [t.tenantId, t.branchId],
    foreignColumns: [branches.tenantId, branches.id],
  });
const durationRange = (c: AnyPgColumn) => sql`${c} BETWEEN 5 AND 600 AND ${c} % 5 = 0`;
const cleanupRange = (c: AnyPgColumn) => sql`${c} BETWEEN 0 AND 120`;
const archivedMatchesStatus = (t: { status: AnyPgColumn; archivedAt: AnyPgColumn }) =>
  sql`(${t.status} = 'archived') = (${t.archivedAt} IS NOT NULL)`;

export const services = pgTable(
  'services',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    name: text('name').notNull(),
    category: text('category'),
    description: text('description'),
    durationMinutes: integer('duration_minutes').notNull(),
    cleanupMinutes: integer('cleanup_minutes').notNull().default(0),
    priceVnd: integer('price_vnd'),
    requiresDoctor: boolean('requires_doctor').notNull().default(false),
    resourceKind: text('resource_kind', { enum: BOOKING_RESOURCE_KINDS }),
    sortOrder: integer('sort_order').notNull().default(0),
    status: text('status', { enum: BOOKING_CONFIG_STATUSES }).notNull().default('active'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    // Optimistic lock (S4-05b, migration 0059): UPDATE ... WHERE version = :v (0 rows -> 409).
    version: integer('version').notNull().default(1),
    // Sample service of the default booking frame (S16-02a, migration 0088); NULL for spa-made services.
    sampleKey: text('sample_key'),
    ...timestamps(),
  },
  (t) => [
    unique('services_tenant_id_id_key').on(t.tenantId, t.id),
    check('services_name_length', sql`char_length(${t.name}) BETWEEN 1 AND 120`),
    check('services_category_length', sql`char_length(${t.category}) BETWEEN 1 AND 60`),
    check('services_description_length', sql`char_length(${t.description}) <= 500`),
    check('services_duration_minutes_range', durationRange(t.durationMinutes)),
    check('services_cleanup_minutes_range', cleanupRange(t.cleanupMinutes)),
    check('services_price_vnd_nonnegative', sql`${t.priceVnd} >= 0`),
    check('services_resource_kind', sql`${t.resourceKind} IN (${inList(BOOKING_RESOURCE_KINDS)})`),
    check('services_status', sql`${t.status} IN (${inList(BOOKING_CONFIG_STATUSES)})`),
    check('services_archived_at_matches_status', archivedMatchesStatus(t)),
    check('services_version_positive', sql`${t.version} >= 1`),
    check('services_sample_key_format', sql`${t.sampleKey} ~ '^[a-z][a-z0-9_]{0,39}$'`),
    uniqueIndex('services_name_key')
      .on(t.tenantId, sql`lower(${t.name})`)
      .where(sql`${t.status} = 'active'`),
    uniqueIndex('services_sample_key')
      .on(t.tenantId, t.sampleKey)
      .where(sql`${t.sampleKey} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

// No row = the branch does not offer the service. Null overrides = the service's own values.
export const branchServices = pgTable(
  'branch_services',
  {
    tenantId: uuid('tenant_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    serviceId: uuid('service_id').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    durationMinutes: integer('duration_minutes'),
    cleanupMinutes: integer('cleanup_minutes'),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'branch_services_pkey', columns: [t.tenantId, t.branchId, t.serviceId] }),
    check('branch_services_duration_minutes_range', durationRange(t.durationMinutes)),
    check('branch_services_cleanup_minutes_range', cleanupRange(t.cleanupMinutes)),
    branchFk('branch_services_branch_fk', t),
    foreignKey({
      name: 'branch_services_service_fk',
      columns: [t.tenantId, t.serviceId],
      foreignColumns: [services.tenantId, services.id],
    }),
    index('branch_services_service_idx').on(t.tenantId, t.serviceId),
    tenantIsolation(),
  ],
).enableRLS();

// branch_id is final (trigger branch_id_final); (tenant_id, branch_id, id) is the FK target of
// appointments and holds (S4-03).
export const resources = pgTable(
  'resources',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    name: text('name').notNull(),
    kind: text('kind', { enum: BOOKING_RESOURCE_KINDS }).notNull(),
    capacity: integer('capacity').notNull().default(1),
    status: text('status', { enum: BOOKING_CONFIG_STATUSES }).notNull().default('active'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    // Optimistic lock (S4-05b, migration 0059).
    version: integer('version').notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    unique('resources_tenant_id_id_key').on(t.tenantId, t.id),
    unique('resources_tenant_id_branch_id_id_key').on(t.tenantId, t.branchId, t.id),
    check('resources_name_length', sql`char_length(${t.name}) BETWEEN 1 AND 100`),
    check('resources_kind', sql`${t.kind} IN (${inList(BOOKING_RESOURCE_KINDS)})`),
    check('resources_capacity_range', sql`${t.capacity} BETWEEN 1 AND 20`),
    check('resources_status', sql`${t.status} IN (${inList(BOOKING_CONFIG_STATUSES)})`),
    check('resources_archived_at_matches_status', archivedMatchesStatus(t)),
    check('resources_version_positive', sql`${t.version} >= 1`),
    branchFk('resources_branch_fk', t),
    uniqueIndex('resources_name_key')
      .on(t.tenantId, t.branchId, sql`lower(${t.name})`)
      .where(sql`${t.status} = 'active'`),
    tenantIsolation(),
  ],
).enableRLS();

// S4-02a2, migration 0053 (erd.md §14, decision 35): branch opening hours, closures and booking
// settings. spa_app only: SELECT, INSERT, column UPDATE (erd.md §2.2); DELETE only on opening
// hours and closures. Opening hours are wall-clock Asia/Ho_Chi_Minh; their no_overlap trigger
// needs the branch's branch_booking_settings row (P0002) and refuses an overlapping range of the
// same weekday (23P01). auto_approve is held false by a CHECK (US-BKG-18).
export const SLOT_STEP_MINUTES = [5, 10, 15, 30, 60] as const;

// No row = the defaults below. Its row lock serializes writers of the branch's opening hours.
export const branchBookingSettings = pgTable(
  'branch_booking_settings',
  {
    tenantId: uuid('tenant_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    minLeadMinutes: integer('min_lead_minutes').notNull().default(60),
    maxAdvanceDays: integer('max_advance_days').notNull().default(14),
    slotStepMinutes: integer('slot_step_minutes').notNull().default(15),
    autoApprove: boolean('auto_approve').notNull().default(false),
    // Optimistic lock (S4-05b, migration 0059), shared by the settings, the branch's opening hours
    // and its closures.
    version: integer('version').notNull().default(1),
    ...timestamps(),
    useShifts: boolean('use_shifts').notNull().default(false),
  },
  (t) => [
    primaryKey({ name: 'branch_booking_settings_pkey', columns: [t.tenantId, t.branchId] }),
    check(
      'branch_booking_settings_min_lead_minutes_range',
      sql`${t.minLeadMinutes} BETWEEN 0 AND 10080`,
    ),
    check(
      'branch_booking_settings_max_advance_days_range',
      sql`${t.maxAdvanceDays} BETWEEN 1 AND 90`,
    ),
    check(
      'branch_booking_settings_slot_step_minutes',
      sql`${t.slotStepMinutes} IN (${sql.raw(SLOT_STEP_MINUTES.join(', '))})`,
    ),
    check('branch_booking_settings_auto_approve_off', sql`${t.autoApprove} = false`),
    check('branch_booking_settings_version_positive', sql`${t.version} >= 1`),
    check(
      'branch_booking_settings_lead_within_advance',
      sql`${t.minLeadMinutes} < ${t.maxAdvanceDays} * 1440`,
    ),
    branchFk('branch_booking_settings_branch_fk', t),
    tenantIsolation(),
  ],
).enableRLS();

// weekday: ISO 1 = Monday ... 7 = Sunday. No row for a weekday = closed that day.
export const branchOpeningHours = pgTable(
  'branch_opening_hours',
  {
    tenantId: uuid('tenant_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    weekday: smallint('weekday').notNull(),
    opensAt: time('opens_at').notNull(),
    closesAt: time('closes_at').notNull(),
    ...timestamps(),
  },
  (t) => [
    primaryKey({
      name: 'branch_opening_hours_pkey',
      columns: [t.tenantId, t.branchId, t.weekday, t.opensAt],
    }),
    check('branch_opening_hours_weekday_range', sql`${t.weekday} BETWEEN 1 AND 7`),
    check('branch_opening_hours_span', sql`${t.opensAt} < ${t.closesAt}`),
    branchFk('branch_opening_hours_branch_fk', t),
    tenantIsolation(),
  ],
).enableRLS();

// reason is free text: never in logs, audit, outbox or push.
export const branchClosures = pgTable(
  'branch_closures',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    closedOn: date('closed_on').notNull(),
    reason: text('reason'),
    ...timestamps(),
  },
  (t) => [
    unique('branch_closures_tenant_id_id_key').on(t.tenantId, t.id),
    unique('branch_closures_branch_day_key').on(t.tenantId, t.branchId, t.closedOn),
    check('branch_closures_reason_length', sql`char_length(${t.reason}) <= 200`),
    branchFk('branch_closures_branch_fk', t),
    tenantIsolation(),
  ],
).enableRLS();

// S4-02b, migration 0054 (erd.md §14, decision 34): performers per branch and their skills.
// spa_app only (erd.md §2.2): branch_performers SELECT, INSERT, UPDATE of is_doctor, status,
// updated_at (no DELETE); staff_skills SELECT, INSERT, DELETE (no UPDATE). Triggers keep the
// doctor-only rule (23514, PERFORMER_NOT_QUALIFIED): staff_skills.doctor_only on INSERT,
// branch_performers.doctor_flag on is_doctor true -> false, services.doctor_flag on
// requires_doctor false -> true; locks always services, then branch_performers.
export const BRANCH_PERFORMER_STATUSES = ['active', 'inactive'] as const;

// The anti-overlap lock point of S4-03 (decision 34). Availability also needs users.status and a
// role at the branch, read at query time.
export const branchPerformers = pgTable(
  'branch_performers',
  {
    tenantId: uuid('tenant_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    userId: uuid('user_id').notNull(),
    isDoctor: boolean('is_doctor').notNull().default(false),
    status: text('status', { enum: BRANCH_PERFORMER_STATUSES }).notNull().default('active'),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'branch_performers_pkey', columns: [t.tenantId, t.branchId, t.userId] }),
    check('branch_performers_status', sql`${t.status} IN (${inList(BRANCH_PERFORMER_STATUSES)})`),
    branchFk('branch_performers_branch_fk', t),
    foreignKey({
      name: 'branch_performers_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    index('branch_performers_user_idx').on(t.tenantId, t.userId),
    tenantIsolation(),
  ],
).enableRLS();

// No row = the performer does not do the service at that branch.
export const staffSkills = pgTable(
  'staff_skills',
  {
    tenantId: uuid('tenant_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    userId: uuid('user_id').notNull(),
    serviceId: uuid('service_id').notNull(),
    ...timestamps(),
  },
  (t) => [
    primaryKey({
      name: 'staff_skills_pkey',
      columns: [t.tenantId, t.branchId, t.userId, t.serviceId],
    }),
    foreignKey({
      name: 'staff_skills_performer_fk',
      columns: [t.tenantId, t.branchId, t.userId],
      foreignColumns: [
        branchPerformers.tenantId,
        branchPerformers.branchId,
        branchPerformers.userId,
      ],
    }),
    foreignKey({
      name: 'staff_skills_service_fk',
      columns: [t.tenantId, t.serviceId],
      foreignColumns: [services.tenantId, services.id],
    }),
    index('staff_skills_service_idx').on(t.tenantId, t.serviceId),
    tenantIsolation(),
  ],
).enableRLS();

// S5-02a, migration 0061: archive templates and replace segments. SQL enforces no_overlap.
const SHIFT_TEMPLATE_STATUSES = ['active', 'archived'] as const;
export const SHIFT_TEMPLATE_PRESET_KEYS = ['full_day', 'morning', 'afternoon'] as const;

export const shiftTemplates = pgTable(
  'shift_templates',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    name: text('name').notNull(),
    status: text('status', { enum: SHIFT_TEMPLATE_STATUSES }).notNull().default('active'),
    presetKey: text('preset_key'),
    version: integer('version').notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    unique('shift_templates_tenant_id_id_key').on(t.tenantId, t.id),
    unique('shift_templates_tenant_id_id_branch_id_key').on(t.tenantId, t.id, t.branchId),
    branchFk('shift_templates_branch_fk', t),
    check('shift_templates_name_length', sql`char_length(${t.name}) BETWEEN 1 AND 60`),
    check('shift_templates_status', sql`${t.status} IN (${inList(SHIFT_TEMPLATE_STATUSES)})`),
    check(
      'shift_templates_preset_key_value',
      sql`${t.presetKey} IN (${inList(SHIFT_TEMPLATE_PRESET_KEYS)})`,
    ),
    check('shift_templates_version_positive', sql`${t.version} >= 1`),
    index('shift_templates_branch_idx').on(t.tenantId, t.branchId),
    uniqueIndex('shift_templates_active_name_key')
      .on(t.tenantId, t.branchId, sql`lower(${t.name})`)
      .where(sql`${t.status} = 'active'`),
    uniqueIndex('shift_templates_preset_key')
      .on(t.tenantId, t.branchId, t.presetKey)
      .where(sql`${t.presetKey} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

export const shiftTemplateSegments = pgTable(
  'shift_template_segments',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    templateId: uuid('template_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    position: smallint('position').notNull(),
    startsLocal: time('starts_local').notNull(),
    endsLocal: time('ends_local').notNull(),
    ...timestamps(),
  },
  (t) => [
    unique('shift_template_segments_tenant_id_id_key').on(t.tenantId, t.id),
    foreignKey({
      name: 'shift_template_segments_template_fk',
      columns: [t.tenantId, t.templateId, t.branchId],
      foreignColumns: [shiftTemplates.tenantId, shiftTemplates.id, shiftTemplates.branchId],
    }),
    unique('shift_template_segments_position_key').on(t.tenantId, t.templateId, t.position),
    check('shift_template_segments_position_positive', sql`${t.position} >= 1`),
    check('shift_template_segments_range', sql`${t.startsLocal} < ${t.endsLocal}`),
    check('shift_template_segments_ends_before_midnight', sql`${t.endsLocal} < time '24:00'`),
    check(
      'shift_template_segments_starts_step',
      sql`extract(second FROM ${t.startsLocal}) = 0 AND extract(minute FROM ${t.startsLocal})::int % 5 = 0`,
    ),
    check(
      'shift_template_segments_ends_step',
      sql`extract(second FROM ${t.endsLocal}) = 0 AND extract(minute FROM ${t.endsLocal})::int % 5 = 0`,
    ),
    index('shift_template_segments_template_idx').on(t.tenantId, t.templateId, t.branchId),
    tenantIsolation(),
  ],
).enableRLS();

// S5-02b, migration 0062: one segment per row. The scheduling service checks overlaps.
export const shifts = pgTable(
  'shifts',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    userId: uuid('user_id').notNull(),
    templateId: uuid('template_id'),
    workDate: date('work_date').notNull(),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    createdBy: uuid('created_by').notNull(),
    version: integer('version').notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    unique('shifts_tenant_id_id_key').on(t.tenantId, t.id),
    branchFk('shifts_branch_fk', t),
    foreignKey({
      name: 'shifts_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    foreignKey({
      name: 'shifts_template_fk',
      columns: [t.tenantId, t.templateId, t.branchId],
      foreignColumns: [shiftTemplates.tenantId, shiftTemplates.id, shiftTemplates.branchId],
    }),
    foreignKey({
      name: 'shifts_created_by_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    check('shifts_range', sql`${t.startsAt} < ${t.endsAt}`),
    check('shifts_starts_step', sql`extract(epoch FROM ${t.startsAt}) % 300 = 0`),
    check('shifts_ends_step', sql`extract(epoch FROM ${t.endsAt}) % 300 = 0`),
    check(
      'shifts_work_date_start',
      sql`${t.workDate} = (${t.startsAt} AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`,
    ),
    check(
      'shifts_work_date_end',
      sql`${t.workDate} = (${t.endsAt} AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`,
    ),
    check('shifts_version_positive', sql`${t.version} >= 1`),
    index('shifts_user_starts_idx').on(t.tenantId, t.userId, t.startsAt),
    index('shifts_branch_starts_idx').on(t.tenantId, t.branchId, t.startsAt),
    index('shifts_performer_idx').on(t.tenantId, t.branchId, t.userId),
    index('shifts_template_idx')
      .on(t.tenantId, t.templateId, t.branchId)
      .where(sql`${t.templateId} IS NOT NULL`),
    index('shifts_created_by_idx').on(t.tenantId, t.createdBy),
    tenantIsolation(),
  ],
).enableRLS();

// S16-04a, migration 0089: seven weekly defaults per branch/user; NULL template is a day off.
// Membership is checked by staff_weekly_schedule_apply; rows remain when the role is removed.
export const staffWeeklySchedules = pgTable(
  'staff_weekly_schedules',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    userId: uuid('user_id').notNull(),
    weekday: smallint('weekday').notNull(),
    templateId: uuid('template_id'),
    version: integer('version').notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    unique('staff_weekly_schedules_tenant_id_id_key').on(t.tenantId, t.id),
    unique('staff_weekly_schedules_day_key').on(t.tenantId, t.branchId, t.userId, t.weekday),
    branchFk('staff_weekly_schedules_branch_fk', t),
    foreignKey({
      name: 'staff_weekly_schedules_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    foreignKey({
      name: 'staff_weekly_schedules_template_fk',
      columns: [t.tenantId, t.templateId, t.branchId],
      foreignColumns: [shiftTemplates.tenantId, shiftTemplates.id, shiftTemplates.branchId],
    }),
    check('staff_weekly_schedules_weekday', sql`${t.weekday} BETWEEN 1 AND 7`),
    check('staff_weekly_schedules_version_positive', sql`${t.version} >= 1`),
    index('staff_weekly_schedules_user_idx').on(t.tenantId, t.userId),
    index('staff_weekly_schedules_template_idx')
      .on(t.tenantId, t.templateId, t.branchId)
      .where(sql`${t.templateId} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

// S5-03a, migration 0063 (erd.md §15): time-off and shift-swap requests retain their own history.
// Service code owns overlap/state-transition rules; histories omit notes and are append-only.
const REQUEST_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;

export const timeOffRequests = pgTable(
  'time_off_requests',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    userId: uuid('user_id').notNull(),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    allDay: boolean('all_day').notNull().default(false),
    reason: text('reason'),
    status: text('status', { enum: REQUEST_STATUSES }).notNull().default('pending'),
    requestedBy: uuid('requested_by').notNull(),
    decidedBy: uuid('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decisionReason: text('decision_reason'),
    version: integer('version').notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    unique('time_off_requests_tenant_id_id_key').on(t.tenantId, t.id),
    branchFk('time_off_requests_branch_fk', t),
    foreignKey({
      name: 'time_off_requests_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    foreignKey({
      name: 'time_off_requests_requested_by_fk',
      columns: [t.tenantId, t.requestedBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    foreignKey({
      name: 'time_off_requests_decided_by_fk',
      columns: [t.tenantId, t.decidedBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    check('time_off_requests_range', sql`${t.startsAt} < ${t.endsAt}`),
    check('time_off_requests_reason_length', sql`char_length(${t.reason}) <= 500`),
    check('time_off_requests_status', sql`${t.status} IN (${inList(REQUEST_STATUSES)})`),
    check('time_off_requests_decision_reason_length', sql`char_length(${t.decisionReason}) <= 200`),
    check(
      'time_off_requests_decision_reason_rejected',
      sql`${t.decisionReason} IS NULL OR ${t.status} = 'rejected'`,
    ),
    check('time_off_requests_version_positive', sql`${t.version} >= 1`),
    check(
      'time_off_requests_decision_fields_pair',
      sql`(${t.decidedBy} IS NULL) = (${t.decidedAt} IS NULL)`,
    ),
    check(
      'time_off_requests_decision_status_pair',
      sql`(${t.status} IN ('approved','rejected')) = (${t.decidedBy} IS NOT NULL)`,
    ),
    index('time_off_requests_active_user_starts_idx')
      .on(t.tenantId, t.userId, t.startsAt)
      .where(sql`${t.status} IN ('pending','approved')`),
    index('time_off_requests_branch_status_starts_idx').on(
      t.tenantId,
      t.branchId,
      t.status,
      t.startsAt,
    ),
    index('time_off_requests_performer_idx').on(t.tenantId, t.branchId, t.userId),
    index('time_off_requests_user_idx').on(t.tenantId, t.userId),
    index('time_off_requests_requested_by_idx').on(t.tenantId, t.requestedBy),
    index('time_off_requests_decided_by_idx')
      .on(t.tenantId, t.decidedBy)
      .where(sql`${t.decidedBy} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

export const shiftSwapRequests = pgTable(
  'shift_swap_requests',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    userId: uuid('user_id').notNull(),
    sourceWorkDate: date('source_work_date').notNull(),
    targetWorkDate: date('target_work_date').notNull(),
    targetTemplateId: uuid('target_template_id').notNull(),
    reason: text('reason'),
    status: text('status', { enum: REQUEST_STATUSES }).notNull().default('pending'),
    decidedBy: uuid('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decisionReason: text('decision_reason'),
    version: integer('version').notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    unique('shift_swap_requests_tenant_id_id_key').on(t.tenantId, t.id),
    branchFk('shift_swap_requests_branch_fk', t),
    foreignKey({
      name: 'shift_swap_requests_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    foreignKey({
      name: 'shift_swap_requests_target_template_fk',
      columns: [t.tenantId, t.targetTemplateId, t.branchId],
      foreignColumns: [shiftTemplates.tenantId, shiftTemplates.id, shiftTemplates.branchId],
    }),
    foreignKey({
      name: 'shift_swap_requests_decided_by_fk',
      columns: [t.tenantId, t.decidedBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    check('shift_swap_requests_reason_length', sql`char_length(${t.reason}) <= 500`),
    check('shift_swap_requests_status', sql`${t.status} IN (${inList(REQUEST_STATUSES)})`),
    check(
      'shift_swap_requests_decision_reason_length',
      sql`char_length(${t.decisionReason}) <= 200`,
    ),
    check(
      'shift_swap_requests_decision_reason_rejected',
      sql`${t.decisionReason} IS NULL OR ${t.status} = 'rejected'`,
    ),
    check('shift_swap_requests_version_positive', sql`${t.version} >= 1`),
    check(
      'shift_swap_requests_decision_fields_pair',
      sql`(${t.decidedBy} IS NULL) = (${t.decidedAt} IS NULL)`,
    ),
    check(
      'shift_swap_requests_decision_status_pair',
      sql`(${t.status} IN ('approved','rejected')) = (${t.decidedBy} IS NOT NULL)`,
    ),
    index('shift_swap_requests_source_idx').on(t.tenantId, t.branchId, t.userId, t.sourceWorkDate),
    index('shift_swap_requests_user_idx').on(t.tenantId, t.userId),
    index('shift_swap_requests_target_template_idx').on(t.tenantId, t.targetTemplateId, t.branchId),
    index('shift_swap_requests_target_status_idx').on(
      t.tenantId,
      t.branchId,
      t.status,
      t.targetWorkDate,
    ),
    index('shift_swap_requests_decided_by_idx')
      .on(t.tenantId, t.decidedBy)
      .where(sql`${t.decidedBy} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

const requestHistoryStatusCheck = (column: AnyPgColumn) =>
  sql`${column} IN (${inList(REQUEST_STATUSES)})`;

export const timeOffRequestHistory = pgTable(
  'time_off_request_history',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    requestId: uuid('request_id').notNull(),
    fromStatus: text('from_status', { enum: REQUEST_STATUSES }),
    toStatus: text('to_status', { enum: REQUEST_STATUSES }).notNull(),
    actorUserId: uuid('actor_user_id'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    unique('time_off_request_history_tenant_id_id_key').on(t.tenantId, t.id),
    check('time_off_request_history_from_status', requestHistoryStatusCheck(t.fromStatus)),
    check('time_off_request_history_to_status', requestHistoryStatusCheck(t.toStatus)),
    foreignKey({
      name: 'time_off_request_history_request_fk',
      columns: [t.tenantId, t.requestId],
      foreignColumns: [timeOffRequests.tenantId, timeOffRequests.id],
    }),
    foreignKey({
      name: 'time_off_request_history_actor_fk',
      columns: [t.tenantId, t.actorUserId],
      foreignColumns: [users.tenantId, users.id],
    }),
    index('time_off_request_history_request_idx').on(t.tenantId, t.requestId, t.createdAt, t.id),
    index('time_off_request_history_actor_idx')
      .on(t.tenantId, t.actorUserId)
      .where(sql`${t.actorUserId} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

export const shiftSwapRequestHistory = pgTable(
  'shift_swap_request_history',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    requestId: uuid('request_id').notNull(),
    fromStatus: text('from_status', { enum: REQUEST_STATUSES }),
    toStatus: text('to_status', { enum: REQUEST_STATUSES }).notNull(),
    actorUserId: uuid('actor_user_id'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    unique('shift_swap_request_history_tenant_id_id_key').on(t.tenantId, t.id),
    check('shift_swap_request_history_from_status', requestHistoryStatusCheck(t.fromStatus)),
    check('shift_swap_request_history_to_status', requestHistoryStatusCheck(t.toStatus)),
    foreignKey({
      name: 'shift_swap_request_history_request_fk',
      columns: [t.tenantId, t.requestId],
      foreignColumns: [shiftSwapRequests.tenantId, shiftSwapRequests.id],
    }),
    foreignKey({
      name: 'shift_swap_request_history_actor_fk',
      columns: [t.tenantId, t.actorUserId],
      foreignColumns: [users.tenantId, users.id],
    }),
    index('shift_swap_request_history_request_idx').on(t.tenantId, t.requestId, t.createdAt, t.id),
    index('shift_swap_request_history_actor_idx')
      .on(t.tenantId, t.actorUserId)
      .where(sql`${t.actorUserId} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

// S4-03a, migration 0055 (erd.md §14, decisions 34, 36): appointments and their append-only status
// history. spa_app only (erd.md §2.2): appointments SELECT, INSERT, UPDATE of the 14 mutable
// columns (no DELETE); keys_final (refuse_column_change) keeps customer_id, branch_id, service_id,
// source, booking_link_id and created_by final for every role. History: SELECT, INSERT by column
// (created_at is clock_timestamp()), append_only for every role. No anti-overlap constraint in the
// database: S4-06 locks resources and branch_performers rows, then checks overlap.
// customer_note, internal_note, reason and contact_* never go to logs, audit, outbox or push.
export const APPOINTMENT_STATUSES = [
  'pending',
  'proposed',
  'confirmed',
  'rejected',
  'checked_in',
  'in_progress',
  'completed',
  'cancelled',
  'no_show',
] as const;
export const APPOINTMENT_ACTOR_KINDS = ['user', 'customer', 'system'] as const;
const performerFk = (
  name: string,
  t: { tenantId: AnyPgColumn; branchId: AnyPgColumn },
  col: AnyPgColumn,
) =>
  foreignKey({
    name,
    columns: [t.tenantId, t.branchId, col],
    foreignColumns: [branchPerformers.tenantId, branchPerformers.branchId, branchPerformers.userId],
  });

// booking_link_id: FK (tenant_id, booking_link_id, branch_id) to booking_links, added in 0056
// (S4-03b); declared below in the callback, which Drizzle evaluates lazily (bookingLinks is defined
// after this table). The callback's explicit return type breaks the TypeScript inference cycle
// appointments -> bookingLinks -> appointments.
export const appointments = pgTable(
  'appointments',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    serviceId: uuid('service_id').notNull(),
    performerUserId: uuid('performer_user_id'),
    preferredPerformerUserId: uuid('preferred_performer_user_id'),
    resourceId: uuid('resource_id'),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    blockedUntil: timestamp('blocked_until', { withTimezone: true }).notNull(),
    proposedStartsAt: timestamp('proposed_starts_at', { withTimezone: true }),
    proposedEndsAt: timestamp('proposed_ends_at', { withTimezone: true }),
    proposedExpiresAt: timestamp('proposed_expires_at', { withTimezone: true }),
    status: text('status', { enum: APPOINTMENT_STATUSES }).notNull(),
    source: text('source', { enum: APPOINTMENT_SOURCES }).notNull(),
    bookingLinkId: uuid('booking_link_id'),
    createdBy: uuid('created_by'),
    customerNote: text('customer_note'),
    internalNote: text('internal_note'),
    contactName: text('contact_name'),
    contactPhoneE164: text('contact_phone_e164'),
    consentTextVersion: text('consent_text_version'),
    consentedAt: timestamp('consented_at', { withTimezone: true }),
    customerNotNotified: boolean('customer_not_notified').notNull().default(false),
    idempotencyKey: text('idempotency_key'),
    version: integer('version').notNull().default(1),
    ...timestamps(),
    performerAckAt: timestamp('performer_ack_at', { withTimezone: true }),
    performerAckBy: uuid('performer_ack_by'),
    // Package line chosen for a walk-in. customer_package_items has no Drizzle schema, so the FK
    // appointments_package_item_fk (ON DELETE SET NULL of this column) exists only in migration 0139.
    customerPackageItemId: uuid('customer_package_item_id'),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('appointments_tenant_id_id_key').on(t.tenantId, t.id),
    unique('appointments_tenant_id_id_branch_id_key').on(t.tenantId, t.id, t.branchId),
    check('appointments_status', sql`${t.status} IN (${inList(APPOINTMENT_STATUSES)})`),
    check('appointments_source', sql`${t.source} IN (${inList(APPOINTMENT_SOURCES)})`),
    check(
      'appointments_time_order',
      sql`${t.startsAt} < ${t.endsAt} AND ${t.endsAt} <= ${t.blockedUntil}`,
    ),
    check(
      'appointments_performer_required',
      sql`${t.status} IN ('rejected','cancelled') OR ${t.performerUserId} IS NOT NULL`,
    ),
    check(
      'appointments_proposal_complete',
      sql`num_nulls(${t.proposedStartsAt}, ${t.proposedEndsAt}, ${t.proposedExpiresAt}) IN (0, 3)`,
    ),
    check(
      'appointments_proposal_required',
      sql`${t.status} <> 'proposed' OR ${t.proposedStartsAt} IS NOT NULL`,
    ),
    check('appointments_proposal_order', sql`${t.proposedStartsAt} < ${t.proposedEndsAt}`),
    check(
      'appointments_consent_pair',
      sql`(${t.consentTextVersion} IS NULL) = (${t.consentedAt} IS NULL)`,
    ),
    check(
      'appointments_consent_required',
      sql`${t.source} <> 'booking_link' OR ${t.consentedAt} IS NOT NULL`,
    ),
    check(
      'appointments_consent_text_version_format',
      sql`${t.consentTextVersion} ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$'`,
    ),
    check(
      'appointments_source_link',
      sql`(${t.source} = 'booking_link') = (${t.bookingLinkId} IS NOT NULL)`,
    ),
    check(
      'appointments_source_creator',
      sql`(${t.source} IN ('staff','walk_in')) = (${t.createdBy} IS NOT NULL)`,
    ),
    check(
      'appointments_package_item_source',
      sql`${t.customerPackageItemId} IS NULL OR ${t.source} = 'walk_in'`,
    ),
    check('appointments_customer_note_length', sql`char_length(${t.customerNote}) <= 500`),
    check('appointments_internal_note_length', sql`char_length(${t.internalNote}) <= 1000`),
    check('appointments_contact_name_length', sql`char_length(${t.contactName}) BETWEEN 1 AND 200`),
    check(
      'appointments_contact_phone_format',
      sql`${t.contactPhoneE164} ~ '^\\+[1-9][0-9]{6,14}$'`,
    ),
    check(
      'appointments_idempotency_key_length',
      sql`char_length(${t.idempotencyKey}) BETWEEN 8 AND 64`,
    ),
    check('appointments_version_positive', sql`${t.version} >= 1`),
    check(
      'appointments_performer_ack_pair',
      sql`(${t.performerAckAt} IS NULL) = (${t.performerAckBy} IS NULL)`,
    ),
    foreignKey({
      name: 'appointments_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    branchFk('appointments_branch_fk', t),
    foreignKey({
      name: 'appointments_service_fk',
      columns: [t.tenantId, t.branchId, t.serviceId],
      foreignColumns: [branchServices.tenantId, branchServices.branchId, branchServices.serviceId],
    }),
    performerFk('appointments_performer_fk', t, t.performerUserId),
    performerFk('appointments_preferred_performer_fk', t, t.preferredPerformerUserId),
    foreignKey({
      name: 'appointments_performer_ack_by_fk',
      columns: [t.tenantId, t.performerAckBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    foreignKey({
      name: 'appointments_resource_fk',
      columns: [t.tenantId, t.branchId, t.resourceId],
      foreignColumns: [resources.tenantId, resources.branchId, resources.id],
    }),
    foreignKey({
      name: 'appointments_created_by_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    foreignKey({
      name: 'appointments_booking_link_fk',
      columns: [t.tenantId, t.bookingLinkId, t.branchId],
      foreignColumns: [bookingLinks.tenantId, bookingLinks.id, bookingLinks.branchId],
    }),
    index('appointments_booking_link_idx')
      .on(t.tenantId, t.bookingLinkId)
      .where(sql`${t.bookingLinkId} IS NOT NULL`),
    index('appointments_branch_day_idx').on(t.tenantId, t.branchId, t.startsAt),
    index('appointments_performer_idx')
      .on(t.tenantId, t.performerUserId, t.startsAt)
      .where(sql`${t.performerUserId} IS NOT NULL`),
    index('appointments_performer_ack_by_idx')
      .on(t.tenantId, t.performerAckBy)
      .where(sql`${t.performerAckBy} IS NOT NULL`),
    index('appointments_package_item_idx')
      .on(t.tenantId, t.customerPackageItemId)
      .where(sql`${t.customerPackageItemId} IS NOT NULL`),
    index('appointments_resource_idx')
      .on(t.tenantId, t.resourceId, t.startsAt)
      .where(sql`${t.resourceId} IS NOT NULL`),
    index('appointments_customer_idx').on(t.tenantId, t.customerId, t.startsAt.desc()),
    index('appointments_open_idx')
      .on(t.tenantId, t.branchId, t.createdAt)
      .where(sql`${t.status} IN ('pending','proposed')`),
    index('appointments_proposal_expiry_idx')
      .on(t.tenantId, t.proposedExpiresAt)
      .where(sql`${t.status} = 'proposed'`),
    uniqueIndex('appointments_open_link_key')
      .on(t.tenantId, t.bookingLinkId)
      .where(sql`${t.status} IN ('pending','proposed') AND ${t.bookingLinkId} IS NOT NULL`),
    uniqueIndex('appointments_idempotency_key')
      .on(t.tenantId, t.bookingLinkId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} IS NOT NULL`),
    uniqueIndex('appointments_customer_app_idempotency_key')
      .on(t.tenantId, t.customerId, t.idempotencyKey)
      .where(sql`${t.source} = 'customer_app' AND ${t.idempotencyKey} IS NOT NULL`),
    index('appointments_service_idx').on(t.tenantId, t.serviceId),
    index('appointments_preferred_performer_idx')
      .on(t.tenantId, t.preferredPerformerUserId)
      .where(sql`${t.preferredPerformerUserId} IS NOT NULL`),
    index('appointments_created_by_idx')
      .on(t.tenantId, t.createdBy)
      .where(sql`${t.createdBy} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

const APPOINTMENT_REMINDER_KINDS = ['reminder_24h', 'reminder_2h'] as const;
const APPOINTMENT_REMINDER_STATUSES = ['queued', 'sent', 'skipped', 'failed'] as const;

export const appointmentReminders = pgTable(
  'appointment_reminders',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    appointmentId: uuid('appointment_id').notNull(),
    kind: text('kind', { enum: APPOINTMENT_REMINDER_KINDS }).notNull(),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
    status: text('status', { enum: APPOINTMENT_REMINDER_STATUSES }).notNull().default('queued'),
    reasonCode: text('reason_code'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    outboundMessageId: uuid('outbound_message_id'),
    ...timestamps(),
  },
  (t) => [
    unique('appointment_reminders_tenant_id_id_key').on(t.tenantId, t.id),
    unique('appointment_reminders_dedupe_key').on(t.tenantId, t.appointmentId, t.kind, t.startsAt),
    branchFk('appointment_reminders_branch_fk', t),
    foreignKey({
      name: 'appointment_reminders_appointment_fk',
      columns: [t.tenantId, t.appointmentId, t.branchId],
      foreignColumns: [appointments.tenantId, appointments.id, appointments.branchId],
    }),
    check('appointment_reminders_kind', sql`${t.kind} IN (${inList(APPOINTMENT_REMINDER_KINDS)})`),
    check(
      'appointment_reminders_status',
      sql`${t.status} IN (${inList(APPOINTMENT_REMINDER_STATUSES)})`,
    ),
    check(
      'appointment_reminders_reason_code_format',
      sql`${t.reasonCode} ~ '^[a-z][a-z0-9_]{0,39}$'`,
    ),
    index('appointment_reminders_status_due_idx').on(t.tenantId, t.status, t.dueAt),
    index('appointment_reminders_branch_due_idx').on(t.tenantId, t.branchId, t.dueAt),
    index('appointment_reminders_appointment_idx').on(t.tenantId, t.appointmentId, t.branchId),
    tenantIsolation(),
  ],
).enableRLS();

// One row per status change, in the transaction of the change; from_status null on creation.
export const appointmentStatusHistory = pgTable(
  'appointment_status_history',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    appointmentId: uuid('appointment_id').notNull(),
    fromStatus: text('from_status', { enum: APPOINTMENT_STATUSES }),
    toStatus: text('to_status', { enum: APPOINTMENT_STATUSES }).notNull(),
    actorKind: text('actor_kind', { enum: APPOINTMENT_ACTOR_KINDS }).notNull(),
    actorUserId: uuid('actor_user_id'),
    reasonCode: text('reason_code'),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    unique('appointment_status_history_tenant_id_id_key').on(t.tenantId, t.id),
    check(
      'appointment_status_history_to_status',
      sql`${t.toStatus} IN (${inList(APPOINTMENT_STATUSES)})`,
    ),
    check(
      'appointment_status_history_from_status',
      sql`${t.fromStatus} IN (${inList(APPOINTMENT_STATUSES)})`,
    ),
    check(
      'appointment_status_history_actor_kind',
      sql`${t.actorKind} IN (${inList(APPOINTMENT_ACTOR_KINDS)})`,
    ),
    check(
      'appointment_status_history_actor_pair',
      sql`(${t.actorKind} = 'user') = (${t.actorUserId} IS NOT NULL)`,
    ),
    check(
      'appointment_status_history_reason_code_format',
      sql`${t.reasonCode} ~ '^[a-z][a-z0-9_]{0,39}$'`,
    ),
    check('appointment_status_history_reason_length', sql`char_length(${t.reason}) <= 300`),
    foreignKey({
      name: 'appointment_status_history_appointment_fk',
      columns: [t.tenantId, t.appointmentId],
      foreignColumns: [appointments.tenantId, appointments.id],
    }),
    foreignKey({
      name: 'appointment_status_history_actor_fk',
      columns: [t.tenantId, t.actorUserId],
      foreignColumns: [users.tenantId, users.id],
    }),
    index('appointment_status_history_appointment_idx').on(
      t.tenantId,
      t.appointmentId,
      t.createdAt,
      t.id,
    ),
    index('appointment_status_history_actor_idx')
      .on(t.tenantId, t.actorUserId)
      .where(sql`${t.actorUserId} IS NOT NULL`),
    index('appointment_status_history_completed_idx')
      .on(t.tenantId, t.createdAt)
      .where(sql`${t.toStatus} = 'completed'`),
    tenantIsolation(),
  ],
).enableRLS();

// S4-03b, migration 0056 (erd.md §14, decisions 37-39). booking_links: SHA-256 digest of the token
// only (no raw token column), bound to the branch of the conversation that created it, never
// hard-deleted; revoked_at kept once. appointment_holds: temporary holds, DELETE only once released
// or expired (delete_guard); released_at kept once. created_at is the transaction now(): compute
// expires_at in SQL as now() + interval '...' (the expiry caps compare against created_at).
// S6-04b, migration 0070 (erd.md decision 47): campaign_id (INSERT only) ties a 'booking' link to a
// campaign of the same tenant and branch.
export const BOOKING_LINK_PURPOSES = ['booking', 'proposal'] as const;
export const APPOINTMENT_HOLD_KINDS = ['booking', 'proposal', 'portal'] as const;

export const bookingLinks = pgTable(
  'booking_links',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    purpose: text('purpose', { enum: BOOKING_LINK_PURPOSES }).notNull(),
    appointmentId: uuid('appointment_id'),
    tokenDigest: bytea('token_digest').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdBy: uuid('created_by').notNull(),
    ...timestamps(),
    campaignId: uuid('campaign_id'),
  },
  (t) => [
    unique('booking_links_tenant_id_id_key').on(t.tenantId, t.id),
    unique('booking_links_tenant_id_id_branch_id_key').on(t.tenantId, t.id, t.branchId),
    unique('booking_links_token_digest_key').on(t.tenantId, t.tokenDigest),
    check('booking_links_token_digest_length', sql`octet_length(${t.tokenDigest}) = 32`),
    check('booking_links_purpose', sql`${t.purpose} IN (${inList(BOOKING_LINK_PURPOSES)})`),
    check(
      'booking_links_purpose_appointment',
      sql`(${t.purpose} = 'proposal') = (${t.appointmentId} IS NOT NULL)`,
    ),
    check(
      'booking_links_expiry_window',
      sql`${t.expiresAt} > ${t.createdAt} AND ${t.expiresAt} <= ${t.createdAt} + interval '7 days'`,
    ),
    check(
      'booking_links_campaign_purpose',
      sql`${t.campaignId} IS NULL OR ${t.purpose} = 'booking'`,
    ),
    foreignKey({
      name: 'booking_links_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      // S15-05a (0094, ADR 0003 M3): tenant + conversation only; the link's branch is checked
      // against the conversation account's branch list by the service.
      name: 'booking_links_conversation_fk',
      columns: [t.tenantId, t.conversationId],
      foreignColumns: [conversations.tenantId, conversations.id],
    }),
    foreignKey({
      name: 'booking_links_appointment_fk',
      columns: [t.tenantId, t.appointmentId, t.branchId],
      foreignColumns: [appointments.tenantId, appointments.id, appointments.branchId],
    }),
    foreignKey({
      name: 'booking_links_campaign_fk',
      columns: [t.tenantId, t.campaignId, t.branchId],
      foreignColumns: [campaigns.tenantId, campaigns.id, campaigns.branchId],
    }),
    foreignKey({
      name: 'booking_links_created_by_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [users.tenantId, users.id],
    }),
    index('booking_links_customer_idx').on(
      t.tenantId,
      t.customerId,
      t.branchId,
      t.purpose,
      t.createdAt.desc(),
    ),
    index('booking_links_appointment_idx')
      .on(t.tenantId, t.appointmentId)
      .where(sql`${t.appointmentId} IS NOT NULL`),
    index('booking_links_conversation_idx').on(t.tenantId, t.conversationId, t.branchId),
    index('booking_links_created_by_idx').on(t.tenantId, t.createdBy),
    index('booking_links_campaign_idx')
      .on(t.tenantId, t.campaignId, t.branchId)
      .where(sql`${t.campaignId} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

// A hold occupies [starts_at, blocked_until) while released_at IS NULL AND expires_at > now().
export const appointmentHolds = pgTable(
  'appointment_holds',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    kind: text('kind', { enum: APPOINTMENT_HOLD_KINDS }).notNull(),
    bookingLinkId: uuid('booking_link_id'),
    appointmentId: uuid('appointment_id'),
    branchId: uuid('branch_id').notNull(),
    resourceId: uuid('resource_id'),
    performerUserId: uuid('performer_user_id').notNull(),
    customerId: uuid('customer_id'),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    blockedUntil: timestamp('blocked_until', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    releasedAt: timestamp('released_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    unique('appointment_holds_tenant_id_id_key').on(t.tenantId, t.id),
    check('appointment_holds_kind', sql`${t.kind} IN (${inList(APPOINTMENT_HOLD_KINDS)})`),
    check(
      'appointment_holds_kind_booking_link',
      sql`(${t.kind} = 'booking') = (${t.bookingLinkId} IS NOT NULL)`,
    ),
    check(
      'appointment_holds_kind_appointment',
      sql`(${t.kind} = 'proposal') = (${t.appointmentId} IS NOT NULL)`,
    ),
    check(
      'appointment_holds_kind_customer',
      sql`(${t.kind} = 'portal') = (${t.customerId} IS NOT NULL)`,
    ),
    check(
      'appointment_holds_time_order',
      sql`${t.startsAt} < ${t.endsAt} AND ${t.endsAt} <= ${t.blockedUntil}`,
    ),
    check(
      'appointment_holds_expiry_window',
      sql`${t.expiresAt} > ${t.createdAt} AND ${t.expiresAt} <= ${t.createdAt} + CASE ${t.kind} WHEN 'booking' THEN interval '15 minutes' WHEN 'portal' THEN interval '15 minutes' ELSE interval '24 hours' END`,
    ),
    foreignKey({
      name: 'appointment_holds_booking_link_fk',
      columns: [t.tenantId, t.bookingLinkId, t.branchId],
      foreignColumns: [bookingLinks.tenantId, bookingLinks.id, bookingLinks.branchId],
    }),
    foreignKey({
      name: 'appointment_holds_appointment_fk',
      columns: [t.tenantId, t.appointmentId, t.branchId],
      foreignColumns: [appointments.tenantId, appointments.id, appointments.branchId],
    }),
    foreignKey({
      name: 'appointment_holds_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    branchFk('appointment_holds_branch_fk', t),
    foreignKey({
      name: 'appointment_holds_resource_fk',
      columns: [t.tenantId, t.branchId, t.resourceId],
      foreignColumns: [resources.tenantId, resources.branchId, resources.id],
    }),
    performerFk('appointment_holds_performer_fk', t, t.performerUserId),
    uniqueIndex('appointment_holds_open_link_key')
      .on(t.tenantId, t.bookingLinkId)
      .where(sql`${t.kind} = 'booking' AND ${t.releasedAt} IS NULL`),
    uniqueIndex('appointment_holds_open_proposal_key')
      .on(t.tenantId, t.appointmentId)
      .where(sql`${t.kind} = 'proposal' AND ${t.releasedAt} IS NULL`),
    uniqueIndex('appointment_holds_open_customer_key')
      .on(t.tenantId, t.customerId)
      .where(sql`${t.kind} = 'portal' AND ${t.releasedAt} IS NULL`),
    index('appointment_holds_performer_idx').on(t.tenantId, t.performerUserId, t.startsAt),
    index('appointment_holds_resource_idx')
      .on(t.tenantId, t.resourceId, t.startsAt)
      .where(sql`${t.resourceId} IS NOT NULL`),
    index('appointment_holds_expiry_idx').on(t.tenantId, t.expiresAt),
    index('appointment_holds_branch_idx').on(t.tenantId, t.branchId),
    tenantIsolation(),
  ],
).enableRLS();

// S6-02a, migration 0066; erd.md section 16, decision 44. opt_outs is the current marketing opt-out
// state, one row per customer profile (no id); effective across the merge lineage
// (modules/customer/opt-out.repository.ts). Written with INSERT ... ON CONFLICT (tenant_id,
// customer_id) DO UPDATE; spa_app has no DELETE. source_message_* has no FK: messages is
// partitioned by sent_at.
export const OPT_OUT_STATUSES = ['opted_out', 'opted_in'] as const;
export const OPT_OUT_SOURCES = ['customer_keyword', 'staff'] as const;
export const OPT_OUT_REASON_CODES = ['keyword', 'customer_request', 'entered_by_mistake'] as const;

export const optOuts = pgTable(
  'opt_outs',
  {
    tenantId: uuid('tenant_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    status: text('status', { enum: OPT_OUT_STATUSES }).notNull(),
    source: text('source', { enum: OPT_OUT_SOURCES }).notNull(),
    sourceMessageId: uuid('source_message_id'),
    sourceMessageSentAt: timestamp('source_message_sent_at', { withTimezone: true }),
    changedBy: uuid('changed_by'),
    changedAt: timestamp('changed_at', { withTimezone: true }).notNull(),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'opt_outs_pkey', columns: [t.tenantId, t.customerId] }),
    foreignKey({
      name: 'opt_outs_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'opt_outs_changed_by_fk',
      columns: [t.tenantId, t.changedBy],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    check('opt_outs_status', sql`${t.status} IN (${inList(OPT_OUT_STATUSES)})`),
    check('opt_outs_source', sql`${t.source} IN (${inList(OPT_OUT_SOURCES)})`),
    check(
      'opt_outs_message_pair',
      sql`(${t.sourceMessageId} IS NULL) = (${t.sourceMessageSentAt} IS NULL)`,
    ),
    check(
      'opt_outs_keyword_message',
      sql`${t.source} <> 'customer_keyword' OR ${t.sourceMessageId} IS NOT NULL`,
    ),
    check('opt_outs_staff_actor', sql`${t.source} <> 'staff' OR ${t.changedBy} IS NOT NULL`),
    index('opt_outs_changed_by_idx')
      .on(t.tenantId, t.changedBy)
      .where(sql`${t.changedBy} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

// Append-only history of opt_outs (refuse_update_delete() + refuse_truncate() triggers). spa_app
// has SELECT + column INSERT only (no created_at). The unique source message keeps a replayed
// message.received from writing the keyword event twice.
export const optOutEvents = pgTable(
  'opt_out_events',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    action: text('action', { enum: OPT_OUT_STATUSES }).notNull(),
    source: text('source', { enum: OPT_OUT_SOURCES }).notNull(),
    reasonCode: text('reason_code', { enum: OPT_OUT_REASON_CODES }).notNull(),
    actorUserId: uuid('actor_user_id'),
    sourceMessageId: uuid('source_message_id'),
    sourceMessageSentAt: timestamp('source_message_sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    unique('opt_out_events_tenant_id_id_key').on(t.tenantId, t.id),
    foreignKey({
      name: 'opt_out_events_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'opt_out_events_actor_fk',
      columns: [t.tenantId, t.actorUserId],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    check('opt_out_events_action', sql`${t.action} IN (${inList(OPT_OUT_STATUSES)})`),
    check('opt_out_events_source', sql`${t.source} IN (${inList(OPT_OUT_SOURCES)})`),
    check('opt_out_events_reason_code', sql`${t.reasonCode} IN (${inList(OPT_OUT_REASON_CODES)})`),
    check(
      'opt_out_events_reason_source',
      sql`(${t.source} = 'customer_keyword') = (${t.reasonCode} = 'keyword')`,
    ),
    check('opt_out_events_actor', sql`(${t.source} = 'staff') = (${t.actorUserId} IS NOT NULL)`),
    check(
      'opt_out_events_message_pair',
      sql`(${t.sourceMessageId} IS NULL) = (${t.sourceMessageSentAt} IS NULL)`,
    ),
    check(
      'opt_out_events_message_source',
      sql`(${t.source} = 'customer_keyword') = (${t.sourceMessageId} IS NOT NULL)`,
    ),
    uniqueIndex('opt_out_events_message_key')
      .on(t.tenantId, t.sourceMessageId)
      .where(sql`${t.sourceMessageId} IS NOT NULL`),
    index('opt_out_events_customer_idx').on(t.tenantId, t.customerId, t.createdAt, t.id),
    index('opt_out_events_actor_idx')
      .on(t.tenantId, t.actorUserId)
      .where(sql`${t.actorUserId} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

// S6-03a, migration 0067; erd.md section 16. segments are saved customer filters (zod-versioned
// JSON, ids/codes only); branch_id null = spa-wide. Active names are unique per (tenant, branch)
// with NULLS NOT DISTINCT in SQL (Drizzle's index builder cannot express it; the migration is the
// source of truth). spa_app has no DELETE: a used segment is archived.
export const SEGMENT_STATUSES = ['active', 'archived'] as const;

export const segments = pgTable(
  'segments',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    branchId: uuid('branch_id'),
    name: text('name').notNull(),
    filter: jsonb('filter').notNull(),
    filterVersion: smallint('filter_version').notNull(),
    status: text('status', { enum: SEGMENT_STATUSES }).notNull().default('active'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdBy: uuid('created_by').notNull(),
    version: integer('version').notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    unique('segments_tenant_id_id_key').on(t.tenantId, t.id),
    foreignKey({
      name: 'segments_branch_fk',
      columns: [t.tenantId, t.branchId],
      foreignColumns: [branches.tenantId, branches.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'segments_created_by_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    check('segments_name', sql`char_length(${t.name}) BETWEEN 1 AND 120`),
    check(
      'segments_filter',
      sql`jsonb_typeof(${t.filter}) = 'object' AND octet_length(${t.filter}::text) <= 32768`,
    ),
    check('segments_filter_version', sql`${t.filterVersion} >= 1`),
    check('segments_status', sql`${t.status} IN (${inList(SEGMENT_STATUSES)})`),
    check('segments_archived', archivedMatchesStatus(t)),
    check('segments_version', sql`${t.version} >= 1`),
    uniqueIndex('segments_active_name_key')
      .on(t.tenantId, t.branchId, t.name)
      .where(sql`${t.status} = 'active'`),
    index('segments_branch_status_idx').on(t.tenantId, t.branchId, t.status),
    index('segments_created_by_idx').on(t.tenantId, t.createdBy),
    tenantIsolation(),
  ],
).enableRLS();

// S6-03a/S7-03a, migrations 0067/0075; erd.md section 16 ("campaigns" and its state machine).
// Broadcasts use a segment/template; continuous campaigns use a trigger and inline JSONB steps.
// The sending account belongs to the campaign branch (composite FK); branch_id,
// channel_account_id, kind and created_by have no UPDATE grant and the identity_final trigger
// refuses them for the owner too. Snapshots are taken at approval/scheduling (decision 45).
// rejection_reason, template and step templates never go to logs, audit or outbox.
export const CAMPAIGN_KINDS = ['broadcast', 'event', 'drip', 'reactivation'] as const;
export const CAMPAIGN_TRIGGER_TYPES = [
  'appointment_completed',
  'birthday',
  'new_customer',
  'segment_entry',
  'reactivation',
  'package_expiring',
] as const;
export const CAMPAIGN_STATUSES = [
  'draft',
  'pending_approval',
  'scheduled',
  'running',
  'paused',
  'auto_paused',
  'completed',
  'cancelled',
  'rejected',
] as const;
export const CAMPAIGN_PAUSE_REASONS = [
  'manual',
  'error_rate',
  'channel_down',
  'tenant_suspended',
] as const;

export const campaigns = pgTable(
  'campaigns',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    channelAccountId: uuid('channel_account_id').notNull(),
    kind: text('kind', { enum: CAMPAIGN_KINDS }).notNull().default('broadcast'),
    name: text('name').notNull(),
    status: text('status', { enum: CAMPAIGN_STATUSES }).notNull().default('draft'),
    segmentId: uuid('segment_id'),
    template: text('template'),
    trigger: jsonb('trigger'),
    steps: jsonb('steps'),
    filterSnapshot: jsonb('filter_snapshot'),
    filterVersion: smallint('filter_version'),
    rulesSnapshot: jsonb('rules_snapshot'),
    startsAt: timestamp('starts_at', { withTimezone: true }),
    endsAt: timestamp('ends_at', { withTimezone: true }),
    segmentBaselineAt: timestamp('segment_baseline_at', { withTimezone: true }),
    lastTickAt: timestamp('last_tick_at', { withTimezone: true }),
    createdBy: uuid('created_by').notNull(),
    approvedBy: uuid('approved_by'),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    rejectionReason: text('rejection_reason'),
    pausedBy: uuid('paused_by'),
    pauseReason: text('pause_reason', { enum: CAMPAIGN_PAUSE_REASONS }),
    pausedAt: timestamp('paused_at', { withTimezone: true }),
    editedSinceApproval: boolean('edited_since_approval').notNull().default(false),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    // S6-09a (migration 0071): origin of the approve/schedule request, for campaign booking links.
    linkOrigin: text('link_origin'),
    // Migration 0144: broadcast choices that lift a protection (CampaignAudienceOptions).
    messageFirst: boolean('message_first').notNull().default(false),
    includeOpenConversations: boolean('include_open_conversations').notNull().default(false),
    includeRecentContacts: boolean('include_recent_contacts').notNull().default(false),
    lookupUnknown: boolean('lookup_unknown').notNull().default(false),
    // Migration 0146 (US-CMP-26): the one image of a broadcast; all five set or all null.
    imageKey: text('image_key'),
    imageMime: text('image_mime'),
    imageSize: integer('image_size'),
    imageWidth: integer('image_width'),
    imageHeight: integer('image_height'),
    version: integer('version').notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    unique('campaigns_tenant_id_id_key').on(t.tenantId, t.id),
    unique('campaigns_tenant_id_id_branch_id_key').on(t.tenantId, t.id, t.branchId),
    unique('campaigns_tenant_id_id_channel_account_id_key').on(
      t.tenantId,
      t.id,
      t.channelAccountId,
    ),
    // S15-08a, migration 0097: the primary account may serve the campaign's branch through
    // channel_account_branches, so the FK no longer pins the account's creating branch.
    foreignKey({
      name: 'campaigns_channel_account_fk',
      columns: [t.tenantId, t.channelAccountId],
      foreignColumns: [channelAccounts.tenantId, channelAccounts.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'campaigns_branch_fk',
      columns: [t.tenantId, t.branchId],
      foreignColumns: [branches.tenantId, branches.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'campaigns_segment_fk',
      columns: [t.tenantId, t.segmentId],
      foreignColumns: [segments.tenantId, segments.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'campaigns_created_by_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'campaigns_approved_by_fk',
      columns: [t.tenantId, t.approvedBy],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'campaigns_paused_by_fk',
      columns: [t.tenantId, t.pausedBy],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    check('campaigns_kind', sql`${t.kind} IN (${inList(CAMPAIGN_KINDS)})`),
    check('campaigns_status', sql`${t.status} IN (${inList(CAMPAIGN_STATUSES)})`),
    check(
      'campaigns_audience_options',
      sql`${t.kind} = 'broadcast' OR NOT (${t.messageFirst} OR ${t.includeOpenConversations} OR ${t.includeRecentContacts})`,
    ),
    check('campaigns_lookup_unknown', sql`${t.messageFirst} OR NOT ${t.lookupUnknown}`),
    check('campaigns_name', sql`char_length(${t.name}) BETWEEN 1 AND 120`),
    check(
      'campaigns_image_complete',
      sql`num_nonnulls(${t.imageKey}, ${t.imageMime}, ${t.imageSize}, ${t.imageWidth}, ${t.imageHeight}) IN (0, 5)`,
    ),
    check('campaigns_image_broadcast', sql`${t.kind} = 'broadcast' OR ${t.imageKey} IS NULL`),
    check(
      'campaigns_image_key_prefix',
      sql`${t.imageKey} LIKE 'tenants/' || ${t.tenantId}::text || '/campaign/%' AND char_length(${t.imageKey}) <= 1024 AND position('..' IN ${t.imageKey}) = 0`,
    ),
    check('campaigns_image_mime', sql`${t.imageMime} IN ('image/jpeg', 'image/png')`),
    check('campaigns_image_size', sql`${t.imageSize} BETWEEN 1 AND 5242880`),
    check(
      'campaigns_image_dimensions',
      sql`${t.imageWidth} BETWEEN 1 AND 16384 AND ${t.imageHeight} BETWEEN 1 AND 16384`,
    ),
    check('campaigns_template', sql`char_length(${t.template}) BETWEEN 1 AND 1000`),
    check(
      'campaigns_kind_config',
      sql`(${t.kind} = 'broadcast' AND ${t.segmentId} IS NOT NULL AND ${t.template} IS NOT NULL
        AND ${t.trigger} IS NULL AND ${t.steps} IS NULL)
        OR (${t.kind} <> 'broadcast' AND ${t.template} IS NULL AND ${t.trigger} IS NOT NULL AND ${t.steps} IS NOT NULL)`,
    ),
    check(
      'campaigns_trigger',
      sql`${t.trigger} IS NULL OR coalesce(jsonb_typeof(${t.trigger}) = 'object'
        AND octet_length(${t.trigger}::text) <= 4096 AND jsonb_typeof(${t.trigger}->'type') = 'string'
        AND CASE ${t.kind}
          WHEN 'event' THEN ${t.trigger}->>'type' IN ('appointment_completed', 'birthday', 'new_customer')
            OR (${t.trigger}->>'type' = 'package_expiring' AND coalesce(${t.trigger}->>'daysBefore', '') IN ('7', '1'))
          WHEN 'drip' THEN ${t.trigger}->>'type' IN ('appointment_completed', 'birthday', 'new_customer', 'segment_entry')
          WHEN 'reactivation' THEN ${t.trigger}->>'type' = 'reactivation'
          ELSE false END, false)`,
    ),
    check(
      'campaigns_trigger_segment',
      sql`coalesce(${t.trigger}->>'type', '') <> 'segment_entry' OR ${t.segmentId} IS NOT NULL`,
    ),
    // JSONPath errors/missing fields fail closed. Regex bounds are <= 250 (Postgres caps them at
    // 255); the pattern accepts 1..1000 characters, including newlines, without casting JSON.
    check(
      'campaigns_steps',
      sql`${t.steps} IS NULL OR coalesce(CASE WHEN jsonb_typeof(${t.steps}) = 'array' THEN
        octet_length(${t.steps}::text) <= 16384 AND jsonb_array_length(${t.steps}) BETWEEN 1 AND 5
        AND jsonb_array_length(jsonb_path_query_array(${t.steps},
          'strict $[*] ? (@.type() == "object" && @.delayDays.type() == "number" && @.delayDays >= 0 && @.delayDays <= 60 && @.delayDays.floor() == @.delayDays && @.template.type() == "string" && @.template like_regex "^.{1,250}(.{250}){0,3}$" flag "s")',
          '{}'::jsonb, true)) = jsonb_array_length(${t.steps})
        AND ((${t.kind} = 'drip' AND jsonb_array_length(${t.steps}) >= 2)
          OR (${t.kind} IN ('event', 'reactivation') AND jsonb_array_length(${t.steps}) = 1
            AND ${t.steps}->0->'delayDays' = '0'::jsonb))
        ELSE false END, false)`,
    ),
    check(
      'campaigns_filter_snapshot',
      sql`jsonb_typeof(${t.filterSnapshot}) = 'object' AND octet_length(${t.filterSnapshot}::text) <= 32768`,
    ),
    check('campaigns_filter_version', sql`${t.filterVersion} >= 1`),
    check(
      'campaigns_filter_pair',
      sql`(${t.filterSnapshot} IS NULL) = (${t.filterVersion} IS NULL)`,
    ),
    check('campaigns_rules_snapshot', sql`jsonb_typeof(${t.rulesSnapshot}) = 'object'`),
    check(
      'campaigns_starts_at',
      sql`${t.startsAt} IS NOT NULL OR ${t.status} IN ('draft', 'cancelled')`,
    ),
    check(
      'campaigns_ends_at',
      sql`(${t.kind} <> 'broadcast' OR ${t.endsAt} IS NULL)
        AND (${t.kind} = 'broadcast' OR ${t.endsAt} IS NOT NULL OR ${t.status} IN ('draft', 'rejected', 'cancelled'))
        AND (${t.endsAt} IS NULL OR ${t.startsAt} IS NULL OR ${t.endsAt} > ${t.startsAt})`,
    ),
    check('campaigns_approved_pair', sql`(${t.approvedBy} IS NULL) = (${t.approvedAt} IS NULL)`),
    check(
      'campaigns_link_origin_format',
      sql`${t.linkOrigin} IS NULL OR ${t.linkOrigin} ~ '^https?://[a-z0-9.-]+(:[0-9]{1,5})?$'`,
    ),
    check(
      'campaigns_approved',
      sql`${t.status} NOT IN ('scheduled', 'running', 'paused', 'auto_paused', 'completed') OR (${t.rulesSnapshot} IS NOT NULL AND ${t.approvedAt} IS NOT NULL AND (${t.segmentId} IS NULL OR ${t.filterSnapshot} IS NOT NULL))`,
    ),
    check('campaigns_rejection_reason', sql`char_length(${t.rejectionReason}) <= 500`),
    check(
      'campaigns_rejected_reason',
      sql`${t.status} <> 'rejected' OR ${t.rejectionReason} IS NOT NULL`,
    ),
    check('campaigns_pause_reason', sql`${t.pauseReason} IN (${inList(CAMPAIGN_PAUSE_REASONS)})`),
    check(
      'campaigns_paused_status',
      sql`(${t.status} IN ('paused', 'auto_paused')) = (${t.pauseReason} IS NOT NULL)`,
    ),
    check('campaigns_paused_manual', sql`${t.status} <> 'paused' OR ${t.pauseReason} = 'manual'`),
    check(
      'campaigns_auto_paused_reason',
      sql`${t.status} <> 'auto_paused' OR ${t.pauseReason} <> 'manual'`,
    ),
    check('campaigns_paused_at', sql`(${t.pauseReason} IS NULL) = (${t.pausedAt} IS NULL)`),
    check(
      'campaigns_completed_at',
      sql`(${t.status} = 'completed') = (${t.completedAt} IS NOT NULL)`,
    ),
    check(
      'campaigns_cancelled_at',
      sql`(${t.status} = 'cancelled') = (${t.cancelledAt} IS NOT NULL)`,
    ),
    check('campaigns_version', sql`${t.version} >= 1`),
    index('campaigns_branch_status_idx').on(t.tenantId, t.branchId, t.status),
    index('campaigns_status_starts_at_idx').on(t.tenantId, t.status, t.startsAt),
    index('campaigns_segment_idx').on(t.tenantId, t.segmentId),
    index('campaigns_created_by_idx').on(t.tenantId, t.createdBy),
    index('campaigns_channel_account_status_idx').on(t.tenantId, t.channelAccountId, t.status),
    tenantIsolation(),
  ],
).enableRLS();

// S15-08a, migration 0097 (ADR 0003 M3/M11, erd.md §16): the set of Zalo accounts a campaign
// sends through. campaigns.channel_account_id is the primary account and always in the set (the
// AFTER INSERT trigger link_primary_account on campaigns, SQL migration only). Immutable after
// creation: spa_app has SELECT and INSERT only.
export const campaignChannelAccounts = pgTable(
  'campaign_channel_accounts',
  {
    tenantId: uuid('tenant_id').notNull(),
    campaignId: uuid('campaign_id').notNull(),
    channelAccountId: uuid('channel_account_id').notNull(),
    ...timestamps(),
  },
  (t) => [
    primaryKey({
      name: 'campaign_channel_accounts_pkey',
      columns: [t.tenantId, t.campaignId, t.channelAccountId],
    }),
    foreignKey({
      name: 'campaign_channel_accounts_campaign_fk',
      columns: [t.tenantId, t.campaignId],
      foreignColumns: [campaigns.tenantId, campaigns.id],
    }),
    foreignKey({
      name: 'campaign_channel_accounts_account_fk',
      columns: [t.tenantId, t.channelAccountId],
      foreignColumns: [channelAccounts.tenantId, channelAccounts.id],
    }),
    index('campaign_channel_accounts_account_idx').on(t.tenantId, t.channelAccountId),
    tenantIsolation(),
  ],
).enableRLS();

// S6-03b, migration 0068: append-only history of campaigns.status (erd.md §16). One row per
// transition in the same transaction as the campaigns update; actor_user_id NULL = system;
// reason_code is a code only (never the rejection reason). spa_app: SELECT + INSERT without
// created_at; REVOKE UPDATE/DELETE plus append_only and no_truncate triggers.
const campaignHistoryStatusCheck = (column: AnyPgColumn) =>
  sql`${column} IN (${inList(CAMPAIGN_STATUSES)})`;

export const campaignStatusHistory = pgTable(
  'campaign_status_history',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    campaignId: uuid('campaign_id').notNull(),
    fromStatus: text('from_status', { enum: CAMPAIGN_STATUSES }),
    toStatus: text('to_status', { enum: CAMPAIGN_STATUSES }).notNull(),
    actorUserId: uuid('actor_user_id'),
    reasonCode: text('reason_code'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    unique('campaign_status_history_tenant_id_id_key').on(t.tenantId, t.id),
    check('campaign_status_history_from_status', campaignHistoryStatusCheck(t.fromStatus)),
    check('campaign_status_history_to_status', campaignHistoryStatusCheck(t.toStatus)),
    check(
      'campaign_status_history_reason_code_format',
      sql`${t.reasonCode} ~ '^[a-z][a-z0-9_]{0,39}$'`,
    ),
    foreignKey({
      name: 'campaign_status_history_campaign_fk',
      columns: [t.tenantId, t.campaignId],
      foreignColumns: [campaigns.tenantId, campaigns.id],
    }),
    foreignKey({
      name: 'campaign_status_history_actor_fk',
      columns: [t.tenantId, t.actorUserId],
      foreignColumns: [users.tenantId, users.id],
    }),
    index('campaign_status_history_campaign_idx').on(t.tenantId, t.campaignId, t.createdAt, t.id),
    index('campaign_status_history_actor_idx')
      .on(t.tenantId, t.actorUserId)
      .where(sql`${t.actorUserId} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

// S7-03a, migration 0075: enrollment state, not append-only (erd.md §16). Tenant-composite
// parents and source identity prevent cross-tenant references and duplicate enrollment.
// Migration adds FORCE RLS, no_truncate and spa_app SELECT/INSERT plus state-only UPDATE.
export const CAMPAIGN_ENROLLMENT_STATUSES = ['active', 'completed', 'stopped', 'excluded'] as const;
export const CAMPAIGN_ENROLLMENT_STOP_REASONS = [
  'opted_out',
  'replied',
  'booked',
  'left_segment',
  'merged',
  'appointment_reverted',
  'rebooked',
  'campaign_ended',
  'campaign_cancelled',
  'steps_changed',
  'package_changed',
  'baseline',
] as const;

export const campaignEnrollments = pgTable(
  'campaign_enrollments',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    campaignId: uuid('campaign_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    sourceKey: text('source_key').notNull(),
    triggerType: text('trigger_type', { enum: CAMPAIGN_TRIGGER_TYPES }).notNull(),
    appointmentId: uuid('appointment_id'),
    anchorAt: timestamp('anchor_at', { withTimezone: true }).notNull(),
    status: text('status', { enum: CAMPAIGN_ENROLLMENT_STATUSES }).notNull().default('active'),
    stopReason: text('stop_reason', { enum: CAMPAIGN_ENROLLMENT_STOP_REASONS }),
    currentStep: smallint('current_step').notNull().default(1),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    unique('campaign_enrollments_tenant_id_id_key').on(t.tenantId, t.id),
    unique('campaign_enrollments_tenant_id_id_campaign_id_key').on(t.tenantId, t.id, t.campaignId),
    unique('campaign_enrollments_source_key').on(
      t.tenantId,
      t.campaignId,
      t.sourceKey,
      t.customerId,
    ),
    foreignKey({
      name: 'campaign_enrollments_campaign_fk',
      columns: [t.tenantId, t.campaignId],
      foreignColumns: [campaigns.tenantId, campaigns.id],
    }),
    foreignKey({
      name: 'campaign_enrollments_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      name: 'campaign_enrollments_appointment_fk',
      columns: [t.tenantId, t.appointmentId],
      foreignColumns: [appointments.tenantId, appointments.id],
    }),
    check(
      'campaign_enrollments_source',
      sql`${t.sourceKey} ~ '^(customer|birthday:[0-9]{4}|package:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(7|1))$'`,
    ),
    check(
      'campaign_enrollments_source_trigger',
      sql`(${t.triggerType} = 'birthday') = (${t.sourceKey} LIKE 'birthday:%')
        AND ((${t.triggerType} = 'package_expiring') = (${t.sourceKey} LIKE 'package:%'))`,
    ),
    check(
      'campaign_enrollments_trigger_type',
      sql`${t.triggerType} IN (${inList(CAMPAIGN_TRIGGER_TYPES)})`,
    ),
    check(
      'campaign_enrollments_appointment_pair',
      sql`(${t.triggerType} = 'appointment_completed') = (${t.appointmentId} IS NOT NULL)`,
    ),
    check(
      'campaign_enrollments_status',
      sql`${t.status} IN (${inList(CAMPAIGN_ENROLLMENT_STATUSES)})`,
    ),
    check(
      'campaign_enrollments_stop_reason',
      sql`${t.stopReason} IN (${inList(CAMPAIGN_ENROLLMENT_STOP_REASONS)})`,
    ),
    check(
      'campaign_enrollments_stop_pair',
      sql`(${t.status} IN ('stopped', 'excluded')) = (${t.stopReason} IS NOT NULL)`,
    ),
    check(
      'campaign_enrollments_excluded_baseline',
      sql`${t.status} <> 'excluded' OR ${t.stopReason} = 'baseline'`,
    ),
    check(
      'campaign_enrollments_stopped_reason',
      sql`${t.status} <> 'stopped' OR ${t.stopReason} <> 'baseline'`,
    ),
    check('campaign_enrollments_current_step', sql`${t.currentStep} BETWEEN 1 AND 5`),
    check('campaign_enrollments_ended', sql`(${t.status} = 'active') = (${t.endedAt} IS NULL)`),
    check('campaign_enrollments_version', sql`${t.version} >= 1`),
    index('campaign_enrollments_campaign_status_step_idx').on(
      t.tenantId,
      t.campaignId,
      t.status,
      t.currentStep,
    ),
    index('campaign_enrollments_customer_active_idx')
      .on(t.tenantId, t.customerId)
      .where(sql`${t.status} = 'active'`),
    index('campaign_enrollments_appointment_idx')
      .on(t.tenantId, t.appointmentId)
      .where(sql`${t.appointmentId} IS NOT NULL`),
    index('campaign_enrollments_campaign_created_idx').on(t.tenantId, t.campaignId, t.createdAt),
    tenantIsolation(),
  ],
).enableRLS();

// S6-04a / S7-03b / S7-03c, migrations 0069 / 0076 / 0077: broadcast and enrollment-step identity.
// Partial keys separate broadcasts from enrollment steps; no continuous writer is enabled here.
// The account is the campaign's (composite FK); the conversation, when set, is on that account.
// reason_code is a code only (format CHECK, no list). message_id has no FK (messages is
// partitioned, decision 43) and pairs with message_sent_at. spa_app: SELECT, INSERT and UPDATE of
// state and late-bound conversation only; no DELETE; no_truncate trigger. No other role has access.
export const CAMPAIGN_RECIPIENT_STATUSES = [
  'pending',
  'queued',
  'sent',
  'failed',
  'skipped',
] as const;

export const campaignRecipients = pgTable(
  'campaign_recipients',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    campaignId: uuid('campaign_id').notNull(),
    channelAccountId: uuid('channel_account_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    enrollmentId: uuid('enrollment_id'),
    stepNo: smallint('step_no').notNull().default(1),
    dueAt: timestamp('due_at', { withTimezone: true }),
    conversationId: uuid('conversation_id'),
    status: text('status', { enum: CAMPAIGN_RECIPIENT_STATUSES }).notNull().default('pending'),
    reasonCode: text('reason_code'),
    messageId: uuid('message_id'),
    messageSentAt: timestamp('message_sent_at', { withTimezone: true }),
    queuedAt: timestamp('queued_at', { withTimezone: true }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    repliedAt: timestamp('replied_at', { withTimezone: true }),
    ...timestamps(),
    // Migration 0144 (lookupUnknown): when the feed last asked Zalo for the phone, failed answers.
    lookupAt: timestamp('lookup_at', { withTimezone: true }),
    lookupAttempts: smallint('lookup_attempts').notNull().default(0),
    // Migration 0150: times put back to pending by a resume after an unconfirmed send.
    resendCount: smallint('resend_count').notNull().default(0),
    priorMessageId: uuid('prior_message_id'),
    priorMessageSentAt: timestamp('prior_message_sent_at', { withTimezone: true }),
    priorQueuedAt: timestamp('prior_queued_at', { withTimezone: true }),
  },
  (t) => [
    check('campaign_recipients_resend_count', sql`${t.resendCount} >= 0`),
    check(
      'campaign_recipients_prior_pair',
      sql`(${t.priorMessageId} IS NULL) = (${t.priorMessageSentAt} IS NULL)`,
    ),
    unique('campaign_recipients_tenant_id_id_key').on(t.tenantId, t.id),
    uniqueIndex('campaign_recipients_broadcast_key')
      .on(t.tenantId, t.campaignId, t.customerId)
      .where(sql`${t.enrollmentId} IS NULL`),
    uniqueIndex('campaign_recipients_step_key')
      .on(t.tenantId, t.campaignId, t.enrollmentId, t.stepNo)
      .where(sql`${t.enrollmentId} IS NOT NULL`),
    foreignKey({
      name: 'campaign_recipients_campaign_fk',
      columns: [t.tenantId, t.campaignId],
      foreignColumns: [campaigns.tenantId, campaigns.id],
    }),
    // S15-08a, migration 0097: the recipient's account is one of its campaign's set.
    foreignKey({
      name: 'campaign_recipients_campaign_account_fk',
      columns: [t.tenantId, t.campaignId, t.channelAccountId],
      foreignColumns: [
        campaignChannelAccounts.tenantId,
        campaignChannelAccounts.campaignId,
        campaignChannelAccounts.channelAccountId,
      ],
    }),
    foreignKey({
      name: 'campaign_recipients_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      name: 'campaign_recipients_conversation_fk',
      columns: [t.tenantId, t.conversationId, t.channelAccountId],
      foreignColumns: [conversations.tenantId, conversations.id, conversations.channelAccountId],
    }),
    foreignKey({
      name: 'campaign_recipients_enrollment_fk',
      columns: [t.tenantId, t.enrollmentId, t.campaignId],
      foreignColumns: [
        campaignEnrollments.tenantId,
        campaignEnrollments.id,
        campaignEnrollments.campaignId,
      ],
    }),
    check('campaign_recipients_step_no', sql`${t.stepNo} BETWEEN 1 AND 5`),
    check(
      'campaign_recipients_broadcast_step',
      sql`${t.enrollmentId} IS NOT NULL OR ${t.stepNo} = 1`,
    ),
    check('campaign_recipients_due_pair', sql`(${t.enrollmentId} IS NULL) = (${t.dueAt} IS NULL)`),
    check('campaign_recipients_replied_at', sql`${t.repliedAt} IS NULL OR ${t.status} = 'sent'`),
    check(
      'campaign_recipients_status',
      sql`${t.status} IN (${inList(CAMPAIGN_RECIPIENT_STATUSES)})`,
    ),
    check(
      'campaign_recipients_reason_code_format',
      sql`${t.reasonCode} ~ '^[a-z][a-z0-9_]{0,39}$'`,
    ),
    check(
      'campaign_recipients_conversation_required',
      sql`${t.status} IN ('pending', 'skipped') OR ${t.conversationId} IS NOT NULL`,
    ),
    check(
      'campaign_recipients_reason_required',
      sql`${t.status} NOT IN ('skipped', 'failed') OR ${t.reasonCode} IS NOT NULL`,
    ),
    check(
      'campaign_recipients_message_pair',
      sql`(${t.messageId} IS NULL) = (${t.messageSentAt} IS NULL)`,
    ),
    check(
      'campaign_recipients_queued_at',
      sql`${t.status} NOT IN ('queued', 'sent') OR ${t.queuedAt} IS NOT NULL`,
    ),
    check(
      'campaign_recipients_decided_at',
      sql`(${t.status} IN ('sent', 'failed', 'skipped')) = (${t.decidedAt} IS NOT NULL)`,
    ),
    index('campaign_recipients_campaign_status_idx').on(t.tenantId, t.campaignId, t.status),
    index('campaign_recipients_customer_queued_idx')
      .on(t.tenantId, t.customerId, t.queuedAt)
      .where(sql`${t.status} IN ('queued', 'sent')`),
    index('campaign_recipients_prior_queued_idx')
      .on(t.tenantId, t.customerId, t.priorQueuedAt)
      .where(sql`${t.priorQueuedAt} IS NOT NULL`),
    index('campaign_recipients_conversation_idx')
      .on(t.tenantId, t.conversationId, t.channelAccountId)
      .where(sql`${t.conversationId} IS NOT NULL`),
    index('campaign_recipients_message_idx')
      .on(t.tenantId, t.messageId)
      .where(sql`${t.messageId} IS NOT NULL`),
    index('campaign_recipients_enrollment_due_idx')
      .on(t.tenantId, t.campaignId, t.dueAt)
      .where(sql`${t.status} = 'pending' AND ${t.enrollmentId} IS NOT NULL`),
    index('campaign_recipients_campaign_step_status_idx').on(
      t.tenantId,
      t.campaignId,
      t.stepNo,
      t.status,
    ),
    index('campaign_recipients_sent_conversation_idx')
      .on(t.tenantId, t.conversationId, t.messageSentAt)
      .where(sql`${t.status} = 'sent'`),
    tenantIsolation(),
  ],
).enableRLS();

// S8-03a, migration 0079: tenant inventory catalog. No inventory movement, balance or order
// tables are introduced here; product kind and creator are immutable at the database grant layer.
export const PRODUCT_KINDS = ['retail', 'consumable'] as const;

export const products = pgTable(
  'products',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    category: text('category'),
    kind: text('kind', { enum: PRODUCT_KINDS }).notNull(),
    baseUnit: text('base_unit').notNull(),
    status: text('status', { enum: BOOKING_CONFIG_STATUSES }).notNull().default('active'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    createdBy: uuid('created_by').notNull(),
    ...timestamps(),
    salePriceVnd: bigint('sale_price_vnd', { mode: 'number' }),
  },
  (t) => [
    unique('products_tenant_id_id_key').on(t.tenantId, t.id),
    foreignKey({
      name: 'products_created_by_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    check('products_code_length', sql`char_length(${t.code}) BETWEEN 1 AND 40`),
    check('products_name_length', sql`char_length(${t.name}) BETWEEN 1 AND 200`),
    check('products_category_length', sql`char_length(${t.category}) <= 60`),
    check('products_kind', sql`${t.kind} IN (${inList(PRODUCT_KINDS)})`),
    check('products_base_unit_length', sql`char_length(${t.baseUnit}) BETWEEN 1 AND 20`),
    check('products_status', sql`${t.status} IN (${inList(BOOKING_CONFIG_STATUSES)})`),
    check(
      'products_archived_at_matches_status',
      sql`(${t.status} = 'archived') = (${t.archivedAt} IS NOT NULL)`,
    ),
    check('products_sale_price_range', sql`${t.salePriceVnd} BETWEEN 0 AND 2147483647`),
    check(
      'products_sale_price_retail_only',
      sql`${t.kind} = 'retail' OR ${t.salePriceVnd} IS NULL`,
    ),
    uniqueIndex('products_tenant_code_key').on(t.tenantId, sql`lower(${t.code})`),
    index('products_status_name_idx').on(t.tenantId, t.status, sql`lower(${t.name})`),
    tenantIsolation(),
  ],
).enableRLS();

export const productUnits = pgTable(
  'product_units',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    productId: uuid('product_id').notNull(),
    name: text('name').notNull(),
    factor: numeric('factor', { precision: 14, scale: 6 }).notNull(),
    ...timestamps(),
  },
  (t) => [
    unique('product_units_tenant_id_id_key').on(t.tenantId, t.id),
    foreignKey({
      name: 'product_units_product_fk',
      columns: [t.tenantId, t.productId],
      foreignColumns: [products.tenantId, products.id],
    }).onDelete('restrict'),
    check('product_units_name_length', sql`char_length(${t.name}) BETWEEN 1 AND 20`),
    check('product_units_factor_positive', sql`${t.factor} > 0`),
    uniqueIndex('product_units_product_name_key').on(
      t.tenantId,
      t.productId,
      sql`lower(${t.name})`,
    ),
    tenantIsolation(),
  ],
).enableRLS();

export const suppliers = pgTable(
  'suppliers',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    name: text('name').notNull(),
    contactName: text('contact_name'),
    phoneE164: text('phone_e164'),
    email: text('email'),
    note: text('note'),
    status: text('status', { enum: BOOKING_CONFIG_STATUSES }).notNull().default('active'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    unique('suppliers_tenant_id_id_key').on(t.tenantId, t.id),
    check('suppliers_name_length', sql`char_length(${t.name}) BETWEEN 1 AND 200`),
    check('suppliers_contact_name_length', sql`char_length(${t.contactName}) <= 100`),
    check('suppliers_phone_format', sql`${t.phoneE164} ~ '^\\+[1-9][0-9]{6,14}$'`),
    check('suppliers_email_length', sql`char_length(${t.email}) <= 200`),
    check('suppliers_note_length', sql`char_length(${t.note}) <= 1000`),
    check('suppliers_status', sql`${t.status} IN (${inList(BOOKING_CONFIG_STATUSES)})`),
    check(
      'suppliers_archived_at_matches_status',
      sql`(${t.status} = 'archived') = (${t.archivedAt} IS NOT NULL)`,
    ),
    tenantIsolation(),
  ],
).enableRLS();

// S8-03b, migration 0080 (erd.md §§2.4 and 17): inventory catalog metadata only. No stock,
// movement, order or price tables/columns are introduced; warehouse branch assignment is immutable.
export const warehouses = pgTable(
  'warehouses',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    branchId: uuid('branch_id'),
    name: text('name').notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    status: text('status', { enum: BOOKING_CONFIG_STATUSES }).notNull().default('active'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    unique('warehouses_tenant_id_id_key').on(t.tenantId, t.id),
    foreignKey({
      name: 'warehouses_branch_fk',
      columns: [t.tenantId, t.branchId],
      foreignColumns: [branches.tenantId, branches.id],
    }).onDelete('restrict'),
    check('warehouses_name_length', sql`char_length(${t.name}) BETWEEN 1 AND 100`),
    check('warehouses_status', sql`${t.status} IN (${inList(BOOKING_CONFIG_STATUSES)})`),
    check('warehouses_archived_at_matches_status', archivedMatchesStatus(t)),
    check(
      'warehouses_default_rule',
      sql`NOT ${t.isDefault} OR (${t.branchId} IS NOT NULL AND ${t.status} = 'active')`,
    ),
    uniqueIndex('warehouses_default_key')
      .on(t.tenantId, t.branchId)
      .where(sql`${t.isDefault}`),
    uniqueIndex('warehouses_name_key').on(
      t.tenantId,
      sql`coalesce(${t.branchId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
      sql`lower(${t.name})`,
    ),
    tenantIsolation(),
  ],
).enableRLS();

export const serviceMaterialNormSets = pgTable(
  'service_material_norm_sets',
  {
    tenantId: uuid('tenant_id').notNull(),
    serviceId: uuid('service_id').notNull(),
    version: integer('version').notNull().default(1),
    updatedBy: uuid('updated_by').notNull(),
    ...timestamps(),
  },
  (t) => [
    primaryKey({
      name: 'service_material_norm_sets_pkey',
      columns: [t.tenantId, t.serviceId],
    }),
    foreignKey({
      name: 'service_material_norm_sets_service_fk',
      columns: [t.tenantId, t.serviceId],
      foreignColumns: [services.tenantId, services.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'service_material_norm_sets_updated_by_fk',
      columns: [t.tenantId, t.updatedBy],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    tenantIsolation(),
  ],
).enableRLS();

export const serviceMaterialNorms = pgTable(
  'service_material_norms',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    serviceId: uuid('service_id').notNull(),
    productId: uuid('product_id').notNull(),
    quantity: numeric('quantity', { precision: 14, scale: 3 }).notNull(),
    ...timestamps(),
  },
  (t) => [
    unique('service_material_norms_tenant_id_id_key').on(t.tenantId, t.id),
    foreignKey({
      name: 'service_material_norms_service_fk',
      columns: [t.tenantId, t.serviceId],
      foreignColumns: [serviceMaterialNormSets.tenantId, serviceMaterialNormSets.serviceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'service_material_norms_product_fk',
      columns: [t.tenantId, t.productId],
      foreignColumns: [products.tenantId, products.id],
    }).onDelete('restrict'),
    check('service_material_norms_quantity_positive', sql`${t.quantity} > 0`),
    unique('service_material_norms_service_product_key').on(t.tenantId, t.serviceId, t.productId),
    tenantIsolation(),
  ],
).enableRLS();

export const inventorySettings = pgTable(
  'inventory_settings',
  {
    tenantId: uuid('tenant_id').primaryKey(),
    autoDeductEnabled: boolean('auto_deduct_enabled').notNull().default(false),
    autoDeductEnabledAt: timestamp('auto_deduct_enabled_at', { withTimezone: true }),
    expiryAlertDays: integer('expiry_alert_days').notNull().default(30),
    requireSecondApprover: boolean('require_second_approver').notNull().default(false),
    version: integer('version').notNull().default(1),
    updatedBy: uuid('updated_by').notNull(),
    ...timestamps(),
  },
  (t) => [
    foreignKey({
      name: 'inventory_settings_updated_by_fk',
      columns: [t.tenantId, t.updatedBy],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    check(
      'inventory_settings_auto_deduct_enabled_at',
      sql`NOT ${t.autoDeductEnabled} OR ${t.autoDeductEnabledAt} IS NOT NULL`,
    ),
    check('inventory_settings_expiry_alert_days', sql`${t.expiryAlertDays} BETWEEN 7 AND 180`),
    tenantIsolation(),
  ],
).enableRLS();

export const stockMinLevels = pgTable(
  'stock_min_levels',
  {
    tenantId: uuid('tenant_id').notNull(),
    warehouseId: uuid('warehouse_id').notNull(),
    productId: uuid('product_id').notNull(),
    minQuantity: numeric('min_quantity', { precision: 14, scale: 3 }).notNull(),
    updatedBy: uuid('updated_by').notNull(),
    version: integer('version').notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    primaryKey({
      name: 'stock_min_levels_pkey',
      columns: [t.tenantId, t.warehouseId, t.productId],
    }),
    foreignKey({
      name: 'stock_min_levels_warehouse_fk',
      columns: [t.tenantId, t.warehouseId],
      foreignColumns: [warehouses.tenantId, warehouses.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'stock_min_levels_product_fk',
      columns: [t.tenantId, t.productId],
      foreignColumns: [products.tenantId, products.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'stock_min_levels_updated_by_fk',
      columns: [t.tenantId, t.updatedBy],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    check('stock_min_levels_min_quantity_nonnegative', sql`${t.minQuantity} >= 0`),
    tenantIsolation(),
  ],
).enableRLS();

// S8-04a, migration 0081: tenant-scoped append-only stock documents and processing records.
export const stockDocuments = pgTable(
  'stock_documents',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    code: text('code').notNull(),
    kind: text('kind').notNull(),
    source: text('source').notNull(),
    warehouseId: uuid('warehouse_id').notNull(),
    destWarehouseId: uuid('dest_warehouse_id'),
    appointmentId: uuid('appointment_id'),
    reversesDocumentId: uuid('reverses_document_id'),
    customerOrderId: uuid('customer_order_id'),
    idempotencyKey: text('idempotency_key'),
    requestHash: text('request_hash'),
    actorKind: text('actor_kind').notNull(),
    createdBy: uuid('created_by'),
    reasonCode: text('reason_code'),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    unique('stock_documents_tenant_id_id_key').on(t.tenantId, t.id),
    unique('stock_documents_code_key').on(t.tenantId, t.code),
    foreignKey({
      name: 'stock_documents_warehouse_fk',
      columns: [t.tenantId, t.warehouseId],
      foreignColumns: [warehouses.tenantId, warehouses.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'stock_documents_dest_warehouse_fk',
      columns: [t.tenantId, t.destWarehouseId],
      foreignColumns: [warehouses.tenantId, warehouses.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'stock_documents_appointment_fk',
      columns: [t.tenantId, t.appointmentId],
      foreignColumns: [appointments.tenantId, appointments.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'stock_documents_reverses_fk',
      columns: [t.tenantId, t.reversesDocumentId],
      foreignColumns: [t.tenantId, t.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'stock_documents_customer_order_fk',
      columns: [t.tenantId, t.customerOrderId],
      foreignColumns: [customerOrders.tenantId, customerOrders.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'stock_documents_created_by_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    check('stock_documents_code_length', sql`char_length(${t.code}) BETWEEN 1 AND 30`),
    check(
      'stock_documents_kind',
      sql`${t.kind} IN ('receipt', 'sale_issue', 'sale_return', 'consumption', 'transfer', 'stocktake', 'disposal', 'reversal')`,
    ),
    check(
      'stock_documents_source',
      sql`${t.source} IN ('manual', 'auto_deduct', 'auto_retry', 'purchase_receipt')`,
    ),
    check(
      'stock_documents_auto_source',
      sql`${t.source} NOT IN ('auto_deduct', 'auto_retry') OR (${t.kind} = 'consumption' AND ${t.appointmentId} IS NOT NULL)`,
    ),
    check(
      'stock_documents_purchase_source',
      sql`${t.source} <> 'purchase_receipt' OR ${t.kind} = 'receipt'`,
    ),
    check(
      'stock_documents_dest_rule',
      sql`(${t.kind} = 'transfer') = (${t.destWarehouseId} IS NOT NULL)`,
    ),
    check(
      'stock_documents_dest_distinct',
      sql`${t.destWarehouseId} IS NULL OR ${t.destWarehouseId} <> ${t.warehouseId}`,
    ),
    check(
      'stock_documents_appointment_rule',
      sql`${t.appointmentId} IS NULL OR ${t.kind} = 'consumption'`,
    ),
    check(
      'stock_documents_reversal_rule',
      sql`(${t.kind} = 'reversal') = (${t.reversesDocumentId} IS NOT NULL)`,
    ),
    check(
      'stock_documents_sale_order_rule',
      sql`(${t.kind} IN ('sale_issue', 'sale_return')) = (${t.customerOrderId} IS NOT NULL)`,
    ),
    check(
      'stock_documents_idempotency_key_length',
      sql`${t.idempotencyKey} IS NULL OR char_length(${t.idempotencyKey}) BETWEEN 1 AND 100`,
    ),
    check(
      'stock_documents_request_hash_length',
      sql`${t.requestHash} IS NULL OR char_length(${t.requestHash}) BETWEEN 1 AND 100`,
    ),
    check(
      'stock_documents_idempotency_pair',
      sql`(${t.idempotencyKey} IS NULL) = (${t.requestHash} IS NULL)`,
    ),
    check('stock_documents_actor_kind', sql`${t.actorKind} IN ('user', 'system')`),
    check(
      'stock_documents_actor_pair',
      sql`(${t.actorKind} = 'user') = (${t.createdBy} IS NOT NULL)`,
    ),
    check(
      'stock_documents_reason_code_length',
      sql`${t.reasonCode} IS NULL OR char_length(${t.reasonCode}) <= 40`,
    ),
    check('stock_documents_note_length', sql`${t.note} IS NULL OR char_length(${t.note}) <= 500`),
    uniqueIndex('stock_documents_reverses_key')
      .on(t.tenantId, t.reversesDocumentId)
      .where(sql`${t.reversesDocumentId} IS NOT NULL`),
    uniqueIndex('stock_documents_sale_order_key')
      .on(t.tenantId, t.customerOrderId)
      .where(sql`${t.kind} = 'sale_issue'`),
    index('stock_documents_sale_return_idx')
      .on(t.tenantId, t.customerOrderId)
      .where(sql`${t.kind} = 'sale_return'`),
    uniqueIndex('stock_documents_idempotency_key')
      .on(t.tenantId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} IS NOT NULL`),
    uniqueIndex('stock_documents_auto_deduct_key')
      .on(t.tenantId, t.appointmentId)
      .where(sql`${t.source} = 'auto_deduct'`),
    index('stock_documents_created_idx').on(t.tenantId, t.createdAt.desc(), t.id.desc()),
    index('stock_documents_warehouse_idx').on(
      t.tenantId,
      t.warehouseId,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    index('stock_documents_dest_idx')
      .on(t.tenantId, t.destWarehouseId)
      .where(sql`${t.destWarehouseId} IS NOT NULL`),
    index('stock_documents_appointment_idx')
      .on(t.tenantId, t.appointmentId)
      .where(sql`${t.appointmentId} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

export const stockAutoDeductionClaims = pgTable(
  'stock_auto_deduction_claims',
  {
    tenantId: uuid('tenant_id').notNull(),
    appointmentId: uuid('appointment_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    primaryKey({
      name: 'stock_auto_deduction_claims_pkey',
      columns: [t.tenantId, t.appointmentId],
    }),
    foreignKey({
      name: 'stock_auto_deduction_claims_appointment_fk',
      columns: [t.tenantId, t.appointmentId],
      foreignColumns: [appointments.tenantId, appointments.id],
    }).onDelete('restrict'),
    tenantIsolation(),
  ],
).enableRLS();

export const stockPendingIssues = pgTable(
  'stock_pending_issues',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    appointmentId: uuid('appointment_id').notNull(),
    productId: uuid('product_id').notNull(),
    warehouseId: uuid('warehouse_id'),
    shortageQuantity: numeric('shortage_quantity', { precision: 14, scale: 3 }).notNull(),
    reasonCode: text('reason_code').notNull(),
    sourceDocumentId: uuid('source_document_id'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    unique('stock_pending_issues_tenant_id_id_key').on(t.tenantId, t.id),
    unique('stock_pending_issues_appointment_product_key').on(
      t.tenantId,
      t.appointmentId,
      t.productId,
    ),
    foreignKey({
      name: 'stock_pending_issues_appointment_fk',
      columns: [t.tenantId, t.appointmentId],
      foreignColumns: [appointments.tenantId, appointments.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'stock_pending_issues_product_fk',
      columns: [t.tenantId, t.productId],
      foreignColumns: [products.tenantId, products.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'stock_pending_issues_warehouse_fk',
      columns: [t.tenantId, t.warehouseId],
      foreignColumns: [warehouses.tenantId, warehouses.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'stock_pending_issues_source_document_fk',
      columns: [t.tenantId, t.sourceDocumentId],
      foreignColumns: [stockDocuments.tenantId, stockDocuments.id],
    }).onDelete('restrict'),
    check('stock_pending_issues_shortage_positive', sql`${t.shortageQuantity} > 0`),
    check(
      'stock_pending_issues_reason_code',
      sql`${t.reasonCode} IN ('insufficient_stock', 'no_default_warehouse')`,
    ),
    check(
      'stock_pending_issues_reason_shape',
      sql`(${t.reasonCode} = 'no_default_warehouse' AND ${t.warehouseId} IS NULL AND ${t.sourceDocumentId} IS NULL) OR (${t.reasonCode} = 'insufficient_stock' AND ${t.warehouseId} IS NOT NULL AND ${t.sourceDocumentId} IS NOT NULL)`,
    ),
    index('stock_pending_issues_created_idx').on(t.tenantId, t.createdAt.desc()),
    tenantIsolation(),
  ],
).enableRLS();

export const stockPendingIssueResolutions = pgTable(
  'stock_pending_issue_resolutions',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    pendingIssueId: uuid('pending_issue_id').notNull(),
    outcome: text('outcome').notNull(),
    documentId: uuid('document_id'),
    reason: text('reason'),
    actorUserId: uuid('actor_user_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    unique('stock_pending_issue_resolutions_tenant_id_id_key').on(t.tenantId, t.id),
    unique('stock_pending_issue_resolutions_pending_issue_key').on(t.tenantId, t.pendingIssueId),
    foreignKey({
      name: 'stock_pending_issue_resolutions_pending_issue_fk',
      columns: [t.tenantId, t.pendingIssueId],
      foreignColumns: [stockPendingIssues.tenantId, stockPendingIssues.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'stock_pending_issue_resolutions_document_fk',
      columns: [t.tenantId, t.documentId],
      foreignColumns: [stockDocuments.tenantId, stockDocuments.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'stock_pending_issue_resolutions_actor_fk',
      columns: [t.tenantId, t.actorUserId],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    check('stock_pending_issue_resolutions_outcome', sql`${t.outcome} IN ('retried', 'dismissed')`),
    check(
      'stock_pending_issue_resolutions_document_rule',
      sql`(${t.outcome} = 'retried') = (${t.documentId} IS NOT NULL)`,
    ),
    check(
      'stock_pending_issue_resolutions_reason_length',
      sql`${t.reason} IS NULL OR char_length(${t.reason}) <= 500`,
    ),
    check(
      'stock_pending_issue_resolutions_reason_required',
      sql`${t.outcome} <> 'dismissed' OR ${t.reason} IS NOT NULL`,
    ),
    tenantIsolation(),
  ],
).enableRLS();

// S8-04c, migration 0083: one immutable expiry date per tenant/product/lot; written only by ledger triggers.
export const stockLots = pgTable(
  'stock_lots',
  {
    tenantId: uuid('tenant_id').notNull(),
    productId: uuid('product_id').notNull(),
    lotCode: text('lot_code').notNull(),
    expiryDate: date('expiry_date'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    unitCostVnd: bigint('unit_cost_vnd', { mode: 'number' }),
    supplierLotCode: text('supplier_lot_code'),
  },
  (t) => [
    primaryKey({ name: 'stock_lots_pkey', columns: [t.tenantId, t.productId, t.lotCode] }),
    foreignKey({
      name: 'stock_lots_product_fk',
      columns: [t.tenantId, t.productId],
      foreignColumns: [products.tenantId, products.id],
    }).onDelete('restrict'),
    check('stock_lots_lot_code_nonempty', sql`${t.lotCode} <> ''`),
    check('stock_lots_unit_cost_range', sql`${t.unitCostVnd} BETWEEN 0 AND 2147483647`),
    check(
      'stock_lots_supplier_lot_code_length',
      sql`char_length(${t.supplierLotCode}) BETWEEN 1 AND 40`,
    ),
    index('stock_lots_expiry_idx')
      .on(t.tenantId, t.expiryDate)
      .where(sql`${t.expiryDate} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

// S8-04c, migration 0083: projection of stock_movements; no direct runtime writes, and no FK to the latest movement.
export const stockBalances = pgTable(
  'stock_balances',
  {
    tenantId: uuid('tenant_id').notNull(),
    warehouseId: uuid('warehouse_id').notNull(),
    productId: uuid('product_id').notNull(),
    lotCode: text('lot_code').notNull(),
    quantity: numeric('quantity', { precision: 14, scale: 3 }).notNull(),
    lastMovementId: uuid('last_movement_id'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'stock_balances_pkey',
      columns: [t.tenantId, t.warehouseId, t.productId, t.lotCode],
    }),
    foreignKey({
      name: 'stock_balances_warehouse_fk',
      columns: [t.tenantId, t.warehouseId],
      foreignColumns: [warehouses.tenantId, warehouses.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'stock_balances_product_fk',
      columns: [t.tenantId, t.productId],
      foreignColumns: [products.tenantId, products.id],
    }).onDelete('restrict'),
    check('stock_balances_quantity_nonneg', sql`${t.quantity} >= 0`),
    index('stock_balances_product_idx').on(t.tenantId, t.productId),
    tenantIsolation(),
  ],
).enableRLS();

// S8-05, migration 0084: purchase orders and lines; immutable identity/scope columns stay outside
// the spa_app UPDATE grants. Receipt movements link to a line with matching product and warehouse.
export const PURCHASE_ORDER_STATUSES = [
  'draft',
  'approved',
  'partially_received',
  'completed',
  'cancelled',
] as const;
export const purchaseOrders = pgTable(
  'purchase_orders',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    code: text('code').notNull(),
    supplierId: uuid('supplier_id').notNull(),
    warehouseId: uuid('warehouse_id').notNull(),
    status: text('status', { enum: PURCHASE_ORDER_STATUSES }).notNull().default('draft'),
    note: text('note'),
    createdBy: uuid('created_by').notNull(),
    approvedBy: uuid('approved_by'),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    cancelledBy: uuid('cancelled_by'),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelReason: text('cancel_reason'),
    closedShort: boolean('closed_short').notNull().default(false),
    closeReason: text('close_reason'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    unique('purchase_orders_tenant_id_id_key').on(t.tenantId, t.id),
    unique('purchase_orders_id_warehouse_key').on(t.tenantId, t.id, t.warehouseId),
    unique('purchase_orders_code_key').on(t.tenantId, t.code),
    foreignKey({
      name: 'purchase_orders_supplier_fk',
      columns: [t.tenantId, t.supplierId],
      foreignColumns: [suppliers.tenantId, suppliers.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'purchase_orders_warehouse_fk',
      columns: [t.tenantId, t.warehouseId],
      foreignColumns: [warehouses.tenantId, warehouses.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'purchase_orders_created_by_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'purchase_orders_approved_by_fk',
      columns: [t.tenantId, t.approvedBy],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'purchase_orders_cancelled_by_fk',
      columns: [t.tenantId, t.cancelledBy],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    check('purchase_orders_code_length', sql`char_length(${t.code}) BETWEEN 1 AND 30`),
    check('purchase_orders_status', sql`${t.status} IN (${inList(PURCHASE_ORDER_STATUSES)})`),
    check('purchase_orders_note_length', sql`char_length(${t.note}) <= 1000`),
    check(
      'purchase_orders_approved_pair',
      sql`(${t.approvedBy} IS NULL) = (${t.approvedAt} IS NULL)`,
    ),
    check(
      'purchase_orders_approved_status',
      sql`${t.status} IN ('draft', 'cancelled') OR ${t.approvedAt} IS NOT NULL`,
    ),
    check('purchase_orders_cancel_reason_length', sql`char_length(${t.cancelReason}) <= 500`),
    check(
      'purchase_orders_cancelled_at_matches_status',
      sql`(${t.status} = 'cancelled') = (${t.cancelledAt} IS NOT NULL)`,
    ),
    check(
      'purchase_orders_cancelled_fields',
      sql`${t.cancelledAt} IS NULL OR (${t.cancelledBy} IS NOT NULL AND ${t.cancelReason} IS NOT NULL)`,
    ),
    check(
      'purchase_orders_closed_short_rule',
      sql`NOT ${t.closedShort} OR (${t.status} = 'completed' AND ${t.closeReason} IS NOT NULL)`,
    ),
    check('purchase_orders_close_reason_length', sql`char_length(${t.closeReason}) <= 500`),
    check(
      'purchase_orders_completed_at_matches_status',
      sql`(${t.status} = 'completed') = (${t.completedAt} IS NOT NULL)`,
    ),
    index('purchase_orders_status_idx').on(t.tenantId, t.status, t.createdAt.desc(), t.id.desc()),
    index('purchase_orders_warehouse_idx').on(t.tenantId, t.warehouseId, t.createdAt.desc()),
    index('purchase_orders_supplier_idx').on(t.tenantId, t.supplierId),
    tenantIsolation(),
  ],
).enableRLS();

export const purchaseOrderLines = pgTable(
  'purchase_order_lines',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    purchaseOrderId: uuid('purchase_order_id').notNull(),
    warehouseId: uuid('warehouse_id').notNull(),
    lineNo: smallint('line_no').notNull(),
    productId: uuid('product_id').notNull(),
    orderedUnit: text('ordered_unit').notNull(),
    orderedUnitFactor: numeric('ordered_unit_factor', { precision: 14, scale: 6 }).notNull(),
    orderedEnteredQuantity: numeric('ordered_entered_quantity', {
      precision: 14,
      scale: 3,
    }).notNull(),
    orderedQuantity: numeric('ordered_quantity', { precision: 14, scale: 3 }).notNull(),
    receivedQuantity: numeric('received_quantity', { precision: 14, scale: 3 })
      .notNull()
      .default('0'),
    ...timestamps(),
  },
  (t) => [
    unique('purchase_order_lines_tenant_id_id_key').on(t.tenantId, t.id),
    unique('purchase_order_lines_id_product_warehouse_key').on(
      t.tenantId,
      t.id,
      t.productId,
      t.warehouseId,
    ),
    unique('purchase_order_lines_line_no_key').on(t.tenantId, t.purchaseOrderId, t.lineNo),
    unique('purchase_order_lines_product_key').on(t.tenantId, t.purchaseOrderId, t.productId),
    foreignKey({
      name: 'purchase_order_lines_order_fk',
      columns: [t.tenantId, t.purchaseOrderId, t.warehouseId],
      foreignColumns: [purchaseOrders.tenantId, purchaseOrders.id, purchaseOrders.warehouseId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'purchase_order_lines_product_fk',
      columns: [t.tenantId, t.productId],
      foreignColumns: [products.tenantId, products.id],
    }).onDelete('restrict'),
    check('purchase_order_lines_line_no_range', sql`${t.lineNo} BETWEEN 1 AND 100`),
    check(
      'purchase_order_lines_ordered_unit_length',
      sql`char_length(${t.orderedUnit}) BETWEEN 1 AND 20`,
    ),
    check('purchase_order_lines_ordered_unit_factor_positive', sql`${t.orderedUnitFactor} > 0`),
    check(
      'purchase_order_lines_ordered_entered_quantity_positive',
      sql`${t.orderedEnteredQuantity} > 0`,
    ),
    check('purchase_order_lines_ordered_quantity_positive', sql`${t.orderedQuantity} > 0`),
    check(
      'purchase_order_lines_received_quantity_range',
      sql`${t.receivedQuantity} >= 0 AND ${t.receivedQuantity} <= ${t.orderedQuantity}`,
    ),
    index('purchase_order_lines_product_idx').on(t.tenantId, t.productId),
    tenantIsolation(),
  ],
).enableRLS();

// S8-04b, migration 0082: append-only ledger lines. The product lock, reversal validation,
// transfer pairing, base-unit guard, sale-return guard (0140), and S8-04c balance functions/triggers
// are SQL-only and maintained in migrations.
export const STOCK_MOVEMENT_KINDS = [
  'receipt',
  'sale_issue',
  'sale_return',
  'consumption',
  'transfer_out',
  'transfer_in',
  'stocktake',
  'disposal',
  'reversal',
] as const;
export const STOCK_MOVEMENT_SOURCES = [
  'manual',
  'auto_deduct',
  'auto_retry',
  'purchase_receipt',
] as const;

export const stockMovements = pgTable(
  'stock_movements',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    documentId: uuid('document_id').notNull(),
    lineNo: smallint('line_no').notNull(),
    warehouseId: uuid('warehouse_id').notNull(),
    productId: uuid('product_id').notNull(),
    kind: text('kind', { enum: STOCK_MOVEMENT_KINDS }).notNull(),
    source: text('source', { enum: STOCK_MOVEMENT_SOURCES }).notNull(),
    quantity: numeric('quantity', { precision: 14, scale: 3 }).notNull(),
    countedQuantity: numeric('counted_quantity', { precision: 14, scale: 3 }),
    lotCode: text('lot_code').notNull().default(''),
    expiryDate: date('expiry_date'),
    enteredUnit: text('entered_unit').notNull(),
    enteredQuantity: numeric('entered_quantity', { precision: 14, scale: 3 }).notNull(),
    unitFactor: numeric('unit_factor', { precision: 14, scale: 6 }).notNull(),
    appointmentId: uuid('appointment_id'),
    pendingIssueId: uuid('pending_issue_id'),
    reversesMovementId: uuid('reverses_movement_id'),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    purchaseOrderLineId: uuid('purchase_order_line_id'),
    unitCostVnd: bigint('unit_cost_vnd', { mode: 'number' }),
    supplierLotCode: text('supplier_lot_code'),
  },
  (t) => [
    unique('stock_movements_tenant_id_id_key').on(t.tenantId, t.id),
    unique('stock_movements_document_line_key').on(t.tenantId, t.documentId, t.lineNo, t.kind),
    foreignKey({
      name: 'stock_movements_document_fk',
      columns: [t.tenantId, t.documentId],
      foreignColumns: [stockDocuments.tenantId, stockDocuments.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'stock_movements_warehouse_fk',
      columns: [t.tenantId, t.warehouseId],
      foreignColumns: [warehouses.tenantId, warehouses.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'stock_movements_product_fk',
      columns: [t.tenantId, t.productId],
      foreignColumns: [products.tenantId, products.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'stock_movements_pending_issue_fk',
      columns: [t.tenantId, t.pendingIssueId],
      foreignColumns: [stockPendingIssues.tenantId, stockPendingIssues.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'stock_movements_reverses_fk',
      columns: [t.tenantId, t.reversesMovementId],
      foreignColumns: [t.tenantId, t.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'stock_movements_created_by_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'stock_movements_purchase_order_line_fk',
      columns: [t.tenantId, t.purchaseOrderLineId, t.productId, t.warehouseId],
      foreignColumns: [
        purchaseOrderLines.tenantId,
        purchaseOrderLines.id,
        purchaseOrderLines.productId,
        purchaseOrderLines.warehouseId,
      ],
    }).onDelete('restrict'),
    check('stock_movements_line_no_range', sql`${t.lineNo} BETWEEN 1 AND 200`),
    check('stock_movements_kind', sql`${t.kind} IN (${inList(STOCK_MOVEMENT_KINDS)})`),
    check('stock_movements_source', sql`${t.source} IN (${inList(STOCK_MOVEMENT_SOURCES)})`),
    check(
      'stock_movements_quantity_sign',
      sql`${t.quantity} <> 0 AND CASE WHEN ${t.kind} IN ('receipt', 'transfer_in', 'sale_return') THEN ${t.quantity} > 0 WHEN ${t.kind} IN ('sale_issue', 'consumption', 'transfer_out', 'disposal') THEN ${t.quantity} < 0 ELSE true END`,
    ),
    check(
      'stock_movements_counted_rule',
      sql`(${t.kind} = 'stocktake') = (${t.countedQuantity} IS NOT NULL)`,
    ),
    check('stock_movements_counted_nonneg', sql`${t.countedQuantity} >= 0`),
    check('stock_movements_lot_code_length', sql`char_length(${t.lotCode}) <= 40`),
    check('stock_movements_expiry_needs_lot', sql`${t.expiryDate} IS NULL OR ${t.lotCode} <> ''`),
    check(
      'stock_movements_entered_unit_length',
      sql`char_length(${t.enteredUnit}) BETWEEN 1 AND 20`,
    ),
    check('stock_movements_unit_factor_positive', sql`${t.unitFactor} > 0`),
    check(
      'stock_movements_reversal_rule',
      sql`(${t.kind} = 'reversal') = (${t.reversesMovementId} IS NOT NULL)`,
    ),
    check(
      'stock_movements_auto_source',
      sql`${t.source} NOT IN ('auto_deduct', 'auto_retry') OR (${t.kind} = 'consumption' AND ${t.appointmentId} IS NOT NULL)`,
    ),
    check(
      'stock_movements_pending_issue_source',
      sql`(${t.pendingIssueId} IS NOT NULL) = (${t.source} = 'auto_retry')`,
    ),
    check(
      'stock_movements_purchase_receipt_link',
      sql`${t.source} <> 'purchase_receipt' OR (${t.kind} = 'receipt' AND ${t.purchaseOrderLineId} IS NOT NULL)`,
    ),
    check(
      'stock_movements_purchase_link_source',
      sql`${t.purchaseOrderLineId} IS NULL OR (${t.source} = 'purchase_receipt' AND ${t.kind} = 'receipt')`,
    ),
    check('stock_movements_unit_cost_range', sql`${t.unitCostVnd} BETWEEN 0 AND 2147483647`),
    check(
      'stock_movements_supplier_lot_code_length',
      sql`char_length(${t.supplierLotCode}) BETWEEN 1 AND 40`,
    ),
    check(
      'stock_movements_receipt_lot_meta',
      sql`(${t.unitCostVnd} IS NULL AND ${t.supplierLotCode} IS NULL) OR (${t.kind} = 'receipt' AND ${t.lotCode} <> '')`,
    ),
    uniqueIndex('stock_movements_auto_deduct_key')
      .on(t.tenantId, t.appointmentId, t.productId, t.lotCode)
      .where(sql`${t.source} = 'auto_deduct'`),
    uniqueIndex('stock_movements_retry_key')
      .on(t.tenantId, t.pendingIssueId, t.lotCode)
      .where(sql`${t.pendingIssueId} IS NOT NULL`),
    uniqueIndex('stock_movements_reverses_key')
      .on(t.tenantId, t.reversesMovementId)
      .where(sql`${t.reversesMovementId} IS NOT NULL`),
    uniqueIndex('stock_movements_stocktake_key')
      .on(t.tenantId, t.documentId, t.warehouseId, t.productId, t.lotCode)
      .where(sql`${t.kind} = 'stocktake'`),
    index('stock_movements_warehouse_idx').on(
      t.tenantId,
      t.warehouseId,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    index('stock_movements_product_idx').on(
      t.tenantId,
      t.productId,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    index('stock_movements_kind_idx').on(t.tenantId, t.kind, t.createdAt.desc()),
    index('stock_movements_purchase_order_line_idx')
      .on(t.tenantId, t.purchaseOrderLineId)
      .where(sql`${t.purchaseOrderLineId} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

// S10-03a, migration 0087: publication is separate from the internal branch/service catalogs.
export const portalSettings = pgTable(
  'portal_settings',
  {
    tenantId: uuid('tenant_id').primaryKey(),
    enabled: boolean('enabled').notNull().default(false),
    displayName: text('display_name').notNull(),
    intro: text('intro'),
    primaryColor: text('primary_color').notNull().default('#b6457f'),
    logoKey: text('logo_key'),
    coverKey: text('cover_key'),
    showPrices: boolean('show_prices').notNull().default(false),
    senderChannelAccountId: uuid('sender_channel_account_id'),
    visitReminderText: text('visit_reminder_text'),
    consentTextVersion: text('consent_text_version'),
    termsVersion: text('terms_version'),
    clinicalDefaultPhotosVisible: boolean('clinical_default_photos_visible')
      .notNull()
      .default(true),
    clinicalDefaultNotesVisible: boolean('clinical_default_notes_visible').notNull().default(false),
    version: integer('version').notNull().default(1),
    updatedBy: uuid('updated_by').notNull(),
    ...timestamps(),
  },
  (t) => [
    foreignKey({
      name: 'portal_settings_sender_fk',
      columns: [t.tenantId, t.senderChannelAccountId],
      foreignColumns: [channelAccounts.tenantId, channelAccounts.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'portal_settings_updated_by_fk',
      columns: [t.tenantId, t.updatedBy],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    check(
      'portal_settings_display_name_length',
      sql`char_length(${t.displayName}) BETWEEN 1 AND 80`,
    ),
    check('portal_settings_intro_length', sql`char_length(${t.intro}) <= 1000`),
    check('portal_settings_primary_color_format', sql`${t.primaryColor} ~ '^#[0-9a-f]{6}$'`),
    check(
      'portal_settings_logo_key_prefix',
      sql`${t.logoKey} ~ ('^tenants/' || ${t.tenantId}::text || ${sql.raw(String.raw`'/portal/[0-9a-f-]{36}\.(png|jpg|webp)$'`)})`,
    ),
    check(
      'portal_settings_cover_key_prefix',
      sql`${t.coverKey} ~ ('^tenants/' || ${t.tenantId}::text || ${sql.raw(String.raw`'/portal/[0-9a-f-]{36}\.(png|jpg|webp)$'`)})`,
    ),
    check('portal_settings_visit_reminder_length', sql`char_length(${t.visitReminderText}) <= 300`),
    check(
      'portal_settings_consent_text_version_length',
      sql`char_length(${t.consentTextVersion}) BETWEEN 1 AND 50`,
    ),
    check(
      'portal_settings_terms_version_length',
      sql`char_length(${t.termsVersion}) BETWEEN 1 AND 50`,
    ),
    tenantIsolation(),
  ],
).enableRLS();

export const portalBranches = pgTable(
  'portal_branches',
  {
    tenantId: uuid('tenant_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    published: boolean('published').notNull().default(false),
    publicPhoneE164: text('public_phone_e164'),
    zaloUrl: text('zalo_url'),
    sortOrder: integer('sort_order').notNull().default(0),
    version: integer('version').notNull().default(1),
    updatedBy: uuid('updated_by').notNull(),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'portal_branches_pkey', columns: [t.tenantId, t.branchId] }),
    foreignKey({
      name: 'portal_branches_branch_fk',
      columns: [t.tenantId, t.branchId],
      foreignColumns: [branches.tenantId, branches.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'portal_branches_updated_by_fk',
      columns: [t.tenantId, t.updatedBy],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    check(
      'portal_branches_phone_e164_format',
      sql`${t.publicPhoneE164} ~ ${sql.raw(`'${E164_PHONE}'`)}`,
    ),
    check(
      'portal_branches_zalo_url_format',
      sql`${t.zaloUrl} ~ ${sql.raw(String.raw`'^https://zalo\.me/[^[:space:]]+$'`)} AND char_length(${t.zaloUrl}) <= 200`,
    ),
    tenantIsolation(),
  ],
).enableRLS();

export const portalServices = pgTable(
  'portal_services',
  {
    tenantId: uuid('tenant_id').notNull(),
    serviceId: uuid('service_id').notNull(),
    published: boolean('published').notNull().default(false),
    publicDescription: text('public_description'),
    sortOrder: integer('sort_order').notNull().default(0),
    version: integer('version').notNull().default(1),
    updatedBy: uuid('updated_by').notNull(),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'portal_services_pkey', columns: [t.tenantId, t.serviceId] }),
    foreignKey({
      name: 'portal_services_service_fk',
      columns: [t.tenantId, t.serviceId],
      foreignColumns: [services.tenantId, services.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'portal_services_updated_by_fk',
      columns: [t.tenantId, t.updatedBy],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    check(
      'portal_services_public_description_length',
      sql`char_length(${t.publicDescription}) <= 1000`,
    ),
    tenantIsolation(),
  ],
).enableRLS();

// S11-02a, migration 0102; CLAUDE.md invariants 1, 7; erd.md §18. Customer app login, one per
// verified phone (blind index) and tenant. Writes by column: spa_app INSERTs everything but the
// timestamps and UPDATEs only customer_id (follows a merge) and updated_at; no DELETE. Drizzle
// .insert() lists every column and fails with 42501: write with raw sql and explicit columns.
export const customerAccounts = pgTable(
  'customer_accounts',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    phoneEnc: bytea('phone_enc').notNull(),
    phoneBidx: bytea('phone_bidx').notNull(),
    keyVersion: integer('key_version').notNull(),
    phoneVerifiedAt: timestamp('phone_verified_at', { withTimezone: true }).notNull(),
    customerId: uuid('customer_id').notNull(),
    termsAcceptedAt: timestamp('terms_accepted_at', { withTimezone: true }).notNull(),
    termsVersion: text('terms_version').notNull(),
    ...timestamps(),
  },
  (t) => [
    unique('customer_accounts_tenant_id_id_key').on(t.tenantId, t.id),
    unique('customer_accounts_phone_key').on(t.tenantId, t.phoneBidx),
    foreignKey({
      name: 'customer_accounts_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }).onDelete('restrict'),
    check(
      'customer_accounts_phone_envelope',
      sql`octet_length(${t.phoneEnc}) BETWEEN 33 AND 16416`,
    ),
    check('customer_accounts_phone_bidx_length', sql`octet_length(${t.phoneBidx}) = 32`),
    check('customer_accounts_key_version_positive', sql`${t.keyVersion} >= 1`),
    check(
      'customer_accounts_terms_version_length',
      sql`char_length(${t.termsVersion}) BETWEEN 1 AND 50`,
    ),
    index('customer_accounts_customer_idx').on(t.tenantId, t.customerId),
    tenantIsolation(),
  ],
).enableRLS();

// S11-02a, migration 0102: password and lockout state of a customer account, separate from staff
// user_credentials. password_changed_at follows the hash by trigger. Writes by column: spa_app
// INSERTs tenant_id, customer_account_id, password_hash only (raw sql, as above) and UPDATEs the
// hash, the lockout state and updated_at; no DELETE. Never log or serialize any column.
export const customerCredentials = pgTable(
  'customer_credentials',
  {
    tenantId: uuid('tenant_id').notNull(),
    customerAccountId: uuid('customer_account_id').notNull(),
    passwordHash: text('password_hash').notNull(),
    passwordChangedAt: timestamp('password_changed_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    failedCount: integer('failed_count').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    lockoutLevel: smallint('lockout_level').notNull().default(0),
    ...timestamps(),
  },
  (t) => [
    primaryKey({
      name: 'customer_credentials_pkey',
      columns: [t.tenantId, t.customerAccountId],
    }),
    foreignKey({
      name: 'customer_credentials_account_fk',
      columns: [t.tenantId, t.customerAccountId],
      foreignColumns: [customerAccounts.tenantId, customerAccounts.id],
    }).onDelete('restrict'),
    check('customer_credentials_password_hash_argon2id', sql`${t.passwordHash} LIKE '$argon2id$%'`),
    check('customer_credentials_failed_count_nonnegative', sql`${t.failedCount} >= 0`),
    check('customer_credentials_lockout_level_range', sql`${t.lockoutLevel} BETWEEN 0 AND 20`),
    tenantIsolation(),
  ],
).enableRLS();

// S11-02c, migration 0104; erd.md §18. Use raw sql with explicit columns: spa_app may INSERT
// only id, tenant_id, customer_account_id, token_digest and expires_at (now() + interval '90 days').
// Creation time and bindings are immutable; revocation is permanent, DELETE retains 30 days.
export const customerSessions = pgTable(
  'customer_sessions',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    customerAccountId: uuid('customer_account_id').notNull(),
    tokenDigest: bytea('token_digest').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokeReason: text('revoke_reason'),
    ...timestamps(),
  },
  (t) => [
    unique('customer_sessions_tenant_id_id_key').on(t.tenantId, t.id),
    unique('customer_sessions_token_key').on(t.tenantId, t.tokenDigest),
    unique('customer_sessions_account_key').on(t.tenantId, t.id, t.customerAccountId),
    foreignKey({
      name: 'customer_sessions_account_fk',
      columns: [t.tenantId, t.customerAccountId],
      foreignColumns: [customerAccounts.tenantId, customerAccounts.id],
    }).onDelete('restrict'),
    check('customer_sessions_token_digest_length', sql`octet_length(${t.tokenDigest})=32`),
    check('customer_sessions_lifetime', sql`${t.expiresAt}=${t.createdAt}+interval '90 days'`),
    check(
      'customer_sessions_revocation_pair',
      sql`(${t.revokedAt} IS NULL)=(${t.revokeReason} IS NULL)`,
    ),
    check(
      'customer_sessions_revoked_after_created',
      sql`${t.revokedAt} IS NULL OR ${t.revokedAt}>=${t.createdAt}`,
    ),
    check(
      'customer_sessions_revoke_reason',
      sql`${t.revokeReason} IN ('logout','staff','password_reset','merged','tenant_cutoff')`,
    ),
    index('customer_sessions_live_idx')
      .on(t.tenantId, t.customerAccountId)
      .where(sql`${t.revokedAt} IS NULL`),
    tenantIsolation(),
  ],
).enableRLS();

// S12-03a, migration 0110; erd.md §18. A customer's Web Push device bound to the customer session
// that registered it (deleting the session cascades). Endpoint and keys are envelope-encrypted and
// found by endpoint_bidx; they never reach logs, audit or DTOs. spa_app: SELECT, INSERT, DELETE;
// UPDATE only of the endpoint/keys/key_version/last_seen_at/updated_at columns. Use raw sql with
// explicit columns (column grants).
export const customerPushSubscriptions = pgTable(
  'customer_push_subscriptions',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    customerAccountId: uuid('customer_account_id').notNull(),
    customerSessionId: uuid('customer_session_id').notNull(),
    endpointEnc: bytea('endpoint_enc').notNull(),
    p256dhEnc: bytea('p256dh_enc').notNull(),
    authEnc: bytea('auth_enc').notNull(),
    keyVersion: integer('key_version').notNull(),
    endpointBidx: bytea('endpoint_bidx').notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    ...timestamps(),
  },
  (t) => [
    unique('customer_push_subscriptions_tenant_id_id_key').on(t.tenantId, t.id),
    unique('customer_push_subscriptions_endpoint_key').on(t.tenantId, t.endpointBidx),
    check(
      'customer_push_subscriptions_endpoint_envelope',
      sql`octet_length(${t.endpointEnc}) BETWEEN 33 AND 16416`,
    ),
    check(
      'customer_push_subscriptions_p256dh_envelope',
      sql`octet_length(${t.p256dhEnc}) BETWEEN 33 AND 16416`,
    ),
    check(
      'customer_push_subscriptions_auth_envelope',
      sql`octet_length(${t.authEnc}) BETWEEN 33 AND 16416`,
    ),
    check(
      'customer_push_subscriptions_endpoint_bidx_length',
      sql`octet_length(${t.endpointBidx})=32`,
    ),
    check('customer_push_subscriptions_key_version_positive', sql`${t.keyVersion}>=1`),
    foreignKey({
      name: 'customer_push_subscriptions_session_fk',
      columns: [t.tenantId, t.customerSessionId, t.customerAccountId],
      foreignColumns: [
        customerSessions.tenantId,
        customerSessions.id,
        customerSessions.customerAccountId,
      ],
    }).onDelete('cascade'),
    foreignKey({
      name: 'customer_push_subscriptions_account_fk',
      columns: [t.tenantId, t.customerAccountId],
      foreignColumns: [customerAccounts.tenantId, customerAccounts.id],
    }).onDelete('restrict'),
    index('customer_push_subscriptions_session_idx').on(t.tenantId, t.customerSessionId),
    index('customer_push_subscriptions_account_idx').on(t.tenantId, t.customerAccountId),
    tenantIsolation(),
  ],
).enableRLS();

// S11-02b, migration 0103 (lookup_at: 0112, S24-01); erd.md §18. Write raw sql with explicit columns (column grants);
// compute expires_at in SQL (now() + interval), never from an application clock. Immutable
// encrypted phone/server bindings, HMAC code digest only; never log/serialize these rows.
export const customerVerificationCodes = pgTable(
  'customer_verification_codes',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    phoneEnc: bytea('phone_enc').notNull(),
    phoneBidx: bytea('phone_bidx').notNull(),
    keyVersion: integer('key_version').notNull(),
    purpose: text('purpose').notNull(),
    source: text('source').notNull(),
    issuedBy: uuid('issued_by'),
    senderChannelAccountId: uuid('sender_channel_account_id'),
    lookupUid: text('lookup_uid'),
    lookupGlobalId: text('lookup_global_id'),
    customerAccountId: uuid('customer_account_id'),
    customerId: uuid('customer_id'),
    codeDigest: bytea('code_digest').notNull(),
    digestKeyVersion: integer('digest_key_version').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    resendAfter: timestamp('resend_after', { withTimezone: true }).notNull(),
    failedCount: integer('failed_count').notNull().default(0),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    invalidatedAt: timestamp('invalidated_at', { withTimezone: true }),
    lookupAt: timestamp('lookup_at', { withTimezone: true }),
    // S24-03a1: envelope of the 6 digits, counter codes only, nulled on every terminal state (0113).
    codeEnc: bytea('code_enc'),
    ...timestamps(),
  },
  (t) => [
    unique('customer_verification_codes_tenant_id_id_key').on(t.tenantId, t.id),
    unique('customer_verification_codes_proof_key').on(t.tenantId, t.id, t.purpose, t.phoneBidx),
    foreignKey({
      name: 'customer_verification_codes_issued_by_fk',
      columns: [t.tenantId, t.issuedBy],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'customer_verification_codes_sender_fk',
      columns: [t.tenantId, t.senderChannelAccountId],
      foreignColumns: [channelAccounts.tenantId, channelAccounts.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'customer_verification_codes_account_fk',
      columns: [t.tenantId, t.customerAccountId],
      foreignColumns: [customerAccounts.tenantId, customerAccounts.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'customer_verification_codes_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }).onDelete('restrict'),
    check(
      'customer_verification_codes_phone_envelope',
      sql`octet_length(${t.phoneEnc}) BETWEEN 33 AND 16416`,
    ),
    check('customer_verification_codes_phone_bidx_length', sql`octet_length(${t.phoneBidx})=32`),
    check('customer_verification_codes_key_version_positive', sql`${t.keyVersion}>=1`),
    check('customer_verification_codes_purpose', sql`${t.purpose} IN ('register','reset')`),
    check('customer_verification_codes_source', sql`${t.source} IN ('remote','counter')`),
    check(
      'customer_verification_codes_remote_shape',
      sql`${t.source}<>'remote' OR (${t.senderChannelAccountId} IS NOT NULL AND ${t.lookupUid} IS NOT NULL AND ${t.issuedBy} IS NULL)`,
    ),
    check(
      'customer_verification_codes_counter_shape',
      sql`${t.source}<>'counter' OR (${t.issuedBy} IS NOT NULL AND ${t.customerId} IS NOT NULL AND ${t.senderChannelAccountId} IS NULL AND ${t.lookupUid} IS NULL AND ${t.lookupGlobalId} IS NULL)`,
    ),
    check(
      'customer_verification_codes_reset_account',
      sql`${t.purpose}<>'reset' OR ${t.customerAccountId} IS NOT NULL`,
    ),
    check('customer_verification_codes_code_digest_length', sql`octet_length(${t.codeDigest})=32`),
    check(
      'customer_verification_codes_code_enc_envelope',
      sql`${t.codeEnc} IS NULL OR octet_length(${t.codeEnc}) BETWEEN 33 AND 128`,
    ),
    check(
      'customer_verification_codes_code_enc_shape',
      sql`${t.codeEnc} IS NULL OR (${t.source}='counter' AND ${t.consumedAt} IS NULL AND ${t.invalidatedAt} IS NULL)`,
    ),
    check('customer_verification_codes_digest_key_version_positive', sql`${t.digestKeyVersion}>=1`),
    check(
      'customer_verification_codes_lookup_uid_length',
      sql`char_length(${t.lookupUid}) BETWEEN 1 AND 128`,
    ),
    check(
      'customer_verification_codes_lookup_global_id_length',
      sql`char_length(${t.lookupGlobalId}) BETWEEN 1 AND 128`,
    ),
    check(
      'customer_verification_codes_lifetime',
      sql`${t.expiresAt}>${t.createdAt} AND ${t.expiresAt}<=${t.createdAt}+CASE ${t.source} WHEN 'remote' THEN interval '5 minutes' ELSE interval '15 minutes' END`,
    ),
    check(
      'customer_verification_codes_lookup_at_shape',
      sql`${t.lookupAt} IS NULL OR (${t.source}='remote' AND ${t.lookupUid} IS NOT NULL AND ${t.lookupAt}<=${t.createdAt} AND ${t.lookupAt}>=${t.createdAt}-interval '90 days')`,
    ),
    check(
      'customer_verification_codes_resend_window',
      sql`${t.resendAfter} BETWEEN ${t.createdAt} AND ${t.expiresAt}`,
    ),
    check('customer_verification_codes_failed_count_range', sql`${t.failedCount} BETWEEN 0 AND 5`),
    check(
      'customer_verification_codes_failed_count_invalidates',
      sql`${t.failedCount}<5 OR ${t.invalidatedAt} IS NOT NULL`,
    ),
    check(
      'customer_verification_codes_single_outcome',
      sql`${t.consumedAt} IS NULL OR ${t.invalidatedAt} IS NULL`,
    ),
    check('customer_verification_codes_consumed_in_time', sql`${t.consumedAt}<=${t.expiresAt}`),
    check(
      'customer_verification_codes_consumed_after_created',
      sql`${t.consumedAt} IS NULL OR ${t.consumedAt}>=${t.createdAt}`,
    ),
    check(
      'customer_verification_codes_invalidated_after_created',
      sql`${t.invalidatedAt} IS NULL OR ${t.invalidatedAt}>=${t.createdAt}`,
    ),
    uniqueIndex('customer_verification_codes_live_key')
      .on(t.tenantId, t.phoneBidx, t.purpose, t.source)
      .where(sql`${t.consumedAt} IS NULL AND ${t.invalidatedAt} IS NULL`),
    index('customer_verification_codes_phone_idx').on(
      t.tenantId,
      t.phoneBidx,
      t.purpose,
      t.createdAt.desc(),
    ),
    index('customer_verification_codes_customer_idx')
      .on(t.tenantId, t.customerId)
      .where(sql`${t.customerId} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

// Random high-entropy ticket digest; inherited bindings stay on the referenced code. Same raw sql
// column-write contract and SQL-computed expiry as codes; retention and finality enforced by SQL.
export const customerVerificationTickets = pgTable(
  'customer_verification_tickets',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    verificationCodeId: uuid('verification_code_id').notNull(),
    purpose: text('purpose').notNull(),
    phoneBidx: bytea('phone_bidx').notNull(),
    tokenDigest: bytea('token_digest').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    invalidatedAt: timestamp('invalidated_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    unique('customer_verification_tickets_tenant_id_id_key').on(t.tenantId, t.id),
    unique('customer_verification_tickets_token_key').on(t.tenantId, t.tokenDigest),
    unique('customer_verification_tickets_code_key').on(t.tenantId, t.verificationCodeId),
    foreignKey({
      name: 'customer_verification_tickets_code_fk',
      columns: [t.tenantId, t.verificationCodeId, t.purpose, t.phoneBidx],
      foreignColumns: [
        customerVerificationCodes.tenantId,
        customerVerificationCodes.id,
        customerVerificationCodes.purpose,
        customerVerificationCodes.phoneBidx,
      ],
    }).onDelete('restrict'),
    check(
      'customer_verification_tickets_token_digest_length',
      sql`octet_length(${t.tokenDigest})=32`,
    ),
    check(
      'customer_verification_tickets_lifetime',
      sql`${t.expiresAt}>${t.createdAt} AND ${t.expiresAt}<=${t.createdAt}+interval '15 minutes'`,
    ),
    check(
      'customer_verification_tickets_single_outcome',
      sql`${t.consumedAt} IS NULL OR ${t.invalidatedAt} IS NULL`,
    ),
    check('customer_verification_tickets_consumed_in_time', sql`${t.consumedAt}<=${t.expiresAt}`),
    check(
      'customer_verification_tickets_consumed_after_created',
      sql`${t.consumedAt} IS NULL OR ${t.consumedAt}>=${t.createdAt}`,
    ),
    check(
      'customer_verification_tickets_invalidated_after_created',
      sql`${t.invalidatedAt} IS NULL OR ${t.invalidatedAt}>=${t.createdAt}`,
    ),
    tenantIsolation(),
  ],
).enableRLS();

// S19-01a/S19-02b (migration 0106; erd.md §20, decisions 91-94; CLAUDE.md invariants 1, 3, 8, 9):
// customer orders, immutable order lines and the append-only payment ledger. spa_app holds SELECT
// and column-level INSERT/UPDATE grants only (no DELETE anywhere; no UPDATE on items or payments):
// write these tables with raw SQL and explicit column lists, never Drizzle insert() (it names every
// column and fails 42501). customer_order_items.customer_package_id FK and partial index
// exist since migration 0108 (S13-01, raw SQL; customer_packages has no Drizzle table here).
export const customerOrders = pgTable(
  'customer_orders',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    status: text('status', { enum: CUSTOMER_ORDER_STATUSES }).notNull().default('active'),
    cancelReason: text('cancel_reason'),
    version: integer('version').notNull().default(1),
    createdBy: uuid('created_by').notNull(),
    idempotencyKey: text('idempotency_key'),
    requestHash: text('request_hash'),
    ...timestamps(),
  },
  (t) => [
    unique('customer_orders_tenant_id_id_key').on(t.tenantId, t.id),
    unique('customer_orders_customer_key').on(t.tenantId, t.id, t.customerId),
    foreignKey({
      name: 'customer_orders_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'customer_orders_branch_fk',
      columns: [t.tenantId, t.branchId],
      foreignColumns: [branches.tenantId, branches.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'customer_orders_created_by_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    check('customer_orders_status', sql`${t.status} IN (${inList(CUSTOMER_ORDER_STATUSES)})`),
    check(
      'customer_orders_cancel_reason_pair',
      sql`(${t.status} = 'cancelled') = (${t.cancelReason} IS NOT NULL)`,
    ),
    check(
      'customer_orders_cancel_reason_text',
      sql`char_length(${t.cancelReason}) <= 300 AND btrim(${t.cancelReason}) <> ''`,
    ),
    check('customer_orders_version_positive', sql`${t.version} >= 1`),
    check(
      'customer_orders_idempotency_key_length',
      sql`${t.idempotencyKey} IS NULL OR char_length(${t.idempotencyKey}) BETWEEN 1 AND 100`,
    ),
    check(
      'customer_orders_request_hash_length',
      sql`${t.requestHash} IS NULL OR char_length(${t.requestHash}) BETWEEN 1 AND 100`,
    ),
    check(
      'customer_orders_idempotency_pair',
      sql`(${t.idempotencyKey} IS NULL) = (${t.requestHash} IS NULL)`,
    ),
    uniqueIndex('customer_orders_idempotency_key')
      .on(t.tenantId, t.createdBy, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} IS NOT NULL`),
    index('customer_orders_status_idx').on(t.tenantId, t.customerId, t.status),
    index('customer_orders_recent_idx').on(
      t.tenantId,
      t.customerId,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    index('customer_orders_branch_idx').on(t.tenantId, t.branchId, t.createdAt),
    tenantIsolation(),
  ],
).enableRLS();

export const customerOrderItems = pgTable(
  'customer_order_items',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    orderId: uuid('order_id').notNull(),
    kind: text('kind', { enum: CUSTOMER_ORDER_ITEM_KINDS }).notNull(),
    serviceId: uuid('service_id'),
    customerPackageId: uuid('customer_package_id'),
    unitPriceVnd: bigint('unit_price_vnd', { mode: 'number' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    productId: uuid('product_id'),
    quantity: integer('quantity').notNull().default(1),
    costTotalVnd: bigint('cost_total_vnd', { mode: 'number' }),
    // S32-04 (migration 0131): a voucher line. voucher_id references vouchers (composite FK in the
    // migration, hand-written like service_packages); the three snapshot columns freeze the sale.
    voucherId: uuid('voucher_id'),
    voucherName: text('voucher_name'),
    faceValueVnd: bigint('face_value_vnd', { mode: 'number' }),
    validDays: integer('valid_days'),
  },
  (t) => [
    unique('customer_order_items_tenant_id_id_key').on(t.tenantId, t.id),
    foreignKey({
      name: 'customer_order_items_order_fk',
      columns: [t.tenantId, t.orderId],
      foreignColumns: [customerOrders.tenantId, customerOrders.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'customer_order_items_service_fk',
      columns: [t.tenantId, t.serviceId],
      foreignColumns: [services.tenantId, services.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'customer_order_items_product_fk',
      columns: [t.tenantId, t.productId],
      foreignColumns: [products.tenantId, products.id],
    }).onDelete('restrict'),
    check('customer_order_items_kind', sql`${t.kind} IN (${inList(CUSTOMER_ORDER_ITEM_KINDS)})`),
    check('customer_order_items_unit_price_nonneg', sql`${t.unitPriceVnd} >= 0`),
    check(
      'customer_order_items_kind_shape',
      sql`num_nonnulls(${t.serviceId}, ${t.customerPackageId}, ${t.productId}, ${t.voucherId}) = 1 AND (${t.kind} = 'service') = (${t.serviceId} IS NOT NULL) AND (${t.kind} = 'package') = (${t.customerPackageId} IS NOT NULL) AND (${t.kind} = 'product') = (${t.productId} IS NOT NULL) AND (${t.kind} = 'voucher') = (${t.voucherId} IS NOT NULL)`,
    ),
    check(
      'customer_order_items_voucher_snapshot',
      sql`(${t.kind} = 'voucher') = (${t.voucherName} IS NOT NULL AND ${t.faceValueVnd} IS NOT NULL) AND (${t.voucherName} IS NULL OR char_length(${t.voucherName}) BETWEEN 1 AND 120) AND (${t.faceValueVnd} IS NULL OR ${t.faceValueVnd} BETWEEN 1 AND 2147483647) AND (${t.kind} = 'voucher' OR (${t.voucherName} IS NULL AND ${t.faceValueVnd} IS NULL AND ${t.validDays} IS NULL)) AND (${t.validDays} IS NULL OR ${t.validDays} BETWEEN 1 AND 3650)`,
    ),
    check(
      'customer_order_items_voucher_price',
      sql`${t.kind} <> 'voucher' OR ${t.unitPriceVnd} >= 1`,
    ),
    check(
      'customer_order_items_quantity',
      sql`${t.quantity} BETWEEN 1 AND 999 AND (${t.kind} = 'product' OR ${t.quantity} = 1)`,
    ),
    check(
      'customer_order_items_line_total_range',
      sql`${t.unitPriceVnd} * ${t.quantity} <= 2147483647`,
    ),
    check(
      'customer_order_items_cost_total',
      sql`${t.costTotalVnd} IS NULL OR (${t.kind} = 'product' AND ${t.costTotalVnd} >= 0)`,
    ),
    index('customer_order_items_order_idx').on(t.tenantId, t.orderId),
    index('customer_order_items_product_idx')
      .on(t.tenantId, t.productId)
      .where(sql`${t.productId} IS NOT NULL`),
    index('customer_order_items_voucher_idx')
      .on(t.tenantId, t.voucherId)
      .where(sql`${t.voucherId} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

export const customerPayments = pgTable(
  'customer_payments',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    orderId: uuid('order_id'),
    branchId: uuid('branch_id').notNull(),
    amountVnd: bigint('amount_vnd', { mode: 'number' }).notNull(),
    method: text('method', { enum: CUSTOMER_LEDGER_METHODS }).notNull(),
    kind: text('kind', { enum: CUSTOMER_LEDGER_KINDS }).notNull(),
    reversesPaymentId: uuid('reverses_payment_id'),
    reason: text('reason'),
    actorUserId: uuid('actor_user_id'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    grantSource: text('grant_source', { enum: CUSTOMER_GRANT_SOURCES }),
    expiresOn: date('expires_on'),
    grantId: uuid('grant_id'),
    orderItemId: uuid('order_item_id'),
    closeReason: text('close_reason', { enum: CUSTOMER_GRANT_CLOSE_REASONS }),
  },
  (t) => [
    unique('customer_payments_tenant_id_id_key').on(t.tenantId, t.id),
    unique('customer_payments_customer_key').on(t.tenantId, t.id, t.customerId),
    foreignKey({
      name: 'customer_payments_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'customer_payments_order_fk',
      columns: [t.tenantId, t.orderId, t.customerId],
      foreignColumns: [customerOrders.tenantId, customerOrders.id, customerOrders.customerId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'customer_payments_branch_fk',
      columns: [t.tenantId, t.branchId],
      foreignColumns: [branches.tenantId, branches.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'customer_payments_reverses_fk',
      columns: [t.tenantId, t.reversesPaymentId, t.customerId],
      foreignColumns: [t.tenantId, t.id, t.customerId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'customer_payments_actor_user_fk',
      columns: [t.tenantId, t.actorUserId],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'customer_payments_grant_fk',
      columns: [t.tenantId, t.grantId],
      foreignColumns: [t.tenantId, t.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'customer_payments_order_item_fk',
      columns: [t.tenantId, t.orderItemId],
      foreignColumns: [customerOrderItems.tenantId, customerOrderItems.id],
    }).onDelete('restrict'),
    check('customer_payments_amount_positive', sql`${t.amountVnd} > 0`),
    check('customer_payments_method', sql`${t.method} IN (${inList(CUSTOMER_LEDGER_METHODS)})`),
    check('customer_payments_kind', sql`${t.kind} IN (${inList(CUSTOMER_LEDGER_KINDS)})`),
    check(
      'customer_payments_grant_source',
      sql`${t.grantSource} IN (${inList(CUSTOMER_GRANT_SOURCES)})`,
    ),
    check(
      'customer_payments_close_reason',
      sql`${t.closeReason} IN (${inList(CUSTOMER_GRANT_CLOSE_REASONS)})`,
    ),
    check(
      'customer_payments_payment_shape',
      sql`(${t.kind} = 'payment') = (${t.method} IN ('cash', 'transfer', 'card') AND ${t.reversesPaymentId} IS NULL AND ${t.reason} IS NULL AND ${t.grantSource} IS NULL AND ${t.expiresOn} IS NULL AND ${t.grantId} IS NULL AND ${t.orderItemId} IS NULL AND ${t.closeReason} IS NULL)`,
    ),
    check(
      'customer_payments_reversal_shape',
      sql`(${t.kind} = 'reversal') = (${t.method} IN ('cash', 'transfer', 'card') AND ${t.reversesPaymentId} IS NOT NULL AND ${t.reason} IS NOT NULL AND ${t.grantSource} IS NULL AND ${t.expiresOn} IS NULL AND ${t.grantId} IS NULL AND ${t.orderItemId} IS NULL AND ${t.closeReason} IS NULL)`,
    ),
    check(
      'customer_payments_credit_shape',
      sql`(${t.kind} = 'credit') = (${t.method} = 'credit' AND ${t.orderId} IS NOT NULL AND ${t.reversesPaymentId} IS NULL AND ${t.reason} IS NULL AND ${t.grantSource} IS NULL AND ${t.expiresOn} IS NULL AND ${t.orderItemId} IS NULL AND ${t.closeReason} IS NULL)`,
    ),
    check(
      'customer_payments_grant_shape',
      sql`(${t.kind} = 'grant') = (${t.method} = 'grant' AND ${t.orderId} IS NULL AND ${t.reversesPaymentId} IS NULL AND ${t.reason} IS NOT NULL AND ${t.grantSource} IS NOT NULL AND ${t.grantId} IS NULL AND ((${t.grantSource} IS NOT DISTINCT FROM 'voucher') = (${t.orderItemId} IS NOT NULL)) AND ${t.closeReason} IS NULL)`,
    ),
    check(
      'customer_payments_grant_close_shape',
      sql`(${t.kind} = 'grant_close') = (${t.method} = 'grant' AND ${t.orderId} IS NULL AND ${t.reversesPaymentId} IS NULL AND ${t.grantSource} IS NULL AND ${t.expiresOn} IS NULL AND ${t.orderItemId} IS NULL AND ${t.grantId} IS NOT NULL AND ${t.closeReason} IS NOT NULL)`,
    ),
    check(
      'customer_payments_actor_required',
      sql`${t.actorUserId} IS NOT NULL OR (${t.kind} = 'grant_close' AND ${t.closeReason} IS NOT DISTINCT FROM 'expired')`,
    ),
    check(
      'customer_payments_reason_text',
      sql`char_length(${t.reason}) <= 300 AND btrim(${t.reason}) <> ''`,
    ),
    index('customer_payments_recent_idx').on(
      t.tenantId,
      t.customerId,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    index('customer_payments_branch_idx').on(t.tenantId, t.branchId, t.createdAt),
    uniqueIndex('customer_payments_reverses_key')
      .on(t.tenantId, t.reversesPaymentId)
      .where(sql`${t.reversesPaymentId} IS NOT NULL`),
    uniqueIndex('customer_payments_grant_close_key')
      .on(t.tenantId, t.grantId)
      .where(sql`${t.kind} = 'grant_close'`),
    uniqueIndex('customer_payments_grant_item_key')
      .on(t.tenantId, t.orderItemId)
      .where(sql`${t.orderItemId} IS NOT NULL`),
    index('customer_payments_grant_idx')
      .on(t.tenantId, t.grantId)
      .where(sql`${t.grantId} IS NOT NULL`),
    tenantIsolation(),
  ],
).enableRLS();

// In-app voice calls (S36-01a, migration 0152, erd.md §21): one branch per call, at most one open
// call per customer. spa_app may not insert created_at (nor answered_at, ended_at, updated_at), and
// a Drizzle insert() names every column: insert with raw SQL.
export const calls = pgTable(
  'calls',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    direction: text('direction', { enum: CALL_DIRECTIONS }).notNull(),
    status: text('status', { enum: CALL_STATUSES }).notNull(),
    staffUserId: uuid('staff_user_id'),
    // Migration 0153: null while waiting and on older rows; read COALESCE(ringing_at, created_at).
    ringingAt: timestamp('ringing_at', { withTimezone: true }),
    answeredAt: timestamp('answered_at', { withTimezone: true }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    unique('calls_tenant_id_id_key').on(t.tenantId, t.id),
    foreignKey({
      name: 'calls_branch_fk',
      columns: [t.tenantId, t.branchId],
      foreignColumns: [branches.tenantId, branches.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'calls_customer_fk',
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'calls_staff_fk',
      columns: [t.tenantId, t.staffUserId],
      foreignColumns: [users.tenantId, users.id],
    }).onDelete('restrict'),
    check('calls_direction', sql`${t.direction} IN (${inList(CALL_DIRECTIONS)})`),
    check('calls_status', sql`${t.status} IN (${inList(CALL_STATUSES)})`),
    check(
      'calls_ended_at',
      sql`${t.status} = 'callback' OR (${t.status} IN (${inList(CALL_OPEN_STATUSES)})) = (${t.endedAt} IS NULL)`,
    ),
    check(
      'calls_answered_at',
      sql`(${t.status} IN ('active', 'ended')) = (${t.answeredAt} IS NOT NULL) AND (${t.answeredAt} IS NULL OR ${t.staffUserId} IS NOT NULL)`,
    ),
    check('calls_outbound_staff', sql`${t.direction} = 'inbound' OR ${t.staffUserId} IS NOT NULL`),
    uniqueIndex('calls_customer_open_key')
      .on(t.tenantId, t.customerId)
      .where(sql`${t.status} IN (${inList(CALL_OPEN_STATUSES)})`),
    index('calls_branch_open_idx')
      .on(t.tenantId, t.branchId, t.createdAt)
      .where(sql`${t.status} IN (${inList(CALL_OPEN_STATUSES)})`),
    index('calls_callback_idx')
      .on(t.tenantId, t.branchId, t.createdAt)
      .where(sql`${t.status} = 'callback' AND ${t.endedAt} IS NULL`),
    index('calls_customer_idx').on(t.tenantId, t.customerId, t.createdAt),
    index('calls_staff_idx').on(t.tenantId, t.staffUserId, t.createdAt),
    tenantIsolation(),
  ],
).enableRLS();

// Staff on duty for in-app calls (S36-05a, migration 0153, erd.md §21): one row per staff member, on
// duty while on_until > now(). Which branches' calls ring them is decided by `call.answer`, not by this
// table. spa_app may not insert created_at, and a Drizzle insert() names every column: insert with raw SQL.
export const callDuty = pgTable(
  'call_duty',
  {
    tenantId: uuid('tenant_id').notNull(),
    userId: uuid('user_id').notNull(),
    onUntil: timestamp('on_until', { withTimezone: true }).notNull(),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'call_duty_pkey', columns: [t.tenantId, t.userId] }),
    foreignKey({
      name: 'call_duty_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    tenantIsolation(),
  ],
).enableRLS();
