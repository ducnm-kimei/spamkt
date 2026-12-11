// S6-06c (permissions.md 7.6, Q-51 (a)): POST /customers/:id/opt-out and /opt-in over real HTTP,
// spa_app under RLS. The writer is S6-06a; here the access rules, idempotence, bodies and the
// merge lineage. No Zalo or other external service is called.
import { randomBytes, randomInt } from 'node:crypto';
import { customerDetailSchema } from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { isCustomerOptedOut } from '../../src/modules/customer/opt-out.repository.js';
import { codeOf, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  problemOf,
  type ProfileWorld,
  request,
} from './customer-profile-fixture.js';

let w: ProfileWorld;
const rows = async <T extends Record<string, unknown>>(query: SQL) =>
  (await withTenant(w.ta, (tx) => tx.execute<T>(query))).rows;
const letters = () =>
  randomBytes(24)
    .toString('base64')
    .replace(/[^A-Za-z]/g, '')
    .slice(0, 10);
const counts = async () =>
  (
    await rows<{ e: string; a: string; o: string }>(sql`SELECT
      (SELECT count(*) FROM opt_out_events)::text AS e,
      (SELECT count(*) FROM audit_logs WHERE action = 'customer.opt_out_changed')::text AS a,
      (SELECT count(*) FROM outbox_events WHERE event_type = 'customer.opted_out')::text AS o`)
  )[0]!;
async function customer(key: Key = 'owner', branch = w.B) {
  const reply = await request(w, key, 'POST', '/customers', {
    fullName: `Opt ${letters()}`,
    primaryBranchId: branch,
  });
  expect(reply.status, reply.text).toBe(201);
  return customerDetailSchema.parse(json(reply.text)).id;
}
const out = (key: Key, id: string, body: unknown = { reasonCode: 'customer_request' }) =>
  request(w, key, 'POST', `/customers/${id}/opt-out`, body);
const opt = (key: Key, id: string, body: unknown = { reasonCode: 'entered_by_mistake' }) =>
  request(w, key, 'POST', `/customers/${id}/opt-in`, body);
const optedOut = (id: string) => withTenant(w.ta, (tx) => isCustomerOptedOut(tx, id));

