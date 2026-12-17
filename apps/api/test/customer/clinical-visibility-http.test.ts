// S13-03b (A3): PUT /customers/:id/clinical/visibility over real HTTP, spa_app under RLS. Four
// permission cases, one 404 body (out of scope, another tenant, malformed, merged, an unknown item or
// another customer's), a merged child's item is the kept customer's, 400 on a malformed or unknown
// field, 409 CONSENT_REQUIRED, a change writes one audit row (from/to) and the same value none, a
// legacy item (no row) reads internal, an audit failure leaves the row unchanged.
import { clinicalVisibilityWriteSchema, customerClinicalSchema } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { readKeyVersion } from '../../src/platform/crypto/envelope.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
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
let crypto: CryptoService;
type Kind = 'note' | 'photo';
type Visibility = 'customer' | 'internal';

const put = (key: Key, id: string, body: unknown) =>
  request(w, key, 'PUT', `/customers/${id}/clinical/visibility`, body);
const set = (itemKind: Kind, itemId: string, visibility: Visibility) => ({
  itemKind,
  itemId,
  visibility,
});
const inTenant = async <T extends Record<string, unknown>>(query: SQL) =>
  (await withTenant(w.ta, (tx) => tx.execute<T>(query))).rows;

/** A legacy note (no visibility row) of `customerId`. */
async function seedNote(customerId: string) {
  const id = uuidv7();
  await withTenant(w.ta, async (tx) => {
    const body = await crypto.encrypt(
      tx,
      w.ta,
      `customer_clinical_notes.body_enc:${id}`,
      new Sensitive(Buffer.from('VISW-NOTE', 'utf8')),
    );
    await tx.execute(sql`INSERT INTO customer_clinical_notes (id, tenant_id, customer_id,
        branch_id, kind, body_enc, key_version, author_user_id)
      VALUES (${id}::uuid, ${w.ta}::uuid, ${customerId}::uuid, ${w.B}::uuid, 'doctor_note', ${body},
        ${readKeyVersion(body)}, ${w.actors.doctor.userId}::uuid)`);
  });
  return id;
}
async function seedPhoto(customerId: string) {
  const id = uuidv7();
  await inTenant(sql`INSERT INTO customer_clinical_photos (id, tenant_id, customer_id, kind,
      storage_key, mime_type, size_bytes, uploaded_by)
    VALUES (${id}::uuid, ${w.ta}::uuid, ${customerId}::uuid, 'before',
      ${`tenants/${w.ta}/clinical/${customerId}/${id}.jpg`}, 'image/jpeg', 2048,
      ${w.actors.doctor.userId}::uuid)`);
  return id;
}
/** A note written by a customer who is merged into `keptId` afterwards (the guard forbids writing for a merged one). */
async function seedMergedChildNote(keptId: string) {
  const child = uuidv7();
  await inTenant(sql`INSERT INTO customers (id, tenant_id, source, full_name)
    VALUES (${child}::uuid, ${w.ta}::uuid, 'manual', 'Khach gop')`);
  await consent(child, 'granted');
  const note = await seedNote(child);
  await inTenant(sql`UPDATE customers SET merged_into_id = ${keptId}::uuid, merged_at = now()
    WHERE id = ${child}::uuid`);
  return { child, note };
}
const consent = (customerId: string, status: 'granted' | 'withdrawn') =>
  inTenant(sql`INSERT INTO consents (id, tenant_id, customer_id, branch_id, kind, status,
      text_version, method, recorded_by) VALUES (${uuidv7()}::uuid, ${w.ta}::uuid,
      ${customerId}::uuid, ${w.B}::uuid, 'clinical_data', ${status}, 'v1', 'staff_attested',
      ${w.actors.owner.userId}::uuid)`);
const visibilityRow = async (itemId: string) =>
  (
    await inTenant<{ visibility: Visibility; customerId: string }>(sql`SELECT visibility,
        customer_id::text AS "customerId" FROM customer_clinical_visibility
      WHERE item_id = ${itemId}::uuid`)
  )[0];
