// S15-09a: real-role probes; spa_migrator cannot SET ROLE (owner SQL checks live beside this file).
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import {
  onFreshConnection,
  onGatewayConnection,
  onRelayConnection,
  sqlState,
} from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const tables = ['zalo_profile_lookups', 'customer_identity_conflicts'] as const;
const asApp = (tenant: string, statement: SQL) => withTenant(tenant, (tx) => tx.execute(statement));
afterAll(closeDatabase);

async function fixture() {
  const tenant = await createTestTenant('Profile lookup');
  const [branch, account, customer, other, resolver, conflict] = [
    uuidv7(),
    uuidv7(),
    uuidv7(),
    uuidv7(),
    uuidv7(),
    uuidv7(),
  ] as const;
  await withTenant(tenant, async (tx) => {
    await tx.execute(
      sql`INSERT INTO branches (id, tenant_id, name) VALUES (${branch}, ${tenant}, 'Branch')`,
    );
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email)
      VALUES (${resolver}, ${tenant}, 'Resolver', 'profile@example.test')`);
    await tx.execute(sql`INSERT INTO channel_accounts (id, tenant_id, branch_id, kind)
      VALUES (${account}, ${tenant}, ${branch}, 'zalo_personal')`);
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source)
      VALUES (${customer}, ${tenant}, ${branch}, 'zalo'), (${other}, ${tenant}, ${branch}, 'manual')`);
    await tx.execute(sql`INSERT INTO zalo_profile_lookups (tenant_id, channel_account_id, uid)
      VALUES (${tenant}, ${account}, 'uid-a')`);
    await tx.execute(sql`INSERT INTO customer_identity_conflicts
      (id, tenant_id, kind, customer_id, other_customer_id, channel_account_id)
      VALUES (${conflict}, ${tenant}, 'phone', ${customer}, ${other}, ${account})`);
  });
  return { tenant, account, customer, other, resolver, conflict };
}

describe('S15-09a profile tables as runtime roles', () => {
  it('allows spa_app INSERT, SELECT and all granted state updates in its tenant', async () => {
    const a = await fixture();
    expect(
      (
        await asApp(
          a.tenant,
          sql`SELECT uid, status, attempts, last_error FROM zalo_profile_lookups`,
        )
      ).rows,
    ).toEqual([{ uid: 'uid-a', status: 'pending', attempts: 0, last_error: null }]);
    for (const status of ['done', 'missing', 'failed', 'pending']) {
      expect(
        (
          await asApp(
            a.tenant,
            sql`UPDATE zalo_profile_lookups SET status = ${status}, attempts = 1000,
        next_attempt_at = now() + interval '1 minute', last_error = 'profile_failed', updated_at = now()`,
          )
        ).rowCount,
      ).toBe(1);
    }
    expect(
      (
        await asApp(
          a.tenant,
          sql`UPDATE customer_identity_conflicts SET status = 'resolved',
      resolved_at = now(), resolved_by = ${a.resolver}, updated_at = now()
      WHERE id = ${a.conflict} RETURNING status, resolved_by`,
        )
      ).rows,
    ).toEqual([{ status: 'resolved', resolved_by: a.resolver }]);
  });

  it('hides tenant B from A for SELECT/UPDATE and rejects INSERT with B tenant_id', async () => {
    const a = await fixture();
    const b = await fixture();
    for (const table of tables) {
      expect(
        (
          await asApp(
            a.tenant,
            sql`SELECT tenant_id FROM ${sql.identifier(table)} WHERE tenant_id = ${b.tenant}`,
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await asApp(
            a.tenant,
            sql`UPDATE ${sql.identifier(table)} SET updated_at = now() WHERE tenant_id = ${b.tenant}`,
          )
        ).rowCount,
      ).toBe(0);
    }
    for (const statement of [
      sql`INSERT INTO zalo_profile_lookups (tenant_id, channel_account_id, uid) VALUES (${b.tenant}, ${b.account}, 'foreign')`,
      sql`INSERT INTO customer_identity_conflicts (id, tenant_id, kind, customer_id, other_customer_id)
        VALUES (${uuidv7()}, ${b.tenant}, 'uid', ${b.customer}, ${b.other})`,
    ])
      expect(await sqlState(asApp(a.tenant, statement))).toBe('42501');
    for (const statement of [
      sql`INSERT INTO zalo_profile_lookups (tenant_id, channel_account_id, uid) VALUES (${a.tenant}, ${b.account}, 'foreign')`,
      sql`INSERT INTO customer_identity_conflicts (id, tenant_id, kind, customer_id, other_customer_id, channel_account_id)
        VALUES (${uuidv7()}, ${a.tenant}, 'uid', ${a.customer}, ${a.other}, ${b.account})`,
    ])
      expect(await sqlState(asApp(a.tenant, statement))).toBe('23503');
  });

  it.each(tables)('%s fails on a fresh connection without app.tenant_id (42704)', async (table) => {
    expect(await sqlState(onFreshConnection((q) => q(`SELECT 1 FROM ${table}`)))).toBe('42704');
  });

  it('denies UPDATE of identity columns and DELETE/TRUNCATE (42501)', async () => {
    const a = await fixture();
    for (const [table, column] of [
      ['zalo_profile_lookups', 'uid'],
      ['zalo_profile_lookups', 'channel_account_id'],
      ['customer_identity_conflicts', 'kind'],
      ['customer_identity_conflicts', 'customer_id'],
      ['customer_identity_conflicts', 'other_customer_id'],
      ['customer_identity_conflicts', 'channel_account_id'],
    ] as const) {
      expect(
        await sqlState(
          asApp(
            a.tenant,
            sql`UPDATE ${sql.identifier(table)}
        SET ${sql.identifier(column)} = ${sql.identifier(column)}`,
          ),
        ),
      ).toBe('42501');
    }
    for (const table of tables) {
      expect(await sqlState(asApp(a.tenant, sql`DELETE FROM ${sql.identifier(table)}`))).toBe(
        '42501',
      );
      expect(await sqlState(asApp(a.tenant, sql`TRUNCATE ${sql.identifier(table)}`))).toBe('42501');
    }
  });

  it.each(tables)(
    '%s refuses SELECT to gateway, platform and relay with a tenant set (42501)',
    async (table) => {
      const a = await fixture();
      expect(
        await sqlState(
          withPlatformTenant(a.tenant, (tx) =>
            tx.execute(sql`SELECT 1 FROM ${sql.identifier(table)}`),
          ),
        ),
      ).toBe('42501');
      for (const connect of [onGatewayConnection, onRelayConnection]) {
        expect(
          await sqlState(
            connect(async (q) => {
              await q('BEGIN');
              try {
                await q("SELECT set_config('app.tenant_id', $1, true)", [a.tenant]);
                return await q(`SELECT 1 FROM ${table}`);
              } finally {
                await q('ROLLBACK');
              }
            }),
          ),
        ).toBe('42501');
      }
    },
  );
});
