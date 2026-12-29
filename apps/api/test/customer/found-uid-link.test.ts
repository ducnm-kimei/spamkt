// S35-01a; CLAUDE.md invariants 1, 5, 7; ADR 0003 M13. The name a phone lookup returns is kept on
// the zalo_uid identity of the looked-up account; an alias (tên gợi nhớ) never is. Real spa_app and
// RLS; synthetic UIDs and names only.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { linkFoundUid } from '../../src/modules/customer/found-uid-link.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

async function world() {
  const tenantId = await createTestTenant(`Found uid ${uuidv7()}`);
  const [branchId, userId] = [uuidv7(), uuidv7()];
  const accounts = [uuidv7(), uuidv7()] as const;
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name)
      VALUES (${branchId}, ${tenantId}, ${`Branch ${branchId}`})`);
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
      VALUES (${userId}, ${tenantId}, 'Owner', ${`${userId}@example.test`}, 'active')`);
    for (const id of accounts) {
      const created = await createChannelAccount(
        tx,
        { id, tenantId, branchId, kind: 'zalo_personal', createdBy: userId },
        accounts.length,
      );
      expect(created).toEqual({ ok: true, id });
    }
  });
  return { tenantId, accountId: accounts[0], otherAccountId: accounts[1] };
}
type World = Awaited<ReturnType<typeof world>>;

let a: World;
let b: World;
beforeAll(async () => {
  [a, b] = [await world(), await world()];
});

async function customer(w: World) {
  const id = uuidv7();
  await withTenant(w.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${id}, ${w.tenantId}, 'manual')`),
  );
  return id;
}

async function identity(w: World, customerId: string, uid: string, name: string | null) {
  await withTenant(w.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO customer_identities
      (id, tenant_id, customer_id, kind, value, channel_account_id, display_name)
      VALUES (${uuidv7()}, ${w.tenantId}, ${customerId}, 'zalo_uid', ${uid}, ${w.accountId},
        ${name})`),
  );
}

/** spa_app cannot INSERT channel_contacts: seeded as the schema owner. */
async function aliasedContact(w: World, accountId: string, uid: string, alias: string) {
  await asOwnerTenant(w.tenantId, (client) =>
    client.query(
      `INSERT INTO channel_contacts
         (id, tenant_id, channel_account_id, kind, external_id, display_name, alias_name,
          is_friend, last_synced_at)
       VALUES ($1, $2, $3, 'user', $4, 'Tên Zalo', $5, true, now())`,
      [uuidv7(), w.tenantId, accountId, uid, alias],
    ),
  );
}

const link = (w: World, customerId: string, uid: string, name: string | null) =>
  withTenant(w.tenantId, (tx) =>
    linkFoundUid(tx, { customerId, accountId: w.accountId, uid, globalId: null, name }),
  );

const names = async (w: World, uid: string) =>
  (
    await withTenant(w.tenantId, (tx) =>
      tx.execute<{ customerId: string; name: string | null }>(sql`
        SELECT customer_id::text AS "customerId", display_name AS name FROM customer_identities
        WHERE kind = 'zalo_uid' AND value = ${uid} AND channel_account_id = ${w.accountId}`),
    )
  ).rows;

describe('linkFoundUid keeps the Zalo name', () => {
  it.each([
    {
      title: 'stores it on a new identity',
      existing: undefined,
      input: 'Tên Zalo',
      expected: 'Tên Zalo',
    },
    {
      title: 'fills a blank own identity, trimmed',
      existing: null,
      input: '  Tên Zalo ',
      expected: 'Tên Zalo',
    },
    { title: 'never overwrites a name', existing: 'Cũ', input: 'Mới', expected: 'Cũ' },
    {
      title: 'creates a nameless identity without a name',
      existing: undefined,
      input: null,
      expected: null,
    },
    { title: 'treats a blank name as none', existing: undefined, input: '   ', expected: null },
  ])('$title', async ({ existing, input, expected }) => {
    const customerId = await customer(a);
    const uid = `uid-${uuidv7()}`;
    if (existing !== undefined) await identity(a, customerId, uid, existing);
    expect(await link(a, customerId, uid, input)).toBe(customerId);
    expect(await names(a, uid)).toEqual([{ customerId, name: expected }]);
  });

  it('writes nothing when the uid stays with another customer', async () => {
    const [owner, asked] = [await customer(a), await customer(a)];
    const uid = `uid-${uuidv7()}`;
    await identity(a, owner, uid, null);
    expect(await link(a, asked, uid, 'X')).toBeNull();
    expect(await names(a, uid)).toEqual([{ customerId: owner, name: null }]);
  });

  it('does not store the alias of the same account and uid', async () => {
    const customerId = await customer(a);
    const uid = `uid-${uuidv7()}`;
    await aliasedContact(a, a.accountId, uid, 'Chị Lan VIP');
    expect(await link(a, customerId, uid, 'Chị Lan VIP')).toBe(customerId);
    expect(await names(a, uid)).toEqual([{ customerId, name: null }]);
  });

  it('ignores an alias held on another account', async () => {
    const customerId = await customer(a);
    const uid = `uid-${uuidv7()}`;
    await aliasedContact(a, a.otherAccountId, uid, 'Chị Lan VIP');
    expect(await link(a, customerId, uid, 'Chị Lan VIP')).toBe(customerId);
    expect(await names(a, uid)).toEqual([{ customerId, name: 'Chị Lan VIP' }]);
  });

  it('leaves the same uid value of another tenant alone', async () => {
    const [inA, inB] = [await customer(a), await customer(b)];
    const uid = `uid-${uuidv7()}`;
    await identity(b, inB, uid, null);
    expect(await link(a, inA, uid, 'A name')).toBe(inA);
    expect(await names(a, uid)).toEqual([{ customerId: inA, name: 'A name' }]);
    expect(await names(b, uid)).toEqual([{ customerId: inB, name: null }]);
  });
});
