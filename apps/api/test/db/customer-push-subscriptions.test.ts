// S12-03a: real spa_app/RLS with synthetic bytes; no push service or external call.
import { randomBytes } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { onFreshConnection, sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);
type Values = Record<string, SQL>;
async function account(tenantId: string) {
  const customerId = uuidv7();
  const accountId = uuidv7();
  const sessionId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.execute(
      sql`INSERT INTO customers (id,tenant_id,source) VALUES (${customerId},${tenantId},'manual')`,
    );
    await tx.execute(sql`INSERT INTO customer_accounts (id,tenant_id,phone_enc,phone_bidx,key_version,
      phone_verified_at,customer_id,terms_accepted_at,terms_version)
      VALUES (${accountId},${tenantId},${randomBytes(33)},${randomBytes(32)},1,now(),${customerId},now(),'v1')`);
    await tx.execute(sql`INSERT INTO customer_sessions (id,tenant_id,customer_account_id,token_digest,expires_at)
      VALUES (${sessionId},${tenantId},${accountId},${randomBytes(32)},now()+interval '90 days')`);
  });
  return { accountId, sessionId };
}
async function world() {
  const tenantId = await createTestTenant(`PushSubs ${uuidv7()}`);
  return { tenantId, ...(await account(tenantId)) };
}
type World = Awaited<ReturnType<typeof world>>;
const exec = (w: { tenantId: string }, q: SQL) => withTenant(w.tenantId, (tx) => tx.execute(q));
function subscription(w: World, over: Values = {}): Values {
  return {
    id: sql`${uuidv7()}`,
    tenant_id: sql`${w.tenantId}`,
    customer_account_id: sql`${w.accountId}`,
    customer_session_id: sql`${w.sessionId}`,
    endpoint_enc: sql`${randomBytes(40)}`,
    p256dh_enc: sql`${randomBytes(40)}`,
    auth_enc: sql`${randomBytes(40)}`,
    key_version: sql`1`,
    endpoint_bidx: sql`${randomBytes(32)}`,
    ...over,
  };
}
const add = (w: { tenantId: string }, values: Values) =>
  exec(
    w,
    sql`INSERT INTO customer_push_subscriptions
  (${sql.join(
    Object.keys(values).map((c) => sql.identifier(c)),
    sql`, `,
  )})
  VALUES (${sql.join(Object.values(values), sql`, `)}) RETURNING id`,
  );

