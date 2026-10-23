// The post-migration catalog gate's verdict (test/support/db-catalog-check.ts, S1-01c) on psql -At
// output. That the migrated database passes is test/db/rls-safety.test.ts's live test (same
// validator and SHIPPED_OPTIONS); test/db/migrate-gate.test.sh checks the `make migrate` wiring.
import { describe, expect, it } from 'vitest';
import { gate } from '../support/db-catalog-check.js';
import { readCatalog } from '../support/db-catalog.js';
import { onFreshConnection } from '../support/db.js';

describe('catalog gate verdict', () => {
  it('fails with exit 1 and one line per violation', async () => {
    const snapshot = await readCatalog((text) => onFreshConnection((query) => query(text)));
    const tenants = snapshot.relations.find((r) => r.schema === 'public' && r.name === 'tenants');
    tenants!.rls = false;
    // As psql -At prints CATALOG_SQL's single jsonb value: one line of JSON.
    expect(gate(`${JSON.stringify(snapshot)}\n`)).toEqual({
      code: 1,
      lines: ['catalog-gate: rls-disabled: public.tenants'],
    });
  });

  it.each([
    ['no output (psql failed)', ''],
    ['an error instead of a snapshot', 'psql: error: connection refused'],
    ['two snapshots', '{"a":1}\n{"a":2}'],
    ['a snapshot of the wrong shape', '{"relations":"x"}'],
  ])('reports a failed inspection as exit 2: %s', (_name, output) => {
    expect(gate(output).code).toBe(2);
  });
});
