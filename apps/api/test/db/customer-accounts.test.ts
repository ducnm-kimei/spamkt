// S11-02a; CLAUDE.md invariants 1, 7; erd.md §2.6, §18. Real spa_app, RLS and column grants;
// synthetic ciphertext, blind indexes and hashes only.
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { onFreshConnection, sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c3ludGhldGlj$c3ludGhldGlj';

async function newCustomer(tenantId: string) {
  const id = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${id}, ${tenantId}, 'manual')`),
  );
  return id;
}

type Account = {
  id: string;
  tenantId: string;
  customerId: string;
  phoneEnc: Buffer;
  phoneBidx: Buffer;
  keyVersion: number;
  termsVersion: string;
};
const account = (tenantId: string, customerId: string, over: Partial<Account> = {}): Account => ({
  id: uuidv7(),
  tenantId,
  customerId,
  phoneEnc: randomBytes(33),
  phoneBidx: randomBytes(32),
  keyVersion: 1,
  termsVersion: 'v1',
  ...over,
});
const insertAccount = (tx: Tx, a: Account) =>
  tx.execute(sql`INSERT INTO customer_accounts (id, tenant_id, phone_enc, phone_bidx, key_version,
    phone_verified_at, customer_id, terms_accepted_at, terms_version)
    VALUES (${a.id}, ${a.tenantId}, ${a.phoneEnc}, ${a.phoneBidx}, ${a.keyVersion}, now(),
      ${a.customerId}, now(), ${a.termsVersion})`);
const insertCredential = (tx: Tx, tenantId: string, accountId: string, hash = HASH) =>
  tx.execute(sql`INSERT INTO customer_credentials (tenant_id, customer_account_id, password_hash)
    VALUES (${tenantId}, ${accountId}, ${hash})`);

/** A tenant with one customer, one app account and its credentials. */
async function world() {
  const tenantId = await createTestTenant(`Customer accounts ${uuidv7()}`);
  const customerId = await newCustomer(tenantId);
  const row = account(tenantId, customerId);
  await withTenant(tenantId, async (tx) => {
    await insertAccount(tx, row);
    await insertCredential(tx, tenantId, row.id);
  });
  return { tenantId, customerId, account: row };
}

const run = (tenantId: string, fn: (tx: Tx) => Promise<unknown>) => withTenant(tenantId, fn);
const exec = (tenantId: string, statement: string) =>
  run(tenantId, (tx) => tx.execute(sql.raw(statement)));

describe('S11-02a customer accounts as spa_app', () => {
  it('stores an account and credentials with server-owned defaults', async () => {
    const a = await world();
    await withTenant(a.tenantId, async (tx) => {
      const { rows } = await tx.execute(sql`SELECT c.failed_count, c.lockout_level, c.locked_until,
          c.password_changed_at IS NOT NULL AS changed, a.customer_id
        FROM customer_credentials c JOIN customer_accounts a
          ON a.tenant_id = c.tenant_id AND a.id = c.customer_account_id`);
      expect(rows).toEqual([
        {
          failed_count: 0,
          lockout_level: 0,
          locked_until: null,
          changed: true,
          customer_id: a.customerId,
        },
      ]);
    });
  });

  it('hides tenant A rows from tenant B and refuses writing as tenant A from B', async () => {
    const a = await world();
    const b = await world();
    await withTenant(b.tenantId, async (tx) => {
      for (const query of [
        sql`SELECT id FROM customer_accounts WHERE tenant_id = ${a.tenantId}`,
        sql`SELECT customer_account_id FROM customer_credentials WHERE tenant_id = ${a.tenantId}`,
        sql`UPDATE customer_accounts SET updated_at = now() WHERE id = ${a.account.id}
          RETURNING id`,
        sql`UPDATE customer_credentials SET failed_count = 1
          WHERE customer_account_id = ${a.account.id} RETURNING customer_account_id`,
      ])
        expect((await tx.execute(query)).rows).toEqual([]);
    });
    expect(
      await sqlState(run(b.tenantId, (tx) => insertAccount(tx, account(a.tenantId, a.customerId)))),
    ).toBe('42501');
    expect(
      await sqlState(run(b.tenantId, (tx) => insertCredential(tx, a.tenantId, a.account.id))),
    ).toBe('42501');
  });

  it('refuses a foreign tenant customer or account through the composite keys', async () => {
    const a = await world();
    const b = await world();
    expect(
      await sqlState(run(b.tenantId, (tx) => insertAccount(tx, account(b.tenantId, a.customerId)))),
    ).toBe('23503');
    const orphan = account(b.tenantId, b.customerId);
    await run(b.tenantId, (tx) => insertAccount(tx, orphan));
    expect(
      await sqlState(run(a.tenantId, (tx) => insertCredential(tx, a.tenantId, orphan.id))),
    ).toBe('23503');
  });

  it('keeps the phone blind index unique per tenant only, several accounts per customer', async () => {
    const a = await world();
    const b = await world();
    const same = { phoneBidx: a.account.phoneBidx };
    expect(
      await sqlState(
        run(a.tenantId, (tx) => insertAccount(tx, account(a.tenantId, a.customerId, same))),
      ),
    ).toBe('23505');
    await run(b.tenantId, (tx) => insertAccount(tx, account(b.tenantId, b.customerId, same)));
    await run(a.tenantId, (tx) => insertAccount(tx, account(a.tenantId, a.customerId)));
    await withTenant(a.tenantId, async (tx) => {
      const { rows } = await tx.execute(
        sql`SELECT id FROM customer_accounts WHERE customer_id = ${a.customerId}`,
      );
      expect(rows).toHaveLength(2);
    });
  });

  it.each([
    ['customer_accounts', 'id'],
    ['customer_accounts', 'tenant_id'],
    ['customer_accounts', 'phone_enc'],
    ['customer_accounts', 'phone_bidx'],
    ['customer_accounts', 'key_version'],
    ['customer_accounts', 'phone_verified_at'],
    ['customer_accounts', 'terms_accepted_at'],
    ['customer_accounts', 'terms_version'],
    ['customer_accounts', 'created_at'],
    ['customer_credentials', 'tenant_id'],
    ['customer_credentials', 'customer_account_id'],
    ['customer_credentials', 'password_changed_at'],
    ['customer_credentials', 'created_at'],
  ])('refuses UPDATE of %s.%s', async (table, column) => {
    const a = await world();
    expect(await sqlState(exec(a.tenantId, `UPDATE ${table} SET ${column} = ${column}`))).toBe(
      '42501',
    );
  });

  it.each(['customer_accounts', 'customer_credentials'])('refuses DELETE on %s', async (table) => {
    const a = await world();
    expect(await sqlState(exec(a.tenantId, `DELETE FROM ${table}`))).toBe('42501');
  });

  it.each([
    ['customer_accounts', 'created_at', 'now()'],
    ['customer_accounts', 'updated_at', 'now()'],
    ['customer_credentials', 'created_at', 'now()'],
    ['customer_credentials', 'password_changed_at', 'now()'],
    ['customer_credentials', 'failed_count', '0'],
    ['customer_credentials', 'locked_until', 'now()'],
    ['customer_credentials', 'lockout_level', '0'],
  ])('refuses INSERT naming %s.%s', async (table, column, value) => {
    const a = await world();
    // The column grant is checked before any row is produced, so no other column is needed.
    expect(
      await sqlState(exec(a.tenantId, `INSERT INTO ${table} (${column}) VALUES (${value})`)),
    ).toBe('42501');
  });

  it('lets customer_id move only to the merge target of its customer', async () => {
    const a = await world();
    const target = await newCustomer(a.tenantId);
    const move = (to: string) =>
      run(a.tenantId, (tx) =>
        tx.execute(sql`UPDATE customer_accounts SET customer_id = ${to}, updated_at = now()
          WHERE id = ${a.account.id}`),
      );
    expect(await sqlState(move(target))).toBe('23514');
    await run(a.tenantId, (tx) =>
      tx.execute(sql`UPDATE customers SET merged_into_id = ${target}, merged_at = now(),
        version = version + 1, updated_at = now() WHERE id = ${a.customerId}`),
    );
    await move(target);
    expect(await sqlState(move(a.customerId))).toBe('23514');
  });

  it('moves password_changed_at with the hash only', async () => {
    const a = await world();
    const changedAt = async () =>
      withTenant(a.tenantId, async (tx) => {
        const { rows } = await tx.execute<{ at: string }>(
          sql`SELECT password_changed_at::text AS at FROM customer_credentials`,
        );
        return rows[0]!.at;
      });
    const before = await changedAt();
    await exec(
      a.tenantId,
      'UPDATE customer_credentials SET failed_count = 1, lockout_level = 1, updated_at = now()',
    );
    expect(await changedAt()).toBe(before);
    await run(a.tenantId, (tx) =>
      tx.execute(sql`UPDATE customer_credentials SET password_hash = ${`${HASH}x`},
        updated_at = now()`),
    );
    await withTenant(a.tenantId, async (tx) => {
      const { rows } = await tx.execute(sql`SELECT password_changed_at > ${before}::timestamptz
        AS later FROM customer_credentials`);
      expect(rows).toEqual([{ later: true }]);
    });
  });

  it.each<[string, Partial<Account>, string | undefined]>([
    ['terms_version of 50', { termsVersion: 'x'.repeat(50) }, undefined],
    ['terms_version of 51', { termsVersion: 'x'.repeat(51) }, '23514'],
    ['empty terms_version', { termsVersion: '' }, '23514'],
    ['phone_enc of 33 bytes', { phoneEnc: Buffer.alloc(33, 1) }, undefined],
    ['phone_enc of 32 bytes', { phoneEnc: Buffer.alloc(32, 1) }, '23514'],
    ['phone_bidx of 31 bytes', { phoneBidx: randomBytes(31) }, '23514'],
    ['key_version 0', { keyVersion: 0 }, '23514'],
  ])('checks %s', async (_name, over, code) => {
    const a = await world();
    const insert = run(a.tenantId, (tx) =>
      insertAccount(tx, account(a.tenantId, a.customerId, over)),
    );
    if (code) expect(await sqlState(insert)).toBe(code);
    else await insert;
  });

  it('checks the password hash format, failure count and lockout level', async () => {
    const a = await world();
    const second = account(a.tenantId, a.customerId);
    await run(a.tenantId, (tx) => insertAccount(tx, second));
    expect(
      await sqlState(
        run(a.tenantId, (tx) =>
          insertCredential(tx, a.tenantId, second.id, HASH.replace('argon2id', 'argon2i')),
        ),
      ),
    ).toBe('23514');
    const set = (assignment: string) =>
      exec(a.tenantId, `UPDATE customer_credentials SET ${assignment}`);
    expect(await sqlState(set('failed_count = -1'))).toBe('23514');
    await set('lockout_level = 20');
    expect(await sqlState(set('lockout_level = 21'))).toBe('23514');
  });

  it.each(['customer_accounts', 'customer_credentials'])(
    'fails instead of returning nothing without tenant context on %s',
    async (table) => {
      expect(['42704', '22P02']).toContain(
        await sqlState(onFreshConnection((query) => query(`SELECT count(*) FROM ${table}`))),
      );
    },
  );
});