describe('S12-03a customer push subscriptions', () => {
  it('stores a device with server-owned defaults and updates endpoint/keys in place', async () => {
    const w = await world();
    await add(w, subscription(w));
    expect(
      (
        await exec(
          w,
          sql`SELECT last_seen_at IS NOT NULL AS seen, created_at=updated_at AS defaults
            FROM customer_push_subscriptions`,
        )
      ).rows,
    ).toEqual([{ seen: true, defaults: true }]);
    const updated = await exec(
      w,
      sql`UPDATE customer_push_subscriptions
        SET endpoint_enc=${randomBytes(50)},p256dh_enc=${randomBytes(50)},auth_enc=${randomBytes(50)},
          endpoint_bidx=${randomBytes(32)},key_version=2,last_seen_at=now(),updated_at=now()
        RETURNING id`,
    );
    expect(updated.rows).toHaveLength(1);
  });

  it('protects INSERT-only columns and immutable bindings from spa_app and owner', async () => {
    const w = await world();
    await add(w, subscription(w));
    for (const column of ['created_at', 'updated_at']) {
      expect(
        await sqlState(
          exec(
            w,
            sql`INSERT INTO customer_push_subscriptions (${sql.identifier(column)}) VALUES (DEFAULT)`,
          ),
        ),
      ).toBe('42501');
    }
    for (const [column, value] of [
      ['id', 'gen_random_uuid()'],
      ['tenant_id', 'gen_random_uuid()'],
      ['customer_account_id', 'gen_random_uuid()'],
      ['customer_session_id', 'gen_random_uuid()'],
      ['created_at', "created_at+interval '1 second'"],
    ]) {
      const q = `UPDATE customer_push_subscriptions SET ${column}=${value}`;
      expect(await sqlState(exec(w, sql.raw(q)))).toBe('42501');
      expect(await sqlState(asOwnerTenant(w.tenantId, (c) => c.query(q)))).toBe('42501');
    }
  });

  it('refuses a session paired with another account of the same tenant', async () => {
    const w = await world();
    const other = await account(w.tenantId);
    expect(
      await sqlState(add(w, subscription(w, { customer_session_id: sql`${other.sessionId}` }))),
    ).toBe('23503');
    await add(
      w,
      subscription(w, {
        customer_account_id: sql`${other.accountId}`,
        customer_session_id: sql`${other.sessionId}`,
      }),
    );
  });

  it('keeps an endpoint unique within the tenant only', async () => {
    const a = await world();
    const b = await world();
    const bidx = sql`${randomBytes(32)}`;
    await add(a, subscription(a, { endpoint_bidx: bidx }));
    expect(await sqlState(add(a, subscription(a, { endpoint_bidx: bidx })))).toBe('23505');
    await add(b, subscription(b, { endpoint_bidx: bidx }));
  });

  it.each<[string, Values]>([
    ['a 31-byte blind index', { endpoint_bidx: sql`${randomBytes(31)}` }],
    ['a 33-byte blind index', { endpoint_bidx: sql`${randomBytes(33)}` }],
    ['a 32-byte endpoint envelope', { endpoint_enc: sql`${randomBytes(32)}` }],
    ['a 32-byte p256dh envelope', { p256dh_enc: sql`${randomBytes(32)}` }],
    ['a 32-byte auth envelope', { auth_enc: sql`${randomBytes(32)}` }],
    ['an oversized envelope', { endpoint_enc: sql`${randomBytes(16417)}` }],
    ['key_version 0', { key_version: sql`0` }],
  ])('rejects %s', async (_name, over) => {
    const w = await world();
    expect(await sqlState(add(w, subscription(w, over)))).toBe('23514');
  });

  it('isolates select, update, delete and writes between tenants', async () => {
    const a = await world();
    const b = await world();
    await add(a, subscription(a));
    for (const q of [
      sql`SELECT id FROM customer_push_subscriptions WHERE tenant_id=${a.tenantId}`,
      sql`UPDATE customer_push_subscriptions SET last_seen_at=now() WHERE tenant_id=${a.tenantId} RETURNING id`,
      sql`DELETE FROM customer_push_subscriptions WHERE tenant_id=${a.tenantId} RETURNING id`,
    ])
      expect((await exec(b, q)).rows).toEqual([]);
    expect(await sqlState(add(b, subscription(a)))).toBe('42501');
    expect(
      await sqlState(add(b, subscription(b, { customer_session_id: sql`${a.sessionId}` }))),
    ).toBe('23503');
    expect((await exec(a, sql`SELECT id FROM customer_push_subscriptions`)).rows).toHaveLength(1);
  });

  it('lets spa_app delete its own tenant device', async () => {
    const w = await world();
    await add(w, subscription(w));
    expect(
      (await exec(w, sql`DELETE FROM customer_push_subscriptions RETURNING id`)).rows,
    ).toHaveLength(1);
  });

  it('removes the device when the owner deletes an expired session (cascade)', async () => {
    const w = await world();
    const sessionId = uuidv7();
    await asOwnerTenant(w.tenantId, async (c) => {
      await c.query(
        `INSERT INTO customer_sessions
          (id,tenant_id,customer_account_id,token_digest,created_at,expires_at)
          VALUES ($1,$2,$3,$4,now()-interval '121 days',now()-interval '31 days')`,
        [sessionId, w.tenantId, w.accountId, randomBytes(32)],
      );
      await c.query(
        `INSERT INTO customer_push_subscriptions
          (id,tenant_id,customer_account_id,customer_session_id,endpoint_enc,p256dh_enc,auth_enc,key_version,endpoint_bidx)
          VALUES ($1,$2,$3,$4,$5,$6,$7,1,$8)`,
        [
          uuidv7(),
          w.tenantId,
          w.accountId,
          sessionId,
          randomBytes(40),
          randomBytes(40),
          randomBytes(40),
          randomBytes(32),
        ],
      );
    });
    const count = async () =>
      (
        await exec(
          w,
          sql`SELECT count(*)::int AS n FROM customer_push_subscriptions WHERE customer_session_id=${sessionId}`,
        )
      ).rows;
    expect(await count()).toEqual([{ n: 1 }]);
    await asOwnerTenant(w.tenantId, (c) =>
      c.query('DELETE FROM customer_sessions WHERE id=$1', [sessionId]),
    );
    expect(await count()).toEqual([{ n: 0 }]);
  });

  it('fails without tenant context', async () => {
    expect(['42704', '22P02']).toContain(
      await sqlState(
        onFreshConnection((q) => q('SELECT count(*) FROM customer_push_subscriptions')),
      ),
    );
  });
});
