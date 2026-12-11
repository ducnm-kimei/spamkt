// S3-11b: real HTTP, permissions reloaded under spa_app RLS; no external services.
import { randomBytes, randomInt } from 'node:crypto';
import { customerDetailSchema, customerListSchema, maskPhone } from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import {
  buildProfileWorld,
  type Key,
  type ProfileWorld,
  request,
  problemOf,
  PHONE_B,
} from './customer-profile-fixture.js';

let w: ProfileWorld;
const phone = () => `091${randomInt(1000000, 10000000)}`;
const rows = async <T extends Record<string, unknown>>(query: SQL, tenant?: string) =>
  (await withTenant(tenant ?? w.ta, (tx) => tx.execute<T>(query))).rows;
const call = (key: Key, method: string, id: string, identityId?: string, body?: unknown) =>
  request(
    w,
    key,
    method,
    `/customers/${id}/phones${identityId === undefined ? '' : `/${identityId}`}`,
    body,
  );
const code = (reply: { status: number; text: string }) =>
  `${reply.status} ${JSON.parse(reply.text).code}`;
const identities = (id: string) =>
  rows<{ id: string; value: string }>(
    sql`SELECT id, value FROM customer_identities WHERE customer_id = ${id} AND kind = 'phone' ORDER BY id`,
  );
const audits = (id: string) =>
  rows<{ after: Record<string, unknown> }>(
    sql`SELECT after FROM audit_logs WHERE object_id = ${id} AND action = 'customer.identity_changed' ORDER BY created_at, id`,
  );
const snapshot = () =>
  rows<{ row: string }>(
    sql`SELECT row_to_json(i)::text AS row FROM customer_identities i UNION ALL SELECT row_to_json(c)::text FROM customer_phone_claims c UNION ALL SELECT row_to_json(a)::text FROM audit_logs a UNION ALL SELECT row_to_json(o)::text FROM outbox_events o ORDER BY row`,
  );
