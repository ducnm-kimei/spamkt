// S3-03a, migration 0044: real spa_app profile writes and guarded merge transactions.
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  branches,
  users,
  customers,
  customerIdentities,
  conversations,
} from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { errorSqlState, failureOf, sqlState } from '../support/db.js';

const asApp = (tenantId: string, statement: SQL) =>
  withTenant(tenantId, (tx) => tx.execute(statement));

async function fixture() {
  const tenantId = await createTestTenant('Customer profile merge');
  const branchId = uuidv7();
  const userId = uuidv7();
  const accountId = uuidv7();
  const k = uuidv7();
  const m = uuidv7();
  const child = uuidv7();
  const x = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: 'Branch' });
    await tx.insert(users).values({ id: userId, tenantId, fullName: 'User', email: 'user@spa.vn' });
    const result = await createChannelAccount(
      tx,
      { id: accountId, tenantId, branchId, kind: 'zalo_personal', createdBy: userId },
      1,
    );
    expect(result).toEqual({ ok: true, id: accountId });
    for (const id of [k, m, child, x]) {
      await tx.insert(customers).values({
        id,
        tenantId,
        primaryBranchId: branchId,
        source: 'manual',
      });
    }
    for (const customerId of [m, x]) {
      await tx.insert(customerIdentities).values({
        tenantId,
        customerId,
        kind: 'zalo_uid',
        channelAccountId: accountId,
        value: customerId,
      });
      await tx.insert(conversations).values({
        tenantId,
        customerId,
        channelAccountId: accountId,
        branchId,
        threadType: 'user',
        threadId: customerId,
        statusAt: new Date(),
        lastMessageAt: new Date(),
      });
    }
    await tx.execute(sql`INSERT INTO customer_identities
      (id,tenant_id,customer_id,kind,value,value_bidx)
      VALUES (${uuidv7()},${tenantId},${m},'phone','+84900000001',decode(repeat('aa',32),'hex'))`);
    await tx.execute(sql`UPDATE customers SET merged_into_id=${m},merged_at=now()
      WHERE id=${child}`);
  });
  return { tenantId, userId, k, m, child, x };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function merge(a: Fixture) {
  const mergeId = uuidv7();
  await withTenant(a.tenantId, async (tx) => {
    const locked = await tx.execute(sql`SELECT id FROM customers
      WHERE id IN (${a.k},${a.m}) ORDER BY id FOR UPDATE`);
    expect(locked.rowCount).toBe(2);
    const customer = await tx.execute(sql`UPDATE customers
      SET merged_into_id=${a.k},merged_at=now(),version=version+1 WHERE id=${a.m}`);
    expect(customer.rowCount).toBe(1);
    const identities = await tx.execute(sql`UPDATE customer_identities
      SET customer_id=${a.k} WHERE customer_id=${a.m}`);
    expect(identities.rowCount).toBe(2);
    const threads = await tx.execute(sql`UPDATE conversations
      SET customer_id=${a.k} WHERE customer_id=${a.m}`);
    expect(threads.rowCount).toBe(1);
    const children = await tx.execute(sql`UPDATE customers
      SET merged_into_id=${a.k} WHERE id=${a.child}`);
    expect(children.rowCount).toBe(1);
    const history = await tx.execute(sql`INSERT INTO customer_merges
      (id,tenant_id,kept_customer_id,merged_customer_id,actor_user_id,moved)
      VALUES (${mergeId},${a.tenantId},${a.k},${a.m},${a.userId},
        '{"identities":2,"conversations":1,"assignees":0,"tags":0,"merged_children":1}')`);
    expect(history.rowCount).toBe(1);
  });
  return mergeId;
}

afterAll(closeDatabase);

