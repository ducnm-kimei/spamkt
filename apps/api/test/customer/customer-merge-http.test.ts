// S3-11e (US-CUS-06; brainstorm §4.6-4.9; Q-07, Q-36 interim; CLAUDE.md invariants 1, 2, 3, 5, 8):
// POST /customers/:id/merge over real HTTP, spa_app under RLS, permissions reloaded per call. Pairs
// get their phone duplicate through the real S3-11b route (POST /customers/:id/phones -> 409). No
// Zalo or other external service is called.
import { randomBytes, randomInt } from 'node:crypto';
import { conversationListSchema, customerDetailSchema, customerListSchema } from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { customerIdentities, customers } from '../../src/db/schema/index.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { codeOf, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  problemOf,
  type ProfileWorld,
  request,
  ZALO_UID,
} from './customer-profile-fixture.js';

let w: ProfileWorld;
let acc: { B: string; C: string };
/** Every name, phone form and Zalo uid this file writes: never stored outside the profile. */
const secrets: string[] = [ZALO_UID];
const rows = async <T extends Record<string, unknown>>(query: SQL) =>
  (await withTenant(w.ta, (tx) => tx.execute<T>(query))).rows;
const letters = () =>
  randomBytes(24)
    .toString('base64')
    .replace(/[^A-Za-z]/g, '')
    .slice(0, 10);
const snapshot = () =>
  rows<{ row: string }>(sql`SELECT row_to_json(c)::text AS row FROM customers c
    UNION ALL SELECT row_to_json(i)::text FROM customer_identities i
    UNION ALL SELECT row_to_json(v)::text FROM conversations v
    UNION ALL SELECT row_to_json(a)::text FROM customer_assignees a
    UNION ALL SELECT row_to_json(t)::text FROM customer_tags t
    UNION ALL SELECT row_to_json(p)::text FROM customer_phone_claims p
    UNION ALL SELECT row_to_json(m)::text FROM customer_merges m
    UNION ALL SELECT row_to_json(l)::text FROM audit_logs l
    UNION ALL SELECT row_to_json(o)::text FROM outbox_events o ORDER BY row`);

/** A customer of `branch`: S15-06b (ADR 0003 M6) branch membership comes from a 1-1 conversation
 * on the branch's account (or an appointment there), not from the primary branch. */
