// S3-11d: catalog coverage must include tables even when spa_app has no column grants.
import { sql } from 'drizzle-orm';
import { afterAll, expect, it } from 'vitest';
import {
  CUSTOMER_LINKS,
  HANDLED,
  uncoveredTables,
} from '../../src/modules/customer/customer-merge.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

it('catalog includes every customer link in both directions', async () => {
  const tenantId = await createTestTenant('Merge catalog');
  const catalog = await withTenant(tenantId, (tx) =>
    tx.execute<{ name: string }>(sql`
    SELECT c.relname AS name FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND NOT c.relispartition
    AND (EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid
      AND a.attname = 'customer_id' AND a.attnum > 0 AND NOT a.attisdropped)
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_constraint f WHERE f.conrelid = c.oid
        AND f.contype = 'f' AND f.confrelid = 'public.customers'::regclass))`),
  );
  expect(uncoveredTables(catalog.rows.map((r) => r.name))).toEqual({ missing: [], stale: [] });
});

it.each([
  [
    ['customer_identities', 'new_table_with_customer_id'],
    { missing: ['new_table_with_customer_id'], stale: [] },
  ],
  [[], { missing: [], stale: ['customer_identities'] }],
  [['customer_identities', 'customer_identities'], { missing: [], stale: [] }],
] as const)('pure registry comparison reports missing and stale links: %j', (catalog, expected) => {
  expect(uncoveredTables(catalog, { customer_identities: 'move' })).toEqual(expected);
});

it('pure registry comparison covers every move and union with an applyMerge step', () => {
  expect([...HANDLED].sort()).toEqual(
    Object.entries(CUSTOMER_LINKS)
      .filter(([, mode]) => mode === 'move' || mode === 'union')
      .map(([table]) => table)
      .sort(),
  );
});
