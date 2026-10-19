// Drizzle schema. Every business table (CLAUDE.md invariant 1, tenant-data skill):
//   - UUID v7 primary key, generated in the app (PostgreSQL 16 has no uuidv7());
//   - tenant_id uuid NOT NULL, unique (tenant_id, id), tenant-leading composite foreign keys;
//   - created_at / updated_at timestamptz (UTC).
// RLS (ENABLE + FORCE + policy) and the GRANTs to spa_app are not expressible here: they are added
// by hand to the generated migration SQL, in the same file as CREATE TABLE.
//
// updated_at: set by the database on INSERT, and by Drizzle's $onUpdate on every UPDATE built with
// Drizzle. Raw SQL updates must set it themselves; there is no trigger.
import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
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
  ],
);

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
  ],
);