describe('customer profile and merge as spa_app', () => {
  it('uses stored search columns as index conditions under spa_app RLS', async () => {
    const a = await fixture();
    await withTenant(a.tenantId, async (tx) => {
      const role = await tx.execute(sql`SELECT current_user AS role`);
      expect(role.rows).toEqual([{ role: 'spa_app' }]);
      await tx.execute(sql`UPDATE customers SET full_name='Nguyễn Thị Hồng' WHERE id=${a.k}`);
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const names = await tx.execute(sql`EXPLAIN (FORMAT JSON) SELECT id FROM customers
        WHERE tenant_id=${a.tenantId} AND merged_into_id IS NULL
          AND name_fold ~>=~ 'nguyen' AND name_fold ~<~ 'nguyeo'`);
      expect(JSON.stringify(names.rows)).toMatch(/"Index Cond":"[^"]*name_fold/);
      const phones = await tx.execute(sql`EXPLAIN (FORMAT JSON) SELECT id FROM customer_identities
        WHERE tenant_id=${a.tenantId} AND phone_tail IS NOT NULL AND phone_tail = '0001'`);
      expect(JSON.stringify(phones.rows)).toMatch(/"Index Cond":"[^"]*phone_tail/);
      const found = await tx.execute(sql`SELECT id FROM customers
        WHERE tenant_id=${a.tenantId} AND merged_into_id IS NULL
          AND name_fold ~>=~ 'nguyen' AND name_fold ~<~ 'nguyeo'`);
      expect(found.rows).toEqual([{ id: a.k }]);
      const tail = await tx.execute(sql`SELECT customer_id FROM customer_identities
        WHERE tenant_id=${a.tenantId} AND phone_tail = '0001'`);
      expect(tail.rows).toEqual([{ customer_id: a.m }]);
    });
  });

  it('updates profile with an optimistic version predicate', async () => {
    const a = await fixture();
    const update = () =>
      withTenant(a.tenantId, (tx) =>
        tx
          .update(customers)
          .set({
            fullName: 'Nguyễn Thị Hồng',
            birthDate: '1990-01-01',
            gender: 'female',
            address: 'Test address',
            tier: 'loyal',
            stage: 'booked',
            customFields: { preference: 'test' },
            version: sql`version + 1`,
          })
          .where(and(eq(customers.id, a.k), eq(customers.version, 1)))
          .returning({ version: customers.version }),
      );
    expect(await update()).toEqual([{ version: 2 }]);
    expect(await update()).toEqual([]);
  });

  it('merges in one transaction, flattens children and isolates history', async () => {
    const a = await fixture();
    const b = await fixture();
    const mergeId = await merge(a);
    const result = await asApp(
      a.tenantId,
      sql`SELECT id,merged_into_id,version FROM customers
        WHERE id IN (${a.m},${a.child}) ORDER BY id`,
    );
    expect(result.rows).toHaveLength(2);
    expect(result.rows.every((r) => r.merged_into_id === a.k)).toBe(true);
    expect(result.rows.find((r) => r.id === a.m)?.version).toBe(2);
    const identities = await asApp(
      a.tenantId,
      sql`SELECT id FROM customer_identities WHERE customer_id=${a.k}`,
    );
    expect(identities.rowCount).toBe(2);
    const threads = await asApp(
      a.tenantId,
      sql`SELECT id FROM conversations WHERE customer_id=${a.k}`,
    );
    expect(threads.rowCount).toBe(1);
    const history = sql`SELECT id FROM customer_merges WHERE id=${mergeId}`;
    expect((await asApp(a.tenantId, history)).rowCount).toBe(1);
    expect((await asApp(b.tenantId, history)).rowCount).toBe(0);
    const error = await failureOf(() =>
      asApp(
        a.tenantId,
        sql`UPDATE customers SET merged_into_id=${b.k},merged_at=now() WHERE id=${a.x}`,
      ),
    );
    expect(errorSqlState(error)).toBe('23503');
  });

  it('enforces merge ordering, finality and identity write boundaries', async () => {
    const a = await fixture();
    await merge(a);
    const denied: [SQL, string][] = [
      [sql`UPDATE customers SET merged_into_id=NULL,merged_at=NULL WHERE id=${a.m}`, '42501'],
      [sql`UPDATE customers SET merged_into_id=${a.m},merged_at=now() WHERE id=${a.x}`, '23514'],
      [sql`UPDATE customer_identities SET customer_id=${a.k} WHERE customer_id=${a.x}`, '23514'],
      [sql`UPDATE conversations SET customer_id=${a.k} WHERE customer_id=${a.x}`, '23514'],
      [sql`DELETE FROM customer_identities WHERE kind='zalo_uid'`, '42501'],
      [sql`UPDATE customer_identities SET value=value`, '42501'],
      [
        sql`INSERT INTO customer_merges
          (id,tenant_id,kept_customer_id,merged_customer_id,actor_user_id,moved,created_at)
          VALUES (${uuidv7()},${a.tenantId},${a.k},${a.x},${a.userId},'{}',now())`,
        '42501',
      ],
      [sql`UPDATE customer_merges SET moved=moved`, '42501'],
      [sql`DELETE FROM customer_merges`, '42501'],
    ];
    for (const [statement, code] of denied) {
      expect(await sqlState(asApp(a.tenantId, statement))).toBe(code);
    }
    expect(
      (await asApp(a.tenantId, sql`DELETE FROM customer_identities WHERE kind='phone'`)).rowCount,
    ).toBe(1);
    expect(
      (await asApp(a.tenantId, sql`SELECT customer_name_fold('Nguyễn Thị Hồng') AS folded`)).rows,
    ).toEqual([{ folded: 'nguyen thi hong' }]);
  });
});