async function customer(key: Key = 'owner', branch = w.B) {
  const fullName = `Gop ${letters()}`;
  secrets.push(fullName);
  const reply = await request(w, key, 'POST', '/customers', { fullName });
  expect(reply.status, reply.text).toBe(201);
  const id = customerDetailSchema.parse(json(reply.text)).id;
  await conversation(id, branch === w.C ? 'C' : 'B');
  return id;
}
let service: string | undefined;
/** A cancelled appointment (no performer needed) of `customerId` at `branch`: M6 membership. */
async function appointmentAt(customerId: string, branch: 'B' | 'C') {
  await withTenant(w.ta, async (tx) => {
    if (service === undefined) {
      service = uuidv7();
      await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes,
          cleanup_minutes) VALUES (${service}, ${w.ta}, 'Treatment', 30, 0)`);
      await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
        VALUES (${w.ta}, ${w.B}, ${service}), (${w.ta}, ${w.C}, ${service})`);
    }
    await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id,
        service_id, starts_at, ends_at, blocked_until, status, source, created_by)
      VALUES (${uuidv7()}, ${w.ta}, ${customerId}, ${w[branch]}, ${service},
        now() + interval '1 day', now() + interval '1 day 30 minutes',
        now() + interval '1 day 30 minutes', 'cancelled', 'staff', ${w.actors.owner.userId})`);
  });
}
/** A new phone on `holder` (201), then the same phone typed on `claimer`: 409 and a claim. */
async function claim(holder: string, claimer: string, key: Key = 'owner') {
  const value = `091${randomInt(1_000_000, 10_000_000)}`;
  secrets.push(value, `+84${value.slice(1)}`, value.slice(1));
  const held = await request(w, key, 'POST', `/customers/${holder}/phones`, { phone: value });
  expect(held.status, held.text).toBe(201);
  const taken = await request(w, key, 'POST', `/customers/${claimer}/phones`, { phone: value });
  expect(codeOf(taken)).toBe('409 PHONE_EXISTS');
}
async function pair(key: Key = 'owner', branches: [string, string] = [w.B, w.B]) {
  const k = await customer(key, branches[0]);
  const m = await customer(key, branches[1]);
  await claim(k, m, key);
  return { k, m };
}
const merge = (key: Key, keptId: string, mergedCustomerId: string, extra = {}) =>
  request(w, key, 'POST', `/customers/${keptId}/merge`, {
    mergedCustomerId,
    keptVersion: 1,
    mergedVersion: 1,
    ...extra,
  });
async function conversation(customerId: string, branch: 'B' | 'C') {
  const id = uuidv7();
  await withTenant(w.ta, (tx) =>
    tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      VALUES (${id}, ${w.ta}, ${w[branch]}, ${acc[branch]}, ${customerId}, 'user',
        ${`thr-${uuidv7()}`}, 'open', now(), now())`),
  );
  return id;
}
/** Fixture-only direct SQL; runtime writes of customer_assignees stay in assignee-writes.ts. */
const assign = (customerId: string, key: Key) =>
  withTenant(w.ta, (tx) =>
    tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
      VALUES (${w.ta}, ${customerId}, ${w.actors[key].userId}, 'sale')`),
  );
const mergedInto = async (id: string) =>
  (
    await rows<{ m: string | null }>(
      sql`SELECT merged_into_id AS m FROM customers WHERE id = ${id}`,
    )
  )
    .map((r) => r.m)
    .at(0);
const mergesOf = (id: string) =>
  rows<{ id: string; kept: string }>(
    sql`SELECT id, kept_customer_id AS kept FROM customer_merges WHERE merged_customer_id = ${id}`,
  );

beforeAll(async () => {
  w = await buildProfileWorld('customer-merge');
  const accounts = await rows<{ id: string; branch_id: string }>(
    sql`SELECT id, branch_id FROM channel_accounts`,
  );
  acc = {
    B: accounts.find((a) => a.branch_id === w.B)!.id,
    C: accounts.find((a) => a.branch_id === w.C)!.id,
  };
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('POST /customers/:id/merge access', () => {
  it.each(['owner', 'mgrB', 'saleB'] as const)(
    '%s merges two covered customers and gets the kept profile',
    async (key) => {
      // saleB creates both, so it is their sale (assigned scope covers them).
      const { k, m } = await pair(key === 'saleB' ? 'saleB' : 'owner');
      const reply = await merge(key, k, m);
      expect(reply.status, reply.text).toBe(200);
      const detail = customerDetailSchema.parse(json(reply.text));
      expect(detail.id).toBe(k);
      expect(detail).not.toHaveProperty('primaryBranch');
      expect(await mergedInto(m)).toBe(k);
      expect(await mergesOf(m)).toEqual([{ id: expect.any(String), kept: k }]);
    },
  );

  it('403 without customer.edit (doctor, ktvB), nothing written', async () => {
    const { k, m } = await pair();
    const before = await snapshot();
    for (const key of ['doctor', 'ktvB'] as const)
      expect(codeOf(await merge(key, k, m))).toBe('403 PERMISSION_DENIED');
    expect(await snapshot()).toEqual(before);
  });

  it('identical 404 for a side out of scope, another tenant and a malformed id; nothing written', async () => {
    const crossBranch = await pair('owner', [w.B, w.C]);
    const saleOwn = await customer('saleB');
    const other = await customer('owner');
    await claim(saleOwn, other);
    const local = await pair();
    const before = await snapshot();
    const misses = [];
    for (const [key, keptId, mergedId] of [
      ['editB', crossBranch.k, crossBranch.m],
      ['editB', crossBranch.m, crossBranch.k],
      ['saleB', saleOwn, other],
      ['saleB', other, saleOwn],
      ['owner', local.k, w.k.kForeign],
      ['owner', w.k.kForeign, local.k],
      ['ownerT2', w.k.kForeign, local.k],
      ['ownerT2', local.k, local.m],
      ['owner', 'not-a-uuid', local.m],
    ] as const) {
      const reply = await merge(key, keptId, mergedId);
      expect(codeOf(reply), `${key} ${keptId} ${mergedId}`).toBe('404 NOT_FOUND');
      misses.push(problemOf(reply.text));
    }
    for (const miss of misses) expect(miss).toEqual(misses[0]);
    expect(await snapshot()).toEqual(before);
  });
});

describe('POST /customers/:id/merge conflicts and bodies', () => {
  it('overlapping merges answer one 200 and one 409 CUSTOMER_MERGED', async () => {
    const a = await pair();
    const reverse = await Promise.all([merge('owner', a.k, a.m), merge('owner', a.m, a.k)]);
    expect(reverse.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(codeOf(reverse.find((r) => r.status === 409)!)).toBe('409 CUSTOMER_MERGED');
    const won = reverse[0]!.status === 200 ? a : { k: a.m, m: a.k };
    expect(await mergesOf(won.m)).toEqual([{ id: expect.any(String), kept: won.k }]);
    expect(await mergesOf(won.k)).toEqual([]);

    const b = await pair();
    const x = await customer();
    await claim(b.m, x);
    const shared = await Promise.all([merge('owner', b.k, b.m), merge('owner', x, b.m)]);
    expect(shared.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(codeOf(shared.find((r) => r.status === 409)!)).toBe('409 CUSTOMER_MERGED');
    expect(await mergesOf(b.m)).toHaveLength(1);

    // Merging an already merged customer again, with its current version: 409, nothing written.
    const before = await snapshot();
    const v = (
      await rows<{ v: number }>(sql`SELECT version AS v FROM customers WHERE id = ${won.m}`)
    )[0]!.v;
    for (const [keptId, mergedId] of [
      [won.k, won.m],
      [won.m, won.k],
    ] as const)
      expect(
        codeOf(await merge('owner', keptId, mergedId, { mergedVersion: v, keptVersion: v })),
      ).toBe('409 CUSTOMER_MERGED');
    expect(await snapshot()).toEqual(before);
  });

  it('stale keptVersion or mergedVersion: 409 VERSION_CONFLICT, nothing written', async () => {
    const { k, m } = await pair();
    for (const id of [k, m]) {
      const patched = await request(w, 'owner', 'PATCH', `/customers/${id}`, {
        version: 1,
        tier: 'vip',
      });
      expect(patched.status, patched.text).toBe(200);
    }
    const before = await snapshot();
    for (const versions of [
      { keptVersion: 1, mergedVersion: 2 },
      { keptVersion: 2, mergedVersion: 1 },
    ])
      expect(codeOf(await merge('owner', k, m, versions))).toBe('409 VERSION_CONFLICT');
    expect(await snapshot()).toEqual(before);
    expect((await merge('owner', k, m, { keptVersion: 2, mergedVersion: 2 })).status).toBe(200);
  });

  it('strict body; the same id on both sides is 400, nothing written', async () => {
    const { k, m } = await pair();
    const before = await snapshot();
    for (const body of [
      {},
      { mergedCustomerId: m, keptVersion: 1 },
      { mergedCustomerId: m, keptVersion: 0, mergedVersion: 1 },
      { mergedCustomerId: m, keptVersion: 1.5, mergedVersion: 1 },
      { mergedCustomerId: 'bad', keptVersion: 1, mergedVersion: 1 },
      { mergedCustomerId: m, keptVersion: 1, mergedVersion: 1, reason: 'phone' },
      { mergedCustomerId: m, keptVersion: 1, mergedVersion: 1, zaloUid: ZALO_UID },
      { mergedCustomerId: k, keptVersion: 1, mergedVersion: 1 },
      { mergedCustomerId: k.toUpperCase(), keptVersion: 1, mergedVersion: 1 },
    ]) {
      const reply = await request(w, 'owner', 'POST', `/customers/${k}/merge`, body);
      expect(codeOf(reply), JSON.stringify(body)).toBe('400 BAD_REQUEST');
    }
    expect(await snapshot()).toEqual(before);
  });
});

describe('POST /customers/:id/merge evidence and branches', () => {
  it('the same Zalo uid on two accounts is no evidence (Q-07): 422 MERGE_NOT_DUPLICATE', async () => {
    const uid = `zuid${uuidv7().replaceAll('-', '')}`;
    secrets.push(uid);
    const [z1, z2] = [uuidv7(), uuidv7()];
    await withTenant(w.ta, async (tx) => {
      await tx.insert(customers).values(
        [z1, z2].map((id) => ({
          id,
          tenantId: w.ta,
          primaryBranchId: w.B,
          source: 'zalo' as const,
        })),
      );
      await tx.insert(customerIdentities).values([
        { tenantId: w.ta, customerId: z1, kind: 'zalo_uid', channelAccountId: acc.B, value: uid },
        { tenantId: w.ta, customerId: z2, kind: 'zalo_uid', channelAccountId: acc.C, value: uid },
      ]);
    });
    const [a, b] = [await customer(), await customer()];
    const before = await snapshot();
    for (const [keptId, mergedId] of [
      [z1, z2],
      [z2, z1],
      [a, b],
    ] as const) {
      const reply = await merge('owner', keptId, mergedId);
      expect(codeOf(reply)).toBe('422 MERGE_NOT_DUPLICATE');
      expect(reply.text).not.toContain(uid);
    }
    expect(await snapshot()).toEqual(before);
    expect([await mergedInto(z1), await mergedInto(z2)]).toEqual([null, null]);
  });

  it('a pair touching two branches needs customer.edit over both: 422 MERGE_CROSS_BRANCH', async () => {
    // Both members of B (conversations on B's account); m also has an appointment at C (M6).
    const { k, m } = await pair();
    await appointmentAt(m, 'C');
    const before = await snapshot();
    expect(codeOf(await merge('editB', k, m))).toBe('422 MERGE_CROSS_BRANCH');
    expect(await snapshot()).toEqual(before);
    const reply = await merge('owner', k, m);
    expect(reply.status, reply.text).toBe(200);
    expect(await mergedInto(m)).toBe(k);
    const other = await pair();
    await appointmentAt(other.m, 'C');
    const managed = await merge('mgrB', other.k, other.m);
    expect(managed.status, managed.text).toBe(200);
    expect(await mergedInto(other.m)).toBe(other.k);
  });
  it('S15-06a: mgrB (customer.edit at all) merges a pair spanning branches B and C', async () => {
    const { k, m } = await pair('owner', [w.B, w.C]);
    const reply = await merge('mgrB', k, m);
    expect(reply.status, reply.text).toBe(200);
    expect(await mergedInto(m)).toBe(k);
  });
});

describe('after a merge', () => {
  it('follows the kept profile, hides the merged one, and unions the assigned scope', async () => {
    const fullName = `Gop ${letters()}`;
    const mergedName = `Gop ${letters()}`;
    secrets.push(fullName, mergedName);
    const created = async (name: string) => {
      const reply = await request(w, 'owner', 'POST', '/customers', {
        fullName: name,
      });
      expect(reply.status, reply.text).toBe(201);
      return customerDetailSchema.parse(json(reply.text)).id;
    };
    const k = await created(fullName);
    const m = await created(mergedName);
    await claim(k, m);
    await assign(m, 'saleB');
    const thread = await conversation(k, 'C'); // branch C: no queue access for saleB
    const visible = async (key: Key) => {
      const reply = await request(w, key, 'GET', '/conversations?limit=50');
      expect(reply.status, reply.text).toBe(200);
      return conversationListSchema.parse(json(reply.text)).items.map((i) => i.id);
    };
    const listed = async (key: Key, q: string) => {
      const reply = await request(w, key, 'GET', `/customers?q=${encodeURIComponent(q)}`);
      expect(reply.status, reply.text).toBe(200);
      return customerListSchema.parse(json(reply.text)).items.map((i) => i.id);
    };
    expect(codeOf(await request(w, 'saleB', 'GET', `/customers/${k}`))).toBe('404 NOT_FOUND');
    expect(await visible('saleB')).not.toContain(thread);

    const reply = await merge('owner', k, m);
    expect(reply.status, reply.text).toBe(200);

    const followed = await request(w, 'owner', 'GET', `/customers/${m}`);
    expect(followed.status, followed.text).toBe(200);
    expect(customerDetailSchema.parse(json(followed.text))).toMatchObject({
      id: k,
      mergedFromId: m,
    });
    expect(await listed('owner', mergedName)).toEqual([]);
    expect(await listed('owner', fullName)).toEqual([k]);
    expect(await listed('saleB', fullName)).toEqual([k]);
    const own = await request(w, 'saleB', 'GET', `/customers/${k}`);
    expect(own.status, own.text).toBe(200);
    expect(await visible('saleB')).toContain(thread);
    expect(codeOf(await request(w, 'ktvB', 'GET', `/customers/${k}`))).toBe('404 NOT_FOUND');
    expect(codeOf(await request(w, 'ktvB', 'GET', `/customers/${m}`))).toBe('404 NOT_FOUND');
  });
});

it('one customer.merged audit row and one outbox event per merge, ids only; none on refusals', async () => {
  const countOf = async (ids: string[]) => {
    const list = sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    );
    const counted = await rows<{ n: number }>(sql`SELECT
        (SELECT count(*) FROM audit_logs WHERE action = 'customer.merged'
          AND object_id::text IN (${list}))::int
      + (SELECT count(*) FROM outbox_events WHERE event_type = 'customer.merged'
          AND (payload->>'keptCustomerId' IN (${list})
            OR payload->>'mergedCustomerId' IN (${list})))::int AS n`);
    return counted[0]!.n;
  };
  const refused = await pair();
  const [lone1, lone2] = [await customer(), await customer()];
  const crossBranch = await pair('owner', [w.B, w.C]);
  expect(codeOf(await merge('owner', lone1, lone2))).toBe('422 MERGE_NOT_DUPLICATE');
  expect(codeOf(await merge('owner', refused.k, refused.m, { keptVersion: 9 }))).toBe(
    '409 VERSION_CONFLICT',
  );
  expect(codeOf(await merge('editB', crossBranch.k, crossBranch.m))).toBe('404 NOT_FOUND');
  expect(codeOf(await merge('doctor', refused.k, refused.m))).toBe('403 PERMISSION_DENIED');
  expect(await countOf([refused.k, refused.m, lone1, lone2, crossBranch.k, crossBranch.m])).toBe(0);

  const { k, m } = await pair();
  expect((await merge('owner', k, m)).status).toBe(200);
  const [record] = await mergesOf(m);
  expect(
    await rows(sql`SELECT object_type, object_id, actor_kind, after FROM audit_logs
      WHERE action = 'customer.merged' AND object_id IN (${k}, ${m})`),
  ).toEqual([
    {
      object_type: 'customer',
      object_id: k,
      actor_kind: 'user',
      after: { mergedCustomerId: m, mergeId: record!.id },
    },
  ]);
  expect(
    await rows(sql`SELECT payload FROM outbox_events WHERE event_type = 'customer.merged'
      AND payload->>'mergedCustomerId' = ${m}`),
  ).toEqual([{ payload: { keptCustomerId: k, mergedCustomerId: m } }]);

  const stored = await rows<{ row: string }>(
    sql`SELECT row_to_json(a)::text AS row FROM audit_logs a
      UNION ALL SELECT payload::text FROM outbox_events
      UNION ALL SELECT moved::text FROM customer_merges`,
  );
  expect(stored.length).toBeGreaterThan(0);
  expect(w.logs.length).toBeGreaterThan(0);
  for (const text of [...stored.map((r) => r.row), w.logs.join('\n')])
    for (const secret of secrets) expect(text).not.toContain(secret);
});
