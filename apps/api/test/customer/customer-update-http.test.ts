// S3-10d (US-CUS-02/03; permissions.md §5, §8; CLAUDE.md invariants 1, 2, 7, 8): PATCH
// /customers/:id over real HTTP. customer.edit within the customer scope (403 without it, the same
// 404 body outside it, for another tenant's customer, a malformed id or a merged customer);
// optimistic `version` (409 VERSION_CONFLICT, one winner of two concurrent edits); the stored
// name_fold follows the new name; the body is strict; custom field values are checked against the
// tenant's definitions (400 CUSTOM_FIELD_INVALID without echo) and merged by key; one
// customer.updated audit row with column names and codes only, none for a no-op.
import { customerDetailSchema, customerListSchema } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import { codeOf, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  problemOf,
  type ProfileWorld,
} from './customer-profile-fixture.js';

let w: ProfileWorld;
const MARKER = `MARKER-${uuidv7().slice(-8)}`;
const call = (key: Key, method: string, path: string, body?: unknown) =>
  send(
    w.server.port,
    method,
    `${key === 'ownerT2' ? w.foreignHost : w.host}:${w.server.port}`,
    path,
    {
      lines: [['authorization', `Bearer ${w.actors[key].token}`]],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
const patch = (key: Key, id: string, body: unknown) => call(key, 'PATCH', `/customers/${id}`, body);
const inTenant = async <T extends Record<string, unknown>>(query: SQL) =>
  withTenant(w.ta, async (tx) => (await tx.execute<T>(query)).rows);
type Stored = {
  version: number;
  fullName: string | null;
  tier: string;
  address: string | null;
  customFields: Record<string, unknown>;
};
async function stored(id: string): Promise<Stored> {
  const rows = await inTenant<Stored>(sql`SELECT version, full_name AS "fullName", tier, address,
    custom_fields AS "customFields" FROM customers WHERE id = ${id}`);
  return rows[0]!;
}
/** A new customer of no branch, tier new, version 1. */
async function fresh(fullName = 'Khach Moi'): Promise<string> {
  const id = uuidv7();
  await inTenant(sql`INSERT INTO customers (id, tenant_id, source, full_name)
    VALUES (${id}, ${w.ta}, 'manual', ${fullName})`);
  return id;
}
const updatedAudits = (id: string) =>
  inTenant<{ actorId: string; before: unknown; after: unknown }>(sql`SELECT actor_id AS "actorId",
    before, after FROM audit_logs WHERE action = 'customer.updated' AND object_id = ${id}`);
async function field(key: string, type: string, options?: string[]) {
  const reply = await call('owner', 'POST', '/customer-fields', {
    key,
    label: `Truong ${key}`,
    type,
    ...(options === undefined ? {} : { options }),
  });
  expect(reply.status, reply.text).toBe(201);
  return json(reply.text) as { id: string; version: number };
}

beforeAll(async () => {
  w = await buildProfileWorld('customer-update');
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('PATCH /customers/:id', () => {
  it('four cases: 200 in the edit scope, 403 without customer.edit, the same 404 outside', async () => {
    const targets: [Key, string][] = [
      ['owner', await fresh()],
      ['mgrB', await fresh()],
      ['saleB', w.k.kSale],
    ];
    for (const [key, id] of targets) {
      const before = await stored(id);
      const reply = await patch(key, id, { version: before.version, stage: 'dormant' });
      expect(reply.status, reply.text).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      const body = customerDetailSchema.parse(json(reply.text));
      expect(body).toMatchObject({ id, version: before.version + 1, stage: 'dormant' });
      expect((await stored(id)).version).toBe(before.version + 1);
    }
    const kB = await stored(w.k.kB);
    for (const key of ['doctor', 'ktvB'] as const) {
      const reply = await patch(key, w.k.kB, { version: kB.version, tier: 'loyal' });
      expect(codeOf(reply)).toBe('403 PERMISSION_DENIED');
    }
    expect(await stored(w.k.kB)).toEqual(kB);
    const misses = [
      await patch('editB', w.k.kC, { version: 1, tier: 'vip' }),
      await patch('saleB', w.k.kB, { version: kB.version, tier: 'loyal' }),
      await patch('saleB', w.k.kC, { version: 1, tier: 'vip' }),
      await patch('owner', w.k.kForeign, { version: 1, tier: 'vip' }),
      await patch('ownerT2', w.k.kB, { version: kB.version, tier: 'loyal' }),
      await patch('owner', w.k.kMerged, { version: 1, tier: 'vip' }),
      await patch('owner', uuidv7(), { version: 1, tier: 'vip' }),
      await patch('owner', 'not-a-uuid', { version: 1, tier: 'vip' }),
    ];
    for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
    const first = problemOf(misses[0]!.text);
    for (const reply of misses) expect(problemOf(reply.text)).toEqual(first);
    expect(await stored(w.k.kB)).toEqual(kB);
    const merged = await inTenant<{ tier: string; version: number }>(
      sql`SELECT tier, version FROM customers WHERE id = ${w.k.kMerged}`,
    );
    expect(merged[0]).toEqual({ tier: 'new', version: 1 });
  });

  it('stores a nullable customer code, clears it and never accepts a nickname edit', async () => {
    const id = await fresh();
    const set = await patch('owner', id, { version: 1, customerCode: ' KH-001 ' });
    expect(set.status, set.text).toBe(200);
    expect(customerDetailSchema.parse(json(set.text))).toMatchObject({
      id,
      customerCode: 'KH-001',
      nickname: null,
      version: 2,
    });
    expect((await stored(id)).version).toBe(2);
    const audits = await updatedAudits(id);
    expect(audits).toMatchObject([
      { before: { fields: ['customer_code'] }, after: { fields: ['customer_code'] } },
    ]);
    const clear = await patch('owner', id, { version: 2, customerCode: '   ' });
    expect(clear.status, clear.text).toBe(200);
    expect(customerDetailSchema.parse(json(clear.text)).customerCode).toBeNull();
    const noop = await patch('owner', id, { version: 3 });
    expect(noop.status, noop.text).toBe(400);
    const forged = await patch('owner', id, { version: 3, nickname: 'Tự đặt' });
    expect(forged.status, forged.text).toBe(400);
  });

  it('a stale version is 409 VERSION_CONFLICT; two concurrent edits: one 200, one 409', async () => {
    const id = await fresh();
    expect((await patch('owner', id, { version: 1, tier: 'loyal' })).status).toBe(200);
    const before = await stored(id);
    expect(codeOf(await patch('owner', id, { version: 1, tier: 'vip' }))).toBe(
      '409 VERSION_CONFLICT',
    );
    expect(await stored(id)).toEqual(before);
    const replies = await Promise.all([
      patch('owner', id, { version: 2, tier: 'vip' }),
      patch('owner', id, { version: 2, stage: 'booked' }),
    ]);
    expect(replies.map(codeOf).sort()).toEqual(['200', '409 VERSION_CONFLICT']);
    expect((await stored(id)).version).toBe(3);
    expect(await updatedAudits(id)).toHaveLength(2);
  });

  it('S15-14: a staff edit clears provisional; a manually created customer is not provisional', async () => {
    const created = await call('owner', 'POST', '/customers', { fullName: 'Khach Tao Tay' });
    expect(created.status, created.text).toBe(201);
    const manual = customerDetailSchema.parse(json(created.text)).id;
    const provisional = async (id: string) =>
      (
        await inTenant<{ provisional: boolean }>(
          sql`SELECT provisional FROM customers WHERE id = ${id}`,
        )
      )[0]!.provisional;
    expect(await provisional(manual)).toBe(false);
    // An ingest-created profile (A17) is provisional until staff edit it.
    const id = await fresh();
    await inTenant(sql`UPDATE customers SET provisional = true WHERE id = ${id}`);
    expect(await provisional(id)).toBe(true);
    const reply = await patch('owner', id, { version: 1, tier: 'loyal' });
    expect(reply.status, reply.text).toBe(200);
    expect(await provisional(id)).toBe(false);
  });

  it('the stored name_fold follows the new name: the list finds it by an unaccented word', async () => {
    const id = await fresh('Ten Cu');
    const reply = await patch('owner', id, { version: 1, fullName: 'Trần Văn Bình' });
    expect(reply.status, reply.text).toBe(200);
    expect(customerDetailSchema.parse(json(reply.text)).fullName).toBe('Trần Văn Bình');
    const listed = customerListSchema.parse(
      json((await call('owner', 'GET', '/customers?q=binh')).text),
    );
    expect(listed.items.map((c) => c.id)).toContain(id);
  });

  it.each([
    ['displayName', { displayName: 'Zalo' }],
    ['primaryBranchId', { primaryBranchId: '019a0000-0000-7000-8000-000000000001' }],
    ['phone', { phone: '0912345678' }],
    ['source', { source: 'zalo' }],
    ['mergedIntoId', { mergedIntoId: '019a0000-0000-7000-8000-000000000001' }],
    ['only version', {}],
  ])('a strict body: %s is 400', async (_name, extra) => {
    const id = await fresh();
    const reply = await patch('owner', id, { version: 1, ...extra });
    expect(codeOf(reply)).toBe('400 BAD_REQUEST');
    expect((await stored(id)).version).toBe(1);
  });
});

describe('custom field values', () => {
  it('typed values are stored, null removes a key, invalid ones are 400 without echo', async () => {
    for (const [key, type, options] of [
      ['allergy_note', 'text'],
      ['visits', 'number'],
      ['vip_since', 'date'],
      ['channel', 'select', ['zalo', 'phone']],
      ['newsletter', 'boolean'],
    ] as const)
      await field(key, type, options === undefined ? undefined : [...options]);
    const old = await field('old_field', 'text');
    const id = await fresh();
    const set = await patch('owner', id, {
      version: 1,
      customFields: {
        allergy_note: 'Khong co',
        visits: 3,
        vip_since: '2024-05-01',
        channel: 'zalo',
        newsletter: true,
        old_field: 'gia tri cu',
      },
    });
    expect(set.status, set.text).toBe(200);
    const types = await inTenant<{ k: string; t: string }>(sql`SELECT key AS "k",
      jsonb_typeof(value) AS "t" FROM customers, jsonb_each(custom_fields) WHERE id = ${id}`);
    expect(Object.fromEntries(types.map((r) => [r.k, r.t]))).toEqual({
      allergy_note: 'string',
      visits: 'number',
      vip_since: 'string',
      channel: 'string',
      newsletter: 'boolean',
      old_field: 'string',
    });
    const archived = await call('owner', 'PATCH', `/customer-fields/${old.id}`, {
      version: old.version,
      archived: true,
    });
    expect(archived.status, archived.text).toBe(200);
    const cleared = await patch('owner', id, { version: 2, customFields: { visits: null } });
    expect(cleared.status, cleared.text).toBe(200);
    const after = await stored(id);
    expect(after.customFields).not.toHaveProperty('visits');
    expect(after.customFields).toMatchObject({ allergy_note: 'Khong co', old_field: 'gia tri cu' });
    for (const customFields of [
      { not_defined: MARKER },
      { old_field: MARKER },
      { visits: MARKER },
      { vip_since: '2024-02-30' },
      { channel: MARKER },
      { newsletter: MARKER },
      { allergy_note: 'a'.repeat(501) },
    ]) {
      const reply = await patch('owner', id, { version: 3, customFields });
      expect(codeOf(reply)).toBe('400 CUSTOM_FIELD_INVALID');
      expect(reply.text).not.toContain(MARKER);
    }
    const last = await stored(id);
    expect(last).toEqual(after);
    expect(last.customFields).toMatchObject({ old_field: 'gia tri cu' });
  });
});

describe('customer.updated audit', () => {
  it('one row per change with column names and codes; none for a no-op', async () => {
    await field('visits_audit', 'number');
    const id = await fresh('Ten Truoc');
    const reply = await patch('owner', id, {
      version: 1,
      fullName: `${MARKER} Moi`,
      tier: 'vip',
      customFields: { visits_audit: 7 },
    });
    expect(reply.status, reply.text).toBe(200);
    const rows = await updatedAudits(id);
    expect(rows).toEqual([
      {
        actorId: w.actors.owner.userId,
        before: {
          fields: ['full_name', 'tier', 'custom_fields'],
          customFieldKeys: ['visits_audit'],
          tier: 'new',
        },
        after: {
          fields: ['full_name', 'tier', 'custom_fields'],
          customFieldKeys: ['visits_audit'],
          tier: 'vip',
        },
      },
    ]);
    const same = await patch('owner', id, {
      version: 2,
      fullName: `${MARKER} Moi`,
      tier: 'vip',
      customFields: { visits_audit: 7 },
    });
    expect(same.status, same.text).toBe(200);
    expect(customerDetailSchema.parse(json(same.text)).version).toBe(2);
    expect((await stored(id)).version).toBe(2);
    expect(await updatedAudits(id)).toHaveLength(1);
  });

  it('no name, address, birth date or custom value in audit_logs, outbox or the API log', async () => {
    await field('note_leak', 'text');
    const id = await fresh();
    const reply = await patch('owner', id, {
      version: 1,
      fullName: `${MARKER} Ten`,
      address: `${MARKER} Dia chi`,
      birthDate: '1987-06-05',
      customFields: { note_leak: `${MARKER} Ghi chu` },
    });
    expect(reply.status, reply.text).toBe(200);
    expect(w.logs.length).toBeGreaterThan(0);
    const logs = w.logs.join('\n');
    expect(logs).not.toContain(MARKER);
    expect(logs).not.toContain('1987-06-05');
    const rows = await inTenant<{ row: string }>(sql`SELECT row_to_json(a)::text AS "row"
      FROM audit_logs a UNION ALL SELECT payload::text FROM outbox_events`);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.row).not.toContain(MARKER);
      expect(row.row).not.toContain('1987-06-05');
    }
  });
});