beforeAll(async () => {
  w = await buildProfileWorld('opt-out');
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('customer opt-out and opt-in', () => {
  it('a branch manager opts out: 200, staff source, one event, audit and outbox row', async () => {
    const id = await customer();
    const before = await counts();
    const reply = await out('mgrB', id);
    expect(reply.status, reply.text).toBe(200);
    const detail = customerDetailSchema.parse(json(reply.text));
    expect(detail).toMatchObject({ optedOut: true, optOutSource: 'staff' });
    expect(detail.optedOutAt).not.toBeNull();
    const after = await counts();
    expect([+after.e, +after.a, +after.o]).toEqual([+before.e + 1, +before.a + 1, +before.o + 1]);
    const audit = await rows<{ actor_kind: string }>(
      sql`SELECT actor_kind FROM audit_logs WHERE action = 'customer.opt_out_changed'
          AND object_id = ${id}`,
    );
    expect(audit.map((r) => r.actor_kind)).toEqual(['user']);
    const profile = await request(w, 'owner', 'GET', `/customers/${id}`);
    expect(customerDetailSchema.parse(json(profile.text)).optedOut).toBe(true);
  });

  it('403 without customer.edit, nothing written', async () => {
    const id = await customer();
    const before = await counts();
    expect(codeOf(await out('viewAll', id))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await opt('viewAll', id))).toBe('403 PERMISSION_DENIED');
    expect(await counts()).toEqual(before);
  });

  it('identical 404 for another branch, another tenant, an unknown and a malformed id', async () => {
    const elsewhere = await customer('owner', w.C);
    const before = await counts();
    const misses = [];
    for (const [key, id] of [
      ['editB', elsewhere], // S15-06a: mgrB holds customer.edit at all
      ['ownerT2', elsewhere],
      ['owner', w.k.kForeign],
      ['owner', '018f0000-0000-7000-8000-000000000000'],
      ['owner', 'not-a-uuid'],
    ] as const) {
      const reply = await out(key, id);
      expect(codeOf(reply), `${key} ${id}`).toBe('404 NOT_FOUND');
      misses.push(problemOf(reply.text));
    }
    for (const miss of misses) expect(miss).toEqual(misses[0]);
    expect(await counts()).toEqual(before);
  });

  it('a second opt-out and an opt-in without opt-out answer 200 and write nothing', async () => {
    const id = await customer();
    const clean = await counts();
    const first = await opt('owner', id);
    expect(first.status).toBe(200);
    expect(customerDetailSchema.parse(json(first.text)).optedOut).toBe(false);
    expect(await counts()).toEqual(clean);
    expect((await out('owner', id)).status).toBe(200);
    const once = await counts();
    const again = await out('owner', id);
    expect(again.status).toBe(200);
    expect(customerDetailSchema.parse(json(again.text)).optedOut).toBe(true);
    expect(await counts()).toEqual(once);
  });

  it('opt-in after opt-out clears it, with an event and an audit row', async () => {
    const id = await customer();
    await out('owner', id);
    const before = await counts();
    const reply = await opt('owner', id);
    expect(reply.status, reply.text).toBe(200);
    expect(customerDetailSchema.parse(json(reply.text))).toMatchObject({
      optedOut: false,
      optedOutAt: null,
      optOutSource: null,
    });
    const after = await counts();
    expect([+after.e, +after.a]).toEqual([+before.e + 1, +before.a + 1]);
    expect(await optedOut(id)).toBe(false);
    const events = await rows<{ action: string }>(
      sql`SELECT action FROM opt_out_events WHERE customer_id = ${id} ORDER BY created_at`,
    );
    expect(events.map((e) => e.action)).toEqual(['opted_out', 'opted_in']);
  });

  it.each([
    ['opt-out', { reasonCode: 'entered_by_mistake' }],
    ['opt-out', { reasonCode: 'customer_request', extra: 1 }],
    ['opt-out', { reasonCode: 'customer asked by phone' }],
    ['opt-out', {}],
    ['opt-in', { reasonCode: 'other' }],
    ['opt-in', { reasonCode: 'customer_request', note: 'x' }],
  ] as const)('400 for a bad %s body, nothing written', async (route, body) => {
    const id = await customer();
    const before = await counts();
    const reply = await request(w, 'owner', 'POST', `/customers/${id}/${route}`, body);
    expect(codeOf(reply)).toBe('400 BAD_REQUEST');
    expect(await counts()).toEqual(before);
  });

  it('a merged profile: 404 on the merged id, the kept profile shows optedOut', async () => {
    const kept = await customer();
    const merged = await customer();
    const value = `091${randomInt(1_000_000, 10_000_000)}`;
    expect(
      (await request(w, 'owner', 'POST', `/customers/${kept}/phones`, { phone: value })).status,
    ).toBe(201);
    expect(
      codeOf(await request(w, 'owner', 'POST', `/customers/${merged}/phones`, { phone: value })),
    ).toBe('409 PHONE_EXISTS');
    const done = await request(w, 'owner', 'POST', `/customers/${kept}/merge`, {
      mergedCustomerId: merged,
      keptVersion: 1,
      mergedVersion: 1,
    });
    expect(done.status, done.text).toBe(200);
    expect(codeOf(await out('owner', merged))).toBe('404 NOT_FOUND');
    const reply = await out('owner', kept);
    expect(customerDetailSchema.parse(json(reply.text)).optedOut).toBe(true);
    const viaMerged = await request(w, 'owner', 'GET', `/customers/${merged}`);
    expect(customerDetailSchema.parse(json(viaMerged.text))).toMatchObject({
      id: kept,
      optedOut: true,
    });
  });

  it('answers and audit rows hold no full phone', async () => {
    const id = await customer();
    const value = `091${randomInt(1_000_000, 10_000_000)}`;
    await request(w, 'owner', 'POST', `/customers/${id}/phones`, { phone: value });
    const reply = await out('owner', id);
    for (const form of [value, `+84${value.slice(1)}`]) expect(reply.text).not.toContain(form);
    const audit = await rows<{ t: string }>(
      sql`SELECT row_to_json(a)::text AS t FROM audit_logs a WHERE object_id = ${id}`,
    );
    for (const row of audit) expect(row.t).not.toContain(value.slice(1));
  });
});
