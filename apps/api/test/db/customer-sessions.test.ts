// S11-02c: real spa_app/RLS, synthetic digests; no external services.
import { randomBytes } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { onFreshConnection, sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);
async function world() {
  const tenantId = await createTestTenant(`Sessions ${uuidv7()}`);
  const customerId = uuidv7();
  const accountId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.execute(
      sql`INSERT INTO customers (id,tenant_id,source) VALUES (${customerId},${tenantId},'manual')`,
    );
    await tx.execute(sql`INSERT INTO customer_accounts (id,tenant_id,phone_enc,phone_bidx,key_version,
      phone_verified_at,customer_id,terms_accepted_at,terms_version)
      VALUES (${accountId},${tenantId},${randomBytes(33)},${randomBytes(32)},1,now(),${customerId},now(),'v1')`);
  });
  return { tenantId, customerId, accountId };
}
type World = Awaited<ReturnType<typeof world>>;
type Values = Record<string, SQL>;
const exec = (w: World, q: SQL) => withTenant(w.tenantId, (tx) => tx.execute(q));
const insert = (tx: Tx, values: Values) =>
  tx.execute(sql`INSERT INTO customer_sessions
  (${sql.join(
    Object.keys(values).map((c) => sql.identifier(c)),
    sql`, `,
  )})
  VALUES (${sql.join(Object.values(values), sql`, `)}) RETURNING id`);
function session(w: World, over: Values = {}): Values {
  return {
    id: sql`${uuidv7()}`,
    tenant_id: sql`${w.tenantId}`,
    customer_account_id: sql`${w.accountId}`,
    token_digest: sql`${randomBytes(32)}`,
    expires_at: sql`now()+interval '90 days'`,
    ...over,
  };
}
const add = (w: World, values = session(w)) => withTenant(w.tenantId, (tx) => insert(tx, values));