const changedAudits = (itemId: string) =>
  inTenant<{ after: Record<string, unknown> }>(sql`SELECT after FROM audit_logs
    WHERE action = 'customer.clinical_visibility_changed' AND after->>'itemId' = ${itemId}
    ORDER BY created_at, id`);
const counts = async () =>
  (
    await inTenant<{ rows: number; audits: number }>(sql`SELECT
      (SELECT count(*)::int FROM customer_clinical_visibility) AS "rows",
      (SELECT count(*)::int FROM audit_logs
        WHERE action = 'customer.clinical_visibility_changed') AS "audits"`)
  )[0];
async function shown(customerId: string) {
  const reply = await request(w, 'owner', 'GET', `/customers/${customerId}/clinical`);
  expect(reply.status, reply.text).toBe(200);
  const got = customerClinicalSchema.parse(json(reply.text));
  return Object.fromEntries([...got.notes, ...got.photos].map((i) => [i.id, i.visibility]));
}

beforeAll(async () => {
  w = await buildProfileWorld('clinical-visibility');
  crypto = w.server.app.get(CryptoService);
  await consent(w.k.kB, 'granted');
  await consent(w.k.kC, 'granted');
}, 120_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('PUT /customers/:id/clinical/visibility access', () => {
  it('200 for doctor, owner, mgrB, ktvB on a note of kB', async () => {
    for (const key of ['doctor', 'owner', 'mgrB', 'ktvB'] as const) {
      const note = await seedNote(w.k.kB);
      const reply = await put(key, w.k.kB, set('note', note, 'customer'));
      expect(reply.status, reply.text).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      expect(clinicalVisibilityWriteSchema.parse(json(reply.text))).toEqual({
        ...set('note', note, 'customer'),
        changed: true,
      });
    }
  });

  it('403 without customer.clinical.note or customer.view; nothing written', async () => {
    const note = await seedNote(w.k.kB);
    const before = await counts();
    for (const key of ['saleB', 'viewAll', 'chatOnly'] as const)
      expect(codeOf(await put(key, w.k.kB, set('note', note, 'customer')))).toBe(
        '403 PERMISSION_DENIED',
      );
    expect(await counts()).toEqual(before);
  });

  it('one 404 body: out of scope, another tenant, malformed, merged, unknown, another customer', async () => {
    const [mine, other] = [await seedNote(w.k.kB), await seedNote(w.k.kC)];
    const before = await counts();
    const body = (id: string) => set('note', id, 'customer');
    const misses = [
      await put('ktvB', w.k.kC, body(other)),
      await put('ownerT2', w.k.kB, body(mine)),
      await put('owner', w.k.kForeign, body(mine)),
      await put('owner', 'not-a-uuid', body(mine)),
      await put('owner', w.k.kMerged, body(mine)),
      await put('owner', w.k.kB, body(uuidv7())),
      await put('owner', w.k.kB, body(other)),
      await put('owner', w.k.kB, set('photo', mine, 'customer')), // a note id as a photo
    ];
    for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
    const first = problemOf(misses[0]!.text);
    for (const reply of misses) expect(problemOf(reply.text)).toEqual(first);
    expect(await counts()).toEqual(before);
  });

  it("a merged child's note is the kept customer's; the row keeps the child's id", async () => {
    const { child, note } = await seedMergedChildNote(w.k.kB);
    const reply = await put('owner', w.k.kB, set('note', note, 'customer'));
    expect(reply.status, reply.text).toBe(200);
    expect((await visibilityRow(note))?.customerId).toBe(child);
  });
});

describe('the value', () => {
  it('a legacy note and photo read internal; each switches, repeats as changed:false, switches back', async () => {
    for (const kind of ['note', 'photo'] as const) {
      const item = kind === 'note' ? await seedNote(w.k.kB) : await seedPhoto(w.k.kB);
      expect((await shown(w.k.kB))[item]).toBe('internal');
      expect(await visibilityRow(item)).toBeUndefined();
      // Same as the stored default: nothing is written.
      const same = clinicalVisibilityWriteSchema.parse(
        json((await put('owner', w.k.kB, set(kind, item, 'internal'))).text),
      );
      expect(same.changed).toBe(false);
      expect(await visibilityRow(item)).toBeUndefined();
      expect(await changedAudits(item)).toEqual([]);

      const on = clinicalVisibilityWriteSchema.parse(
        json((await put('doctor', w.k.kB, set(kind, item, 'customer'))).text),
      );
      expect(on.changed).toBe(true);
      expect(await visibilityRow(item)).toEqual({ visibility: 'customer', customerId: w.k.kB });
      expect((await shown(w.k.kB))[item]).toBe('customer');
      expect((await changedAudits(item)).map((a) => a.after)).toEqual([
        { itemKind: kind, itemId: item, from: 'internal', to: 'customer' },
      ]);

      const again = await put('doctor', w.k.kB, set(kind, item, 'customer'));
      expect(json(again.text)).toMatchObject({ changed: false });
      expect(await changedAudits(item)).toHaveLength(1);

      await put('owner', w.k.kB, set(kind, item, 'internal'));
      expect((await visibilityRow(item))?.visibility).toBe('internal');
      expect((await changedAudits(item)).map((a) => [a.after.from, a.after.to])).toEqual([
        ['internal', 'customer'],
        ['customer', 'internal'],
      ]);
    }
  });

  it('400 for a malformed item id, an unknown kind or visibility or an extra key', async () => {
    const note = await seedNote(w.k.kB);
    const before = await counts();
    const bad = [
      set('note', 'not-a-uuid', 'customer'),
      { ...set('note', note, 'customer'), itemKind: 'profile' },
      { ...set('note', note, 'customer'), visibility: 'public' },
      { ...set('note', note, 'customer'), extra: true },
      { itemKind: 'note', itemId: note },
    ];
    for (const body of bad)
      expect(codeOf(await put('owner', w.k.kB, body)), JSON.stringify(body)).toBe(
        '400 BAD_REQUEST',
      );
    expect(await counts()).toEqual(before);
  });

  it('409 CONSENT_REQUIRED without a consent and after a withdrawal; nothing written', async () => {
    const [none, withdrawn] = [uuidv7(), uuidv7()];
    for (const id of [none, withdrawn])
      await inTenant(sql`INSERT INTO customers (id, tenant_id, source, full_name)
        VALUES (${id}::uuid, ${w.ta}::uuid, 'manual', 'Khach hien thi')`);
    await consent(withdrawn, 'granted');
    const note = await seedNote(withdrawn);
    await consent(withdrawn, 'withdrawn');
    const before = await counts();
    for (const [id, item] of [
      [none, note],
      [withdrawn, note],
    ] as const)
      expect(codeOf(await put('owner', id, set('note', item, 'customer')))).toBe(
        '409 CONSENT_REQUIRED',
      );
    expect(await counts()).toEqual(before);
  });

  it('an audit failure is 500 and the row is unchanged', async () => {
    const note = await seedNote(w.k.kB);
    const before = await counts();
    const original = AuditWriter.prototype.record;
    const spy = vi.spyOn(AuditWriter.prototype, 'record').mockImplementation(function (
      this: AuditWriter,
      ...args: Parameters<AuditWriter['record']>
    ) {
      if (args[1].action === 'customer.clinical_visibility_changed') throw new Error('AUDIT_DOWN');
      return original.apply(this, args);
    });
    try {
      expect((await put('owner', w.k.kB, set('note', note, 'customer'))).status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect(await visibilityRow(note)).toBeUndefined();
    expect(await counts()).toEqual(before);
  });
});
