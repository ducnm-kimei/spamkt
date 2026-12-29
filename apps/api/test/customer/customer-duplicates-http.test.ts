// S3-11f (US-CUS-06; brainstorm §4.11; Q-07; CLAUDE.md invariants 1, 2, 5, 7): GET
// /customers/duplicates over real HTTP, spa_app under RLS, permissions reloaded per call. Phone
// duplicates are recorded through the real S3-11b route (POST /customers/:id/phones -> 409). A pair
// is listed only when the caller sees both sides; never paired by Zalo uid; phones always masked,
// names per customer.phone.full, no blind index. No Zalo or other external service is called.
import { randomBytes, randomInt } from 'node:crypto';
import {
  customerDetailSchema,
  customerDuplicateListSchema,
  maskPhonesInText,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { customerIdentities, customers } from '../../src/db/schema/index.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { codeOf, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  PHONE_B,
  type ProfileWorld,
  request,
  ZALO_UID,
} from './customer-profile-fixture.js';

let w: ProfileWorld;
/** Every name, phone form and Zalo uid this file writes: never in the API log. */
const secrets: string[] = [ZALO_UID];
const letters = () =>
  randomBytes(24)
    .toString('base64')
    .replace(/[^A-Za-z]/g, '')
    .slice(0, 10);
const P = (a: string, b: string) => [a, b].sort().join('|');