async function add(id: string, value = phone(), key: Key = 'owner') {
  const reply = await call(key, 'POST', id, undefined, {
    phone: `${value.slice(0, 4)} ${value.slice(4, 7)} ${value.slice(7)}`,
  });
  expect(reply.status, reply.text).toBe(201);
  const e164 = `+84${value.slice(1)}`;
  const identity = (await identities(id)).find((i) => i.value === e164)!;
  expect(identity).toBeDefined();
  return { reply, identity, value, e164 };
}
async function customer(branch = w.B) {
  const reply = await request(w, 'owner', 'POST', '/customers', {
    fullName: 'Phone fixture',
    primaryBranchId: branch,
  });
  expect(reply.status, reply.text).toBe(201);
  return customerDetailSchema.parse(JSON.parse(reply.text)).id;
}
beforeAll(async () => {
  w = await buildProfileWorld('customer-phones');
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe.each(['POST', 'PUT', 'DELETE'])('%s phone access', (method) => {
  it.each(['owner', 'mgrB', 'saleB'] as const)('allows %s inside scope', async (key) => {
    const id = key === 'saleB' ? w.k.kSale : await customer();
    const current = method === 'POST' ? undefined : (await add(id)).identity.id;
    const reply = await call(
      key,
      method,
      id,
      current,
      method === 'DELETE' ? undefined : { phone: phone() },
    );
    expect(reply.status, reply.text).toBe(method === 'POST' ? 201 : method === 'PUT' ? 200 : 204);
  });
  it('denies missing edit permission without writing', async () => {
    const current = (await add(await customer())).identity;
    const before = await snapshot();
    for (const key of ['doctor', 'ktvB', 'viewAll'] as const) {
      const reply = await call(
        key,
        method,
        w.k.kB,
        method === 'POST' ? undefined : current.id,
        method === 'DELETE' ? undefined : { phone: phone() },
      );
      expect(code(reply)).toBe('403 PERMISSION_DENIED');
    }
    expect(await snapshot()).toEqual(before);
  });
  it('returns identical 404 for outside scope, foreign, malformed and merged customers', async () => {
    const before = await snapshot();
    const misses = [];
    for (const [key, id] of [
      ['editB', w.k.kC],
      ['saleB', w.k.kB],
      ['owner', w.k.kForeign],
      ['ownerT2', w.k.kB],
      ['owner', 'bad'],
      ['owner', w.k.kMerged],
    ] as const) {
      const reply = await call(
        key,
        method,
        id,
        method === 'POST' ? undefined : w.phoneIdentityB,
        method === 'DELETE' ? undefined : { phone: phone() },
      );
      expect(code(reply)).toBe('404 NOT_FOUND');
      misses.push(problemOf(reply.text));
    }
    for (const miss of misses) expect(miss).toEqual(misses[0]);
    expect(await snapshot()).toEqual(before);
  });
  if (method !== 'POST')
    it('rejects another customer, foreign, Zalo and malformed identity with identical 404', async () => {
      const foreign = await rows<{ id: string }>(
        sql`SELECT id FROM customer_identities WHERE customer_id = ${w.k.kB} AND kind = 'zalo_uid'`,
      );
      const other = await add(await customer());
      const foreignId = uuidv7();
      await withTenant(w.tb, (tx) =>
        tx.execute(
          sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value, value_bidx) VALUES (${foreignId}, ${w.tb}, ${w.k.kForeign}, 'phone', ${`+84${phone().slice(1)}`}, ${randomBytes(32)})`,
        ),
      );
      const before = await snapshot();
      const misses = [];
      for (const identityId of [other.identity.id, foreignId, foreign[0]!.id, 'not-uuid']) {
        const reply = await call(
          'owner',
          method,
          w.k.kB,
          identityId,
          method === 'DELETE' ? undefined : { phone: phone() },
        );
        expect(code(reply)).toBe('404 NOT_FOUND');
        misses.push(problemOf(reply.text));
      }
      for (const miss of misses) expect(miss).toEqual(misses[0]);
      expect(await snapshot()).toEqual(before);
      expect(
        await rows(sql`SELECT id FROM customer_identities WHERE id = ${foreign[0]!.id}`),
      ).toHaveLength(1);
    });
});

it('normalizes, blind-indexes, masks, searches; self add is a 201 without audit', async () => {
  const id = await customer();
  // The canonical example is already held by kB in the shared fixture: self add must not write.
  const before = await snapshot();
  const self = await call('owner', 'POST', w.k.kB, undefined, { phone: '0912 345 678' });
  expect(self.status, self.text).toBe(201);
  expect(await snapshot()).toEqual(before);
  const added = await add(id);
  const crypto = w.server.app.get(CryptoService);
  const bidx = await withTenant(w.ta, (tx) =>
    crypto.blindIndex(tx, w.ta, new Sensitive(added.e164), 'phone'),
  );
  expect(
    await rows(
      sql`SELECT value, encode(value_bidx, 'hex') AS bidx FROM customer_identities WHERE id = ${added.identity.id}`,
    ),
  ).toEqual([{ value: added.e164, bidx }]);
  const detail = customerDetailSchema.parse(JSON.parse(added.reply.text));
  expect(detail.phone).toBe(maskPhone(added.e164));
  const listed = await request(w, 'owner', 'GET', `/customers?q=${added.value}`);
  expect(customerListSchema.parse(JSON.parse(listed.text)).items.map((i) => i.id)).toEqual([id]);
  expect(await audits(id)).toEqual([
    { after: { action: 'added', kind: 'phone', identityId: added.identity.id } },
  ]);
});

it('rejects invalid and non-phone strict bodies without writing', async () => {
  const before = await snapshot();
  for (const method of ['POST', 'PUT'])
    for (const body of [
      { phone: '12ab' },
      { phone: phone(), kind: 'phone' },
      { phone: phone(), zalo: 'uid' },
      { phone: '1'.repeat(33) },
    ]) {
      const reply = await call(
        'owner',
        method,
        w.k.kB,
        method === 'POST' ? undefined : w.phoneIdentityB,
        body,
      );
      expect(code(reply)).toBe('400 BAD_REQUEST');
    }
  expect(await snapshot()).toEqual(before);
});

it('limits to five phones, including concurrent requests; self add still succeeds at the limit', async () => {
  const id = await customer();
  const first = await add(id);
  for (let i = 0; i < 3; i++) await add(id);
  const replies = await Promise.all([
    call('owner', 'POST', id, undefined, { phone: phone() }),
    call('owner', 'POST', id, undefined, { phone: phone() }),
  ]);
  expect(replies.map((r) => r.status).sort()).toEqual([201, 409]);
  expect(code(replies.find((r) => r.status === 409)!)).toBe('409 PHONE_LIMIT_REACHED');
  const before = await snapshot();
  expect(code(await call('owner', 'POST', id, undefined, { phone: phone() }))).toBe(
    '409 PHONE_LIMIT_REACHED',
  );
  expect((await call('owner', 'POST', id, undefined, { phone: first.value })).status).toBe(201);
  expect(await identities(id)).toHaveLength(5);
  expect(await snapshot()).toEqual(before);
});

it('commits a single claim before identical 409s regardless of visibility; keeps old identity on change', async () => {
  const holder = await add(w.k.kC);
  const id = await customer();
  const original = await add(id);
  const count = (await audits(id)).length;
  const crypto = w.server.app.get(CryptoService);
  const bidx = await withTenant(w.ta, (tx) =>
    crypto.blindIndex(tx, w.ta, new Sensitive(holder.e164), 'phone'),
  );
  const expected = new Map<string, ReturnType<typeof problemOf>>();
  for (const [method, key] of [
    ['POST', 'mgrB'],
    ['POST', 'owner'],
    ['PUT', 'mgrB'],
    ['PUT', 'owner'],
  ] as const) {
    const reply = await call(key, method, id, method === 'PUT' ? original.identity.id : undefined, {
      phone: holder.value,
    });
    expect(code(reply)).toBe('409 PHONE_EXISTS');
    const problem = problemOf(reply.text);
    expect(problem.instance).toBe(
      method === 'POST' ? '/customers/:id/phones' : '/customers/:id/phones/:identityId',
    );
    if (!expected.has(method)) expected.set(method, problem);
    expect(problem).toEqual(expected.get(method));
    for (const secret of [w.k.kC, 'Khach C', holder.value, holder.e164])
      expect(reply.text).not.toContain(secret);
    expect(
      await rows(sql`SELECT customer_id FROM customer_phone_claims WHERE customer_id = ${id}`),
    ).toEqual([{ customer_id: id }]);
    expect(
      await rows(
        sql`SELECT customer_id, encode(value_bidx, 'hex') AS bidx, created_by FROM customer_phone_claims WHERE customer_id = ${id}`,
      ),
    ).toEqual([{ customer_id: id, bidx, created_by: w.actors.mgrB.userId }]);
    expect(await identities(id)).toEqual([original.identity]);
    expect(await audits(id)).toHaveLength(count);
  }
});

it('concurrent attempts for a new phone leave exactly one identity and one 409', async () => {
  const a = await customer();
  const b = await customer();
  const value = phone();
  const replies = await Promise.all([
    call('owner', 'POST', a, undefined, { phone: value }),
    call('owner', 'POST', b, undefined, { phone: value }),
  ]);
  expect(replies.map((r) => r.status).sort()).toEqual([201, 409]);
  expect(code(replies.find((r) => r.status === 409)!)).toBe('409 PHONE_EXISTS');
  expect(
    await rows(
      sql`SELECT id FROM customer_identities WHERE value = ${`+84${value.slice(1)}`} AND kind = 'phone'`,
    ),
  ).toHaveLength(1);
  const losingCustomer = replies[0]!.status === 409 ? a : b;
  expect(
    await rows(sql`SELECT c.customer_id, c.value_bidx = i.value_bidx AS matches
    FROM customer_phone_claims c JOIN customer_identities i ON i.value_bidx = c.value_bidx
      AND i.tenant_id = c.tenant_id AND i.kind = 'phone'
    WHERE i.value = ${`+84${value.slice(1)}`}`),
  ).toEqual([{ customer_id: losingCustomer, matches: true }]);
  expect(await audits(losingCustomer)).toEqual([]);
});

it('records the losing concurrent replacement claim and preserves its old identity', async () => {
  const ids = [await customer(), await customer()];
  const originals = await Promise.all(ids.map((id) => add(id)));
  const value = phone();
  const replies = await Promise.all(
    ids.map((id, index) =>
      call('owner', 'PUT', id, originals[index]!.identity.id, { phone: value }),
    ),
  );
  expect(replies.map((reply) => reply.status).sort()).toEqual([200, 409]);
  const loser = replies.findIndex((reply) => reply.status === 409);
  expect(code(replies[loser]!)).toBe('409 PHONE_EXISTS');
  expect(await identities(ids[loser]!)).toEqual([originals[loser]!.identity]);
  expect(await audits(ids[loser]!)).toHaveLength(1);
  expect(
    await rows(sql`SELECT c.customer_id FROM customer_phone_claims c
    JOIN customer_identities i ON i.tenant_id = c.tenant_id AND i.value_bidx = c.value_bidx
      AND i.kind = 'phone' WHERE i.value = ${`+84${value.slice(1)}`}`),
  ).toEqual([{ customer_id: ids[loser] }]);
});

it('keeps the first phone primary in detail and list after replacing it', async () => {
  const id = await customer();
  const first = await add(id);
  const second = await add(id);
  let value = phone();
  while (value.slice(-3) === second.value.slice(-3)) value = phone();
  const before = await rows<{ created_at: string }>(
    sql`SELECT created_at::text FROM customer_identities WHERE id = ${first.identity.id}`,
  );
  const changed = await call('owner', 'PUT', id, first.identity.id, { phone: value });
  expect(changed.status, changed.text).toBe(200);
  const expected = maskPhone(`+84${value.slice(1)}`);
  expect(customerDetailSchema.parse(JSON.parse(changed.text)).phone).toBe(expected);
  const detail = await request(w, 'owner', 'GET', `/customers/${id}`);
  expect(detail.status, detail.text).toBe(200);
  expect(customerDetailSchema.parse(JSON.parse(detail.text)).phone).toBe(expected);
  const listed = await request(w, 'owner', 'GET', `/customers?q=${value}`);
  expect(listed.status, listed.text).toBe(200);
  const items = customerListSchema.parse(JSON.parse(listed.text)).items;
  expect(items.map((item) => ({ id: item.id, phone: item.phone }))).toEqual([
    { id, phone: expected },
  ]);
  expect(
    await rows(sql`SELECT created_at::text FROM customer_identities
    WHERE customer_id = ${id} AND kind = 'phone' AND value = ${`+84${value.slice(1)}`}`),
  ).toEqual(before);
});

it('changes by replacement, self change is silent, then removes with one audit each', async () => {
  const id = await customer();
  const original = await add(id);
  const value = phone();
  const reply = await call('owner', 'PUT', id, original.identity.id, { phone: value });
  expect(reply.status, reply.text).toBe(200);
  expect(customerDetailSchema.parse(JSON.parse(reply.text)).version).toBe(1);
  const current = (await identities(id))[0]!;
  expect(current.value).toBe(`+84${value.slice(1)}`);
  expect(current.id).not.toBe(original.identity.id);
  expect(
    await rows(sql`SELECT id FROM customer_identities WHERE id = ${original.identity.id}`),
  ).toEqual([]);
  expect((await audits(id)).map((a) => a.after)).toEqual([
    { action: 'added', kind: 'phone', identityId: original.identity.id },
    {
      action: 'changed',
      kind: 'phone',
      identityId: current.id,
      previousIdentityId: original.identity.id,
    },
  ]);
  const before = await snapshot();
  expect((await call('owner', 'PUT', id, current.id, { phone: value })).status).toBe(200);
  expect(await snapshot()).toEqual(before);
  const removed = await call('owner', 'DELETE', id, current.id);
  expect(removed.status, removed.text).toBe(204);
  expect(removed.text).toBe('');
  expect(await identities(id)).toEqual([]);
  expect((await audits(id)).at(-1)?.after).toEqual({
    action: 'removed',
    kind: 'phone',
    identityId: current.id,
  });
  expect(await audits(id)).toHaveLength(3);
});

it('stores no phone forms or names in any audit column, outbox payload, claims or API log', async () => {
  const id = await customer();
  const added = await add(id);
  const conflict = await call('owner', 'POST', id, undefined, { phone: PHONE_B });
  expect(conflict.status).toBe(409);
  const stored = await rows<{ row: string }>(
    sql`SELECT row_to_json(a)::text AS row FROM audit_logs a UNION ALL SELECT payload::text FROM outbox_events UNION ALL SELECT row_to_json(c)::text FROM customer_phone_claims c`,
  );
  expect(stored.length).toBeGreaterThan(0);
  expect(w.logs.length).toBeGreaterThan(0);
  for (const text of [...stored.map((r) => r.row), w.logs.join('\n')])
    for (const secret of [
      added.value,
      added.e164,
      added.value.slice(1),
      PHONE_B,
      '0912345678',
      '912345678',
      'Phone fixture',
      'Khach C',
    ])
      expect(text).not.toContain(secret);
});

it('rolls a replacement back if another identity of the same customer holds the number', async () => {
  const id = await customer();
  const first = await add(id);
  const second = await add(id);
  const before = await snapshot();
  const reply = await call('owner', 'PUT', id, first.identity.id, { phone: second.value });
  expect(code(reply)).toBe('409 PHONE_EXISTS');
  expect(await snapshot()).toEqual(before);
  expect(await identities(id)).toHaveLength(2);
});