describe('S11-02c customer sessions', () => {
  it('accepts exactly 90 days and server-owned defaults; updates activity', async () => {
    const w = await world();
    await add(w);
    expect(
      (
        await exec(
          w,
          sql`SELECT expires_at=created_at+interval '90 days' AS lifetime,
      created_at=updated_at AS defaults,last_seen_at,revoked_at,revoke_reason FROM customer_sessions`,
        )
      ).rows,
    ).toEqual([
      { lifetime: true, defaults: true, last_seen_at: null, revoked_at: null, revoke_reason: null },
    ]);
    await exec(w, sql`UPDATE customer_sessions SET last_seen_at=now(),updated_at=now()`);
    expect(
      (await exec(w, sql`SELECT last_seen_at IS NOT NULL AS seen FROM customer_sessions`)).rows,
    ).toEqual([{ seen: true }]);
  });

  it.each<[string, Values]>([
    ['89 days', { expires_at: sql`now()+interval '89 days'` }],
    ['91 days', { expires_at: sql`now()+interval '91 days'` }],
    ['90 days plus a second', { expires_at: sql`now()+interval '90 days 1 second'` }],
    ['31-byte digest', { token_digest: sql`${randomBytes(31)}` }],
  ])('rejects %s', async (_name, over) => {
    const w = await world();
    expect(await sqlState(add(w, session(w, over)))).toBe('23514');
  });

  it('makes token digests unique only within the tenant', async () => {
    const a = await world();
    const b = await world();
    const digest = sql`${randomBytes(32)}`;
    await add(a, session(a, { token_digest: digest }));
    expect(await sqlState(add(a, session(a, { token_digest: digest })))).toBe('23505');
    await add(b, session(b, { token_digest: digest }));
  });

  it.each(['logout', 'staff', 'password_reset', 'merged', 'tenant_cutoff'])(
    'keeps the first revocation and reason %s even when updated or cleared',
    async (reason) => {
      const w = await world();
      await add(w);
      const first = (
        await exec(
          w,
          sql`UPDATE customer_sessions SET revoked_at=now(),revoke_reason=${reason}
        RETURNING revoked_at,revoke_reason`,
        )
      ).rows;
      expect(
        (
          await exec(
            w,
            sql`SELECT revoked_at > now()-interval '5 minutes'
              AND revoked_at <= now() AS recent FROM customer_sessions`,
          )
        ).rows,
      ).toEqual([{ recent: true }]);
      for (const assignment of [
        sql`revoked_at=now()+interval '1 second',revoke_reason='staff'`,
        sql`revoked_at=NULL,revoke_reason=NULL`,
      ]) {
        expect(
          (
            await exec(
              w,
              sql`UPDATE customer_sessions SET ${assignment} RETURNING revoked_at,revoke_reason`,
            )
          ).rows,
        ).toEqual(first);
      }
      expect(
        (
          await exec(
            w,
            sql`UPDATE customer_sessions SET revoked_at=now(),revoke_reason='staff'
        WHERE revoked_at IS NULL RETURNING id`,
          )
        ).rows,
      ).toEqual([]);
    },
  );

  it.each([
    sql`revoked_at=now()`,
    sql`revoke_reason='logout'`,
    sql`revoked_at=now(),revoke_reason='other'`,
  ])('rejects unpaired or unknown revocation %#', async (assignment) => {
    const w = await world();
    await add(w);
    expect(await sqlState(exec(w, sql`UPDATE customer_sessions SET ${assignment}`))).toBe('23514');
  });

  it.each([0, 40])('stamps first revocation at DB now for a %i-day-old session', async (age) => {
    const w = await world();
    const id = uuidv7();
    await asOwnerTenant(w.tenantId, (c) =>
      c.query(
        `INSERT INTO customer_sessions
          (id,tenant_id,customer_account_id,token_digest,created_at,expires_at)
          VALUES ($1,$2,$3,$4,now()-$5::int*interval '1 day',
            now()-$5::int*interval '1 day'+interval '90 days')`,
        [id, w.tenantId, w.accountId, randomBytes(32), age],
      ),
    );
    const first = (
      await exec(
        w,
        sql`UPDATE customer_sessions SET revoked_at=${age === 40 ? sql`created_at` : sql`now()-interval '31 days'`},
          revoke_reason='logout',updated_at=now()
          WHERE id=${id} RETURNING revoked_at,revoke_reason`,
      )
    ).rows;
    expect(first).toEqual([{ revoked_at: expect.any(Date), revoke_reason: 'logout' }]);
    expect(
      (
        await exec(
          w,
          sql`SELECT revoked_at > now()-interval '5 minutes'
            AND revoked_at <= now() AS recent FROM customer_sessions WHERE id=${id}`,
        )
      ).rows,
    ).toEqual([{ recent: true }]);
    expect(await sqlState(exec(w, sql`DELETE FROM customer_sessions WHERE id=${id}`))).toBe(
      '42501',
    );
    expect(
      (
        await exec(
          w,
          sql`UPDATE customer_sessions SET revoked_at=NULL,revoke_reason=NULL
            WHERE id=${id} RETURNING revoked_at,revoke_reason`,
        )
      ).rows,
    ).toEqual(first);
    expect(await sqlState(exec(w, sql`DELETE FROM customer_sessions WHERE id=${id}`))).toBe(
      '42501',
    );
  });

  it('protects INSERT state and UPDATE bindings from spa_app and owner', async () => {
    const w = await world();
    await add(w);
    for (const column of [
      'created_at',
      'updated_at',
      'revoked_at',
      'revoke_reason',
      'last_seen_at',
    ]) {
      expect(
        await sqlState(
          exec(w, sql`INSERT INTO customer_sessions (${sql.identifier(column)}) VALUES (DEFAULT)`),
        ),
      ).toBe('42501');
    }
    for (const [column, value] of [
      ['id', 'gen_random_uuid()'],
      ['tenant_id', 'gen_random_uuid()'],
      ['customer_account_id', 'gen_random_uuid()'],
      ['token_digest', "decode(repeat('01',32),'hex')"],
      ['expires_at', "expires_at+interval '1 second'"],
      ['created_at', "created_at+interval '1 second'"],
    ]) {
      const q = `UPDATE customer_sessions SET ${column}=${value}`;
      expect(await sqlState(exec(w, sql.raw(q)))).toBe('42501');
      expect(await sqlState(asOwnerTenant(w.tenantId, (c) => c.query(q)))).toBe('42501');
    }
    expect(await sqlState(exec(w, sql`DELETE FROM customer_sessions`))).toBe('42501');
  });

  it.each([
    ['revoked 29 days', 40, 29, false],
    ['revoked 31 days', 40, 31, true],
    ['expired 31 days', 121, null, true],
  ] as const)('retains %s until 30 days after ending', async (_name, age, revoked, allowed) => {
    const w = await world();
    const id = uuidv7();
    await asOwnerTenant(w.tenantId, (c) =>
      c.query(
        `INSERT INTO customer_sessions
      (id,tenant_id,customer_account_id,token_digest,created_at,expires_at,revoked_at,revoke_reason)
      VALUES ($1,$2,$3,$4,now()-$5::int*interval '1 day',now()-$5::int*interval '1 day'+interval '90 days',
        CASE WHEN $6::int IS NOT NULL THEN now()-$6::int*interval '1 day' END,
        CASE WHEN $6::int IS NOT NULL THEN 'logout' END)`,
        [id, w.tenantId, w.accountId, randomBytes(32), age, revoked],
      ),
    );
    const pending = exec(w, sql`DELETE FROM customer_sessions WHERE id=${id} RETURNING id`);
    if (allowed) expect((await pending).rows).toEqual([{ id }]);
    else expect(await sqlState(pending)).toBe('42501');
  });

  it('isolates select/update/delete, account references and tenant writes', async () => {
    const a = await world();
    const b = await world();
    await add(a);
    for (const q of [
      sql`SELECT id FROM customer_sessions WHERE tenant_id=${a.tenantId}`,
      sql`UPDATE customer_sessions SET last_seen_at=now() WHERE tenant_id=${a.tenantId} RETURNING id`,
      sql`DELETE FROM customer_sessions WHERE tenant_id=${a.tenantId} RETURNING id`,
    ])
      expect((await exec(b, q)).rows).toEqual([]);
    expect(await sqlState(add(b, session(b, { customer_account_id: sql`${a.accountId}` })))).toBe(
      '23503',
    );
    expect(await sqlState(withTenant(b.tenantId, (tx) => insert(tx, session(a))))).toBe('42501');
  });

  it('accepts customer_app only at customer INSERT and preserves the source guard', async () => {
    const w = await world();
    const appId = uuidv7();
    const syncId = uuidv7();
    await exec(
      w,
      sql`INSERT INTO customers (id,tenant_id,source) VALUES (${appId},${w.tenantId},'customer_app'),(${syncId},${w.tenantId},'zalo_sync')`,
    );
    expect(
      await sqlState(
        exec(
          w,
          sql`INSERT INTO customers (id,tenant_id,source) VALUES (${uuidv7()},${w.tenantId},'app')`,
        ),
      ),
    ).toBe('23514');
    expect(
      await sqlState(exec(w, sql`UPDATE customers SET source='customer_app' WHERE id=${syncId}`)),
    ).toBe('23514');
    expect(await sqlState(exec(w, sql`UPDATE customers SET source='zalo' WHERE id=${appId}`))).toBe(
      '23514',
    );
  });

  it('fails without tenant context', async () => {
    expect(['42704', '22P02']).toContain(
      await sqlState(onFreshConnection((q) => q('SELECT count(*) FROM customer_sessions'))),
    );
  });
});
