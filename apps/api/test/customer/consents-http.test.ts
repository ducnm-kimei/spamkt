// S3-12d (Q-28 (1a)+(3a); brainstorm §3.1-3.4; permissions.md §2, §7.1 2h, §8; CLAUDE.md
// invariants 2, 3, 7, 8): GET/POST /customers/:id/consents over real HTTP, spa_app under RLS,
// permissions reloaded per call. GET needs customer.view only; POST needs customer.clinical.note
// within customer.view ∩ that scope, at a branch the note scope covers. Four cases each, the same
// 404 body for every miss (another tenant's, malformed, merged, out of scope), the recording rules
// (text version not configured, unchanged, a new version, withdrawal stamped with the granted
// version), one customer.consent_changed audit row per write (ids and codes only), two concurrent
// recordings ordered by the customer row lock, the merge lineage, no-store, and an audit failure
// rolling the row back. The tenant's consent text version is set through PATCH /tenant (owner).
import { type ConsentEntry, type CustomerConsents, customerConsentsSchema } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { codeOf, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  problemOf,
  type ProfileWorld,
  request,
} from './customer-profile-fixture.js';

let w: ProfileWorld;
const pathOf = (id: string) => `/customers/${id}/consents`;
const get = (key: Key, id: string) => request(w, key, 'GET', pathOf(id));
const post = (key: Key, id: string, body: unknown) => request(w, key, 'POST', pathOf(id), body);
const granted = () => ({ status: 'granted', branchId: w.B });
const withdrawn = () => ({ status: 'withdrawn', branchId: w.B });
const inTenant = async <T extends Record<string, unknown>>(query: SQL) =>
  (await withTenant(w.ta, (tx) => tx.execute<T>(query))).rows;
const consentCount = async (customerId: string) =>
  (
    await inTenant<{ n: number }>(sql`SELECT count(*)::int AS n FROM consents
      WHERE customer_id = ${customerId}::uuid`)
  )[0]!.n;
const audits = (customerId: string) =>
  inTenant<{ actorId: string; objectType: string; before: unknown; after: unknown }>(sql`SELECT
      actor_id AS "actorId", object_type AS "objectType", before, after FROM audit_logs
    WHERE action = 'customer.consent_changed' AND object_id = ${customerId}::uuid
    ORDER BY created_at, id`);
async function body(reply: { status: number; text: string }, status = 200) {
  expect(reply.status, reply.text).toBe(status);
  return customerConsentsSchema.parse(json(reply.text));
}
async function setVersion(version: string) {
  const reply = await request(w, 'owner', 'PATCH', '/tenant', { consentTextVersion: version });
  expect(reply.status, reply.text).toBe(200);
}
async function freshCustomer(branchId?: string) {
  const id = uuidv7();
  await withTenant(w.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES (${id}::uuid, ${w.ta}::uuid, 'manual', 'Khach dong y')`);
    if (branchId !== undefined)
      await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
          customer_id, thread_type, thread_id, status, status_at, last_message_at)
        SELECT ${uuidv7()}, ${w.ta}, ${branchId}, a.id, ${id}, 'user', ${`thr-${uuidv7()}`}, 'open',
          now(), now() FROM channel_accounts a WHERE a.branch_id = ${branchId} LIMIT 1`);
  });
  return id;
}
const expectEntry = (entry: ConsentEntry | null, want: Partial<ConsentEntry>) =>
  expect(entry).toMatchObject(want);

