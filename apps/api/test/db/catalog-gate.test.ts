// The post-migration catalog gate's verdict (test/support/db-catalog-check.ts, S1-01c) on psql -At
// output. The live snapshot is read here as spa_app with the same CATALOG_SQL; the gate itself runs
// it as spa_migrator in `make migrate` / `make test-db`, and test/db/migrate-gate.test.sh checks
// that wiring on a scratch database.
import { describe, expect, it } from 'vitest';
import { CATALOG_SQL } from '../support/db-catalog.js';
import { gate } from '../support/db-catalog-check.js';
import { onFreshConnection } from '../support/db.js';

/** CATALOG_SQL's single jsonb value as psql -At prints it: one line of JSON. */
async function liveLine(): Promise<string> {
  const [row] = await onFreshConnection((query) => query(CATALOG_SQL));
  return JSON.stringify(row?.snapshot);
}

describe('catalog gate verdict', () => {
  it('passes the migrated test database (whoever reads it: runtime roles are checked by name)', async () => {
    expect(gate(`${await liveLine()}\n`)).toEqual({ code: 0, lines: ['catalog-gate: ok'] });
  });

  it('fails with one line per violation', async () => {
    const snapshot = JSON.parse(await liveLine()) as {
      relations: { schema: string; name: string; rls: boolean }[];
    };
    const tenants = snapshot.relations.find((r) => r.schema === 'public' && r.name === 'tenants');
    tenants!.rls = false;
    expect(gate(JSON.stringify(snapshot))).toEqual({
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