async function customer(key: Key = 'owner', branch = w.B, fullName = `Trung ${letters()}`) {
  secrets.push(fullName);
  const reply = await request(w, key, 'POST', '/customers', { fullName });
  expect(reply.status, reply.text).toBe(201);
  const id = customerDetailSchema.parse(json(reply.text)).id;
  // M6: a branch-scoped viewer reaches a customer through a 1-1 conversation on an account
  // listed for the branch.
  await withTenant(w.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      SELECT ${uuidv7()}, ${w.ta}, ${branch}, a.id, ${id}, 'user', ${`thr-${uuidv7()}`}, 'open',
        now(), now()
      FROM channel_accounts a WHERE a.branch_id = ${branch} LIMIT 1`);
  });
  return id;
}
/** A new phone on `holder` (201): its national form and its identity id. */
async function phoneOn(holder: string, key: Key = 'owner') {
  const value = `091${randomInt(1_000_000, 10_000_000)}`;
  secrets.push(value, `+84${value.slice(1)}`, value.slice(1));
  const reply = await request(w, key, 'POST', `/customers/${holder}/phones`, { phone: value });
  expect(reply.status, reply.text).toBe(201);
  const phones = customerDetailSchema
    .parse(json(reply.text))
    .identities.filter((i) => i.kind === 'phone');
  return { value, identityId: phones.at(-1)!.id };
}
/** The phone typed on `claimer`: 409 PHONE_EXISTS and a recorded duplicate. */
async function claimOn(claimer: string, value: string, key: Key = 'owner') {
  const reply = await request(w, key, 'POST', `/customers/${claimer}/phones`, { phone: value });
  expect(codeOf(reply)).toBe('409 PHONE_EXISTS');
}
async function list(key: Key, query = '') {
  const reply = await request(w, key, 'GET', `/customers/duplicates${query}`);
  expect(reply.status, reply.text).toBe(200);
  expect(reply.text).not.toMatch(/bidx/i);
  return customerDuplicateListSchema.parse(json(reply.text)).items;
}
const pairs = async (key: Key, query = '') =>
  (await list(key, query)).map((item) => P(item.customers[0].id, item.customers[1].id));
const merge = (keptId: string, mergedCustomerId: string) =>
  request(w, 'owner', 'POST', `/customers/${keptId}/merge`, {
    mergedCustomerId,
    keptVersion: 1,
    mergedVersion: 1,
  });

beforeAll(async () => {
  w = await buildProfileWorld('customer-dups');
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('GET /customers/duplicates access', () => {
  it('owner, mgrB and saleB see the pairs they cover both sides of, never one side only', async () => {
    const national = `0${PHONE_B.slice(3)}`;
    await claimOn(w.k.kC, national); // kB (B) holds PHONE_B, kC (C) claims it
    const kB2 = await customer('owner', w.B);
    await claimOn(kB2, national);
    const [s1, s2] = [await customer('saleB'), await customer('saleB')]; // saleB is their sale
    await claimOn(s2, (await phoneOn(s1, 'saleB')).value, 'saleB');
    const [o1, s3] = [await customer('owner'), await customer('saleB')];
    await claimOn(s3, (await phoneOn(o1)).value);

    const owner = await pairs('owner');
    for (const p of [P(w.k.kB, w.k.kC), P(w.k.kB, kB2), P(s1, s2), P(o1, s3)])
      expect(owner).toContain(p);
    // S15-06a: mgrB (Quản lý) holds customer.view at all; editB is the branch-scoped viewer.
    const mgrB = await pairs('mgrB');
    for (const p of [P(w.k.kB, w.k.kC), P(w.k.kB, kB2), P(s1, s2), P(o1, s3)])
      expect(mgrB).toContain(p);
    const editB = await pairs('editB');
    for (const p of [P(w.k.kB, kB2), P(s1, s2), P(o1, s3)]) expect(editB).toContain(p);
    expect(editB).not.toContain(P(w.k.kB, w.k.kC)); // kC is branch C: one side only
    const saleB = await pairs('saleB');
    expect(saleB).toContain(P(s1, s2));
    for (const p of [P(o1, s3), P(w.k.kB, kB2), P(w.k.kB, w.k.kC)]) expect(saleB).not.toContain(p);
    expect(await pairs('editB', `?customerId=${w.k.kC}`)).toEqual([]);
  });

  it('403 PERMISSION_DENIED without customer.view', async () => {
    for (const key of ['chatOnly', 'phoneOnly'] as const) {
      expect(codeOf(await request(w, key, 'GET', '/customers/duplicates'))).toBe(
        '403 PERMISSION_DENIED',
      );
    }
  });

  it("another tenant's owner sees no pair of tenant A", async () => {
    const [h, c] = [await customer(), await customer()];
    await claimOn(c, (await phoneOn(h)).value);
    expect(await pairs('ownerT2')).toEqual([]);
    expect(await pairs('ownerT2', `?customerId=${h}`)).toEqual([]);
    expect(await pairs('owner', `?customerId=${w.k.kForeign}`)).toEqual([]);
  });

  it('is its own route: never read as GET /customers/:id', async () => {
    const reply = await request(w, 'owner', 'GET', '/customers/duplicates');
    expect(reply.status, reply.text).toBe(200);
    expect(Object.keys(json(reply.text))).toEqual(['items']);
  });
});

describe('GET /customers/duplicates?customerId=', () => {
  it('only the pairs of that customer, as holder or as claimer, newest first', async () => {
    const [h, c, y] = [await customer(), await customer(), await customer()];
    await claimOn(c, (await phoneOn(h)).value); // h holds, c claims
    await claimOn(h, (await phoneOn(y)).value); // y holds, h claims
    expect(await pairs('owner', `?customerId=${h}`)).toEqual([P(y, h), P(h, c)]);
    expect(await pairs('owner', `?customerId=${h.toUpperCase()}`)).toEqual([P(y, h), P(h, c)]);
    expect(await pairs('owner', `?customerId=${c}`)).toEqual([P(h, c)]);
    expect(await pairs('owner', `?customerId=${uuidv7()}`)).toEqual([]);
  });

  it('400 BAD_REQUEST for a malformed id, a repeated id or an unknown key', async () => {
    const id = uuidv7();
    for (const query of [
      '?customerId=not-a-uuid',
      `?customerId=${id}&customerId=${id}`,
      '?limit=5',
      `?customerId=${id}&cursor=x`,
    ])
      expect(codeOf(await request(w, 'owner', 'GET', `/customers/duplicates${query}`))).toBe(
        '400 BAD_REQUEST',
      );
  });
});

describe('after merges and phone removals', () => {
  it('a merged pair is gone; the merged side’s claims follow the kept one; a removed phone ends a pair', async () => {
    const [p, q] = [await customer(), await customer()];
    await claimOn(q, (await phoneOn(p)).value);
    expect(await pairs('owner', `?customerId=${p}`)).toEqual([P(p, q)]);
    expect((await merge(p, q)).status).toBe(200);
    expect(await pairs('owner', `?customerId=${p}`)).toEqual([]);
    expect(await pairs('owner')).not.toContain(P(p, q));

    const [x, y, z] = [await customer(), await customer(), await customer()];
    const yPhone = await phoneOn(y);
    await claimOn(x, yPhone.value); // x claims y's phone
    await claimOn(x, (await phoneOn(z)).value); // x claims z's phone: the merge evidence
    const merged = await merge(z, x);
    expect(merged.status, merged.text).toBe(200);
    expect(await pairs('owner', `?customerId=${x}`)).toEqual([]);
    expect(await pairs('owner', `?customerId=${z}`)).toEqual([P(z, y)]);
    const removed = await request(
      w,
      'owner',
      'DELETE',
      `/customers/${y}/phones/${yPhone.identityId}`,
    );
    expect(removed.status, removed.text).toBe(204);
    expect(await pairs('owner', `?customerId=${z}`)).toEqual([]);
    expect(await pairs('owner', `?customerId=${y}`)).toEqual([]);
  });
});

it('the same Zalo uid on two accounts is no pair (Q-07)', async () => {
  const uid = `zuid${uuidv7().replaceAll('-', '')}`;
  secrets.push(uid);
  const [z1, z2] = [uuidv7(), uuidv7()];
  await withTenant(w.ta, async (tx) => {
    const { rows } = await tx.execute<{ id: string; branch_id: string }>(
      sql`SELECT id, branch_id FROM channel_accounts ORDER BY id`,
    );
    const accB = rows.find((a) => a.branch_id === w.B)!.id;
    const accC = rows.find((a) => a.branch_id === w.C)!.id;
    await tx.insert(customers).values(
      [z1, z2].map((id) => ({
        id,
        tenantId: w.ta,
        source: 'zalo' as const,
      })),
    );
    await tx.insert(customerIdentities).values([
      { tenantId: w.ta, customerId: z1, kind: 'zalo_uid', channelAccountId: accB, value: uid },
      { tenantId: w.ta, customerId: z2, kind: 'zalo_uid', channelAccountId: accC, value: uid },
    ]);
  });
  for (const query of ['', `?customerId=${z1}`, `?customerId=${z2}`]) {
    const reply = await request(w, 'owner', 'GET', `/customers/duplicates${query}`);
    expect(reply.status).toBe(200);
    expect(reply.text).not.toContain(uid);
    for (const id of [z1, z2]) expect(reply.text).not.toContain(id);
  }
});

it('phones always masked, names masked without customer.phone.full, no blind index', async () => {
  const rest = String(randomInt(100_000, 999_999));
  const inName = `0913${rest}`;
  secrets.push(`Khach ${inName}`, inName, `+84913${rest}`, `913${rest}`);
  const holder = await customer('owner', w.B, `Khach ${inName}`);
  const claimer = await customer();
  const phone = await phoneOn(holder);
  await claimOn(claimer, phone.value);
  const sideOf = async (key: Key) => {
    const reply = await request(w, key, 'GET', `/customers/duplicates?customerId=${holder}`);
    expect(reply.status, reply.text).toBe(200);
    expect(reply.text).not.toMatch(/bidx/i);
    for (const form of [phone.value, `+84${phone.value.slice(1)}`, phone.value.slice(1)])
      expect(reply.text, key).not.toContain(form);
    const [item] = customerDuplicateListSchema.parse(json(reply.text)).items;
    expect(item?.reason).toBe('phone');
    return { side: item!.customers.find((c) => c.id === holder)!, text: reply.text };
  };
  const owner = await sideOf('owner'); // customer.phone.full over all
  expect(owner.side).toEqual({
    id: holder,
    name: `Khach ${inName}`,
    phone: `09xx xxx ${phone.value.slice(-3)}`,
    version: 1,
  });
  const viewAll = await sideOf('viewAll'); // customer.view all, no customer.phone.full
  expect(viewAll.side.phone).toBe(`09xx xxx ${phone.value.slice(-3)}`);
  expect(viewAll.side.name).not.toContain(inName);
  for (const form of [inName, `913${rest}`]) expect(viewAll.text).not.toContain(form);
});

it('labels both sides with the customer code, inside customer.view only (S35-01)', async () => {
  const inName = `0914${randomInt(100_000, 999_999)}`;
  secrets.push(`Khach ${inName}`, inName);
  const [s1, s2] = [await customer('saleB', w.B, `Khach ${inName}`), await customer('saleB')];
  await claimOn(s2, (await phoneOn(s1, 'saleB')).value, 'saleB');
  const run = (query: ReturnType<typeof sql>) => withTenant(w.ta, (tx) => tx.execute(query));
  await run(sql`UPDATE customers SET customer_code = 'KH-SO' WHERE id = ${s1}`);
  await run(sql`UPDATE customers SET customer_code = 'KH-TRONG', full_name = NULL
    WHERE id = ${s2}`);
  const read = async (key: Key) => {
    const reply = await request(w, key, 'GET', `/customers/duplicates?customerId=${s1}`);
    expect(reply.status, reply.text).toBe(200);
    const items = customerDuplicateListSchema.parse(json(reply.text)).items;
    const names = Object.fromEntries(
      items.flatMap((item) => item.customers.map((c) => [c.id, c.name])),
    );
    return { text: reply.text, names };
  };
  expect((await read('owner')).names).toEqual({
    [s1]: `KH-SO - Khach ${inName}`,
    [s2]: 'KH-TRONG',
  });
  const masked = await read('viewAll'); // no customer.phone.full: the code stays, the name is masked
  expect(masked.names[s1]).toBe(`KH-SO - ${maskPhonesInText(`Khach ${inName}`)}`);
  expect(masked.text).not.toContain(inName);

  const denied = await request(w, 'chatOnly', 'GET', `/customers/duplicates?customerId=${s1}`);
  expect(codeOf(denied)).toBe('403 PERMISSION_DENIED');
  expect(denied.text).not.toContain('KH-');
  expect((await read('ownerT2')).text).not.toContain('KH-');

  await run(sql`DELETE FROM customer_assignees
    WHERE customer_id = ${s1} AND user_id = ${w.actors.saleB.userId}`);
  try {
    const revoked = await read('saleB'); // one side out of scope: no pair, no code
    expect(revoked.names).toEqual({});
    expect(revoked.text).not.toContain('KH-');
  } finally {
    await run(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
      VALUES (${w.ta}, ${s1}, ${w.actors.saleB.userId}, 'sale')`);
  }
});

it('lists both customer profiles (S15-07a, ADR 0003 M19)', async () => {
  const [holder, claimer] = [await customer(), await customer()];
  await claimOn(claimer, (await phoneOn(holder)).value);
  const [item] = await list('owner', `?customerId=${holder}`);
  expect(item?.customers.map((c) => c.id).sort()).toEqual([holder, claimer].sort());
});

it('logs no name, phone or Zalo uid', () => {
  expect(w.logs.length).toBeGreaterThan(0);
  const text = w.logs.join('\n');
  for (const secret of secrets) expect(text).not.toContain(secret);
});