beforeAll(async () => {
  w = await buildProfileWorld('customer-consents');
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('GET /customers/:id/consents access', () => {
  it('customer.view in scope: 200 for owner, mgrB, doctor on kB and saleB on its customer', async () => {
    for (const [key, id] of [
      ['owner', w.k.kB],
      ['mgrB', w.k.kB],
      ['mgrB', w.k.kC], // S15-06a: Quản lý holds customer.view at all
      ['doctor', w.k.kB],
      ['saleB', w.k.kSale],
      ['viewAll', w.k.kC],
    ] as const) {
      const got = await body(await get(key, id));
      expect(got).toEqual({
        customerId: id,
        effective: null,
        currentTextVersion: null,
        history: [],
      } satisfies CustomerConsents);
    }
    expect((await get('owner', w.k.kB.toUpperCase())).status).toBe(200);
  });

  it('403 without customer.view', async () => {
    for (const key of ['chatOnly', 'phoneOnly'] as const)
      expect(codeOf(await get(key, w.k.kB))).toBe('403 PERMISSION_DENIED');
  });

  it('one 404 body: out of scope, another tenant, malformed and merged', async () => {
    const misses = [
      await get('saleB', w.k.kB),
      await get('saleB', w.k.kC),
      await get('owner', w.k.kForeign),
      await get('ownerT2', w.k.kB),
      await get('owner', 'not-a-uuid'),
      await get('owner', w.k.kMerged),
    ];
    for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
    const first = problemOf(misses[0]!.text);
    for (const reply of misses) expect(problemOf(reply.text)).toEqual(first);
  });
});

describe('POST /customers/:id/consents', () => {
  it('409 CONSENT_TEXT_NOT_CONFIGURED before the tenant sets a version: no row, no audit', async () => {
    const reply = await post('doctor', w.k.kB, granted());
    expect(codeOf(reply)).toBe('409 CONSENT_TEXT_NOT_CONFIGURED');
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(await consentCount(w.k.kB)).toBe(0);
    expect(await audits(w.k.kB)).toHaveLength(0);
    // Withdrawing what is not granted is unchanged, configured or not.
    expect(codeOf(await post('doctor', w.k.kB, withdrawn()))).toBe('409 CONSENT_UNCHANGED');
  });

  it('four cases: doctor records 201; saleB 403; ktvB on kC 404; another tenant 404', async () => {
    await setVersion('v1');
    const reply = await post('doctor', w.k.kB, granted());
    expect(reply.headers['cache-control']).toBe('no-store');
    const got = await body(reply, 201);
    expect(got.customerId).toBe(w.k.kB);
    expect(got.currentTextVersion).toBe('v1');
    expectEntry(got.effective, {
      status: 'granted',
      textVersion: 'v1',
      method: 'staff_attested',
      branchId: w.B,
    });
    expect(got.effective?.recordedBy.id).toBe(w.actors.doctor.userId);
    expect(got.effective?.recordedBy.name).toBe('Staff doctor');
    expect(got.history).toEqual([got.effective]);
    // GET reads the same.
    expect(await body(await get('saleB', w.k.kSale))).toMatchObject({ history: [] });
    expect(await body(await get('mgrB', w.k.kB))).toEqual(got);

    expect(codeOf(await post('saleB', w.k.kSale, granted()))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await post('viewAll', w.k.kC, granted()))).toBe('403 PERMISSION_DENIED');
    const misses = [
      await post('ktvB', w.k.kC, granted()),
      await post('owner', w.k.kForeign, granted()),
      await post('ownerT2', w.k.kB, granted()),
      await post('owner', 'not-a-uuid', granted()),
      await post('owner', w.k.kMerged, granted()),
    ];
    for (const miss of misses) expect(codeOf(miss)).toBe('404 NOT_FOUND');
    const first = problemOf(misses[0]!.text);
    for (const miss of misses) expect(problemOf(miss.text)).toEqual(first);
    expect(await consentCount(w.k.kC)).toBe(0);
    expect(await consentCount(w.k.kMerged)).toBe(0);
  });

  it('one customer.consent_changed row per write: ids and codes only', async () => {
    const before = await audits(w.k.kB);
    const got = await body(await post('doctor', w.k.kB, withdrawn()), 201);
    const rows = await audits(w.k.kB);
    expect(rows).toHaveLength(before.length + 1);
    const row = rows.at(-1)!;
    expect(row).toMatchObject({ actorId: w.actors.doctor.userId, objectType: 'customer' });
    expect([null, {}]).toContainEqual(row.before);
    expect(row.after).toEqual({
      consentId: got.effective!.id,
      kind: 'clinical_data',
      status: 'withdrawn',
      method: 'staff_attested',
      textVersion: 'v1',
      branchId: w.B,
    });
    expect(before).toHaveLength(1);
    expect(before[0]!.after).toMatchObject({ status: 'granted', textVersion: 'v1' });
  });

  it('the recording rules: unchanged, a new version, withdrawal stamped with the granted version', async () => {
    const kept = await freshCustomer();
    const first = await body(await post('owner', kept, granted()), 201);
    expect(first.history).toHaveLength(1);
    const again = await post('owner', kept, granted());
    expect(codeOf(again)).toBe('409 CONSENT_UNCHANGED');
    expect(again.headers['cache-control']).toBe('no-store');
    expect(await consentCount(kept)).toBe(1);

    await setVersion('v2');
    const second = await body(await post('owner', kept, granted()), 201);
    expect(second.currentTextVersion).toBe('v2');
    expect(second.history).toHaveLength(2);
    expectEntry(second.effective, { status: 'granted', textVersion: 'v2' });
    expect(second.history[1]).toEqual(first.effective);

    const off = await body(await post('owner', kept, withdrawn()), 201);
    expectEntry(off.effective, { status: 'withdrawn', textVersion: 'v2' });
    expect(off.history.map((h) => h.status)).toEqual(['withdrawn', 'granted', 'granted']);
    expect(codeOf(await post('owner', kept, withdrawn()))).toBe('409 CONSENT_UNCHANGED');
    expect(await consentCount(kept)).toBe(3);
    expect(await audits(kept)).toHaveLength(3);
  });

  it('the branch must be one the note scope covers (404, no row); a bad body is 400', async () => {
    const before = await consentCount(w.k.kB);
    const reply = await post('ktvB', w.k.kB, { status: 'granted', branchId: w.C });
    expect(codeOf(reply)).toBe('404 NOT_FOUND');
    expect(problemOf(reply.text)).toEqual(problemOf((await get('owner', 'x')).text));
    expect(codeOf(await post('mgrB', w.k.kB, { status: 'granted', branchId: uuidv7() }))).toBe(
      '404 NOT_FOUND',
    );
    for (const bad of [
      { status: 'granted', branchId: w.B, x: 1 },
      { status: 'revoked', branchId: w.B },
      { status: 'granted', branchId: 'x' },
      { status: 'granted' },
      {},
    ])
      expect(codeOf(await post('doctor', w.k.kB, bad))).toBe('400 BAD_REQUEST');
    expect(await consentCount(w.k.kB)).toBe(before);
  });

  it('concurrent grants of one customer: one 201, the others 409 CONSENT_UNCHANGED', async () => {
    // Two at a time, five rounds: the customer row lock orders each pair.
    for (let round = 0; round < 5; round += 1) {
      const kept = await freshCustomer(w.C);
      const replies = await Promise.all([
        post('owner', kept, { status: 'granted', branchId: w.C }),
        post('doctor', kept, { status: 'granted', branchId: w.C }),
      ]);
      expect(replies.map((r) => codeOf(r)).sort()).toEqual(['201', '409 CONSENT_UNCHANGED']);
      expect(await consentCount(kept)).toBe(1);
      expect(await audits(kept)).toHaveLength(1);
    }
  });

  it('the merge lineage: a merged profile consent is in history, effective when newest', async () => {
    const [kept, merged] = [await freshCustomer(), await freshCustomer()];
    const consentId = uuidv7();
    await inTenant(sql`INSERT INTO consents (id, tenant_id, customer_id, branch_id, kind, status,
        text_version, method, recorded_by)
      VALUES (${consentId}::uuid, ${w.ta}::uuid, ${merged}::uuid, ${w.B}::uuid, 'clinical_data',
        'granted', 'v1', 'staff_attested', ${w.actors.mgrB.userId}::uuid)`);
    await inTenant(sql`UPDATE customers SET merged_into_id = ${kept}::uuid, merged_at = now()
      WHERE id = ${merged}::uuid`);
    const got = await body(await get('owner', kept));
    expectEntry(got.effective, { id: consentId, status: 'granted', textVersion: 'v1' });
    expect(got.effective?.recordedBy).toEqual({ id: w.actors.mgrB.userId, name: 'Staff mgrB' });
    expect(got.history.map((h) => h.id)).toEqual([consentId]);
    expect(codeOf(await get('owner', merged))).toBe('404 NOT_FOUND');
    // Withdrawn on the kept profile, stamped with the merged profile's granted version (v1).
    const off = await body(await post('owner', kept, withdrawn()), 201);
    expectEntry(off.effective, { status: 'withdrawn', textVersion: 'v1' });
    expect(off.history.map((h) => h.id).slice(1)).toEqual([consentId]);
    expect(await consentCount(kept)).toBe(1); // written on the kept profile
  });

  it('no-store on 200, 201, 403, 404 and 409', async () => {
    const kept = await freshCustomer();
    const replies = [
      await get('owner', kept),
      await post('owner', kept, granted()),
      await post('saleB', kept, granted()),
      await get('chatOnly', kept),
      await post('ktvB', kept, granted()),
      await get('saleB', kept),
      await post('owner', kept, granted()),
    ];
    expect(replies.map((r) => r.status)).toEqual([200, 201, 403, 403, 404, 404, 409]);
    for (const reply of replies) expect(reply.headers['cache-control']).toBe('no-store');
  });

  it('an audit failure is 500 and leaves no consent row', async () => {
    const kept = await freshCustomer();
    const original = AuditWriter.prototype.record;
    const spy = vi.spyOn(AuditWriter.prototype, 'record').mockImplementation(function (
      this: AuditWriter,
      ...args: Parameters<AuditWriter['record']>
    ) {
      if (args[1].action === 'customer.consent_changed') throw new Error('AUDIT_DOWN');
      return original.apply(this, args);
    });
    try {
      expect((await post('owner', kept, granted())).status).toBe(500);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(await consentCount(kept)).toBe(0);
    expect(await audits(kept)).toHaveLength(0);
  });
});
