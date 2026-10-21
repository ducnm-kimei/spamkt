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
  check,
  customType,
  foreignKey,
  integer,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { v7 as uuidv7 } from 'uuid';

const id = () =>
  uuid('id')
    .primaryKey()
    .$defaultFn(() => uuidv7());

// Rows of the tenant set by withTenant (set_config('app.tenant_id', <id>, true)). No missing_ok and
// no NULL fallback: a query without tenant context fails instead of returning nothing. Applies to
// every role (PUBLIC); with FORCE in the migration, to the owner spa_migrator too.
const tenantIsolation = () => {
  const ownTenant = sql`tenant_id = current_setting('app.tenant_id')::uuid`;
  return pgPolicy('tenant_isolation', {
    as: 'permissive',
    for: 'all',
    to: 'public',
    using: ownTenant,
    withCheck: ownTenant,
  });
};

const timestamps = () => ({
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

// A tenant (spa brand) is its own tenant-scoped root: tenant_id always equals id, so the same RLS
// policy as every other table applies. Insert with the same value in both, e.g.
// `const id = uuidv7(); insert(tenants).values({ id, tenantId: id, name })`.
export const tenants = pgTable(
  'tenants',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    name: text('name').notNull(),
    ...timestamps(),
  },
  (t) => [
    check('tenants_tenant_id_is_id', sql`${t.tenantId} = ${t.id}`),
    unique('tenants_tenant_id_id_key').on(t.tenantId, t.id),
    tenantIsolation(),
  ],
).enableRLS();

// A branch (spa location) belongs to exactly one tenant, through the tenant-leading composite key.
export const branches = pgTable(
  'branches',
  {
    id: id(),
    tenantId: uuid('tenant_id').notNull(),
    name: text('name').notNull(),
    ...timestamps(),
  },
  (t) => [
    unique('branches_tenant_id_id_key').on(t.tenantId, t.id),
    foreignKey({
      name: 'branches_tenant_fk',
      columns: [t.tenantId, t.tenantId],
      foreignColumns: [tenants.tenantId, tenants.id] as [AnyPgColumn, AnyPgColumn],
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
