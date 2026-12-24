// S3-12e (Q-28 (1a)+(3a); brainstorm §3.1, §3.2, §3.7-3.11; US-CUS-08/09/10; permissions.md §2,
// §8; CLAUDE.md invariants 1, 2, 7, 8): GET /customers/:id/clinical and GET
// /customers/:id/clinical/notes over real HTTP, spa_app under RLS, permissions reloaded per call.
// Skin/health data is seeded with SQL as spa_app, sealed by the real CryptoService with the
// brainstorm §3.8 bindings, after a granted consent (the 0051 trigger). Four cases (customer.view ∩
// customer.clinical.view; one 404 body for out of scope, another tenant, malformed and merged), 409
// CONSENT_REQUIRED without a consent or after a withdrawal (data kept), exactly one
// customer.clinical_viewed row per successful read (ids only, never content) and none for
// 400/403/404/409, the notes cursor, the merge lineage (kept profile + read-only merged profiles),
// an audit failure answering 500 without content, no-store, and photo metadata without key or URL.
import {
  type ClinicalNotesPage,
  type CustomerClinical,
  clinicalNotesPageSchema,
  customerClinicalSchema,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { readKeyVersion } from '../../src/platform/crypto/envelope.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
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
const MARK = 'CLIN-';
const ids: { profileB: string; notesB: string[]; photosB: string[]; metricsB: string } = {
  profileB: '',
  notesB: [],
  photosB: [],
  metricsB: '',
};

const clinical = (key: Key, id: string) => request(w, key, 'GET', `/customers/${id}/clinical`);
const notesPage = (key: Key, id: string, query = '') =>
  request(w, key, 'GET', `/customers/${id}/clinical/notes${query}`);
const cursorQuery = (cursor: string) => `?cursor=${encodeURIComponent(cursor)}`;
const inTenant = async <T extends Record<string, unknown>>(query: SQL) =>
  (await withTenant(w.ta, (tx) => tx.execute<T>(query))).rows;
const seal = (tx: Tx, binding: string, text: string) =>
  crypto.encrypt(tx, w.ta, binding, new Sensitive(Buffer.from(text, 'utf8')));

async function view(reply: { status: number; text: string; headers: Record<string, unknown> }) {
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  return customerClinicalSchema.parse(json(reply.text)) satisfies CustomerClinical;
}
async function page(reply: { status: number; text: string; headers: Record<string, unknown> }) {
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  return clinicalNotesPageSchema.parse(json(reply.text)) satisfies ClinicalNotesPage;
}
const viewAudits = (customerId: string) =>
  inTenant<{ actorId: string; objectType: string; after: unknown }>(sql`SELECT
      actor_id AS "actorId", object_type AS "objectType", after FROM audit_logs
    WHERE action = 'customer.clinical_viewed' AND object_id = ${customerId}::uuid
    ORDER BY created_at, id`);
const allViewAudits = async () =>
  (
    await inTenant<{ n: number }>(sql`SELECT count(*)::int AS n FROM audit_logs
      WHERE action = 'customer.clinical_viewed'`)
  )[0]!.n;

async function freshCustomer(branchId?: string) {
  const id = uuidv7();
  await withTenant(w.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES (${id}::uuid, ${w.ta}::uuid, 'manual', 'Khach da lieu')`);
    if (branchId !== undefined)
      await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
          customer_id, thread_type, thread_id, status, status_at, last_message_at)
        SELECT ${uuidv7()}, ${w.ta}, ${branchId}, a.id, ${id}, 'user', ${`thr-${uuidv7()}`}, 'open',
          now(), now() FROM channel_accounts a WHERE a.branch_id = ${branchId} LIMIT 1`);
  });
  return id;
}
/** A clinical_data consent (append-only) recorded by the owner at branch B. */
const consent = (customerId: string, status: 'granted' | 'withdrawn') =>
  inTenant(sql`INSERT INTO consents (id, tenant_id, customer_id, branch_id, kind, status,
      text_version, method, recorded_by) VALUES (${uuidv7()}::uuid, ${w.ta}::uuid,
      ${customerId}::uuid, ${w.B}::uuid, 'clinical_data', ${status}, 'v1', 'staff_attested',
      ${w.actors.owner.userId}::uuid)`);

/** A clinical profile with the three markers `CLIN-<FIELD>-<tag>`, edited by the doctor. */
async function seedProfile(customerId: string, tag: string) {
  const id = uuidv7();
  await withTenant(w.ta, async (tx) => {
    const enc = (column: string, text: string) =>
      seal(tx, `customer_clinical_profiles.${column}:${id}`, text);
    const skin = await enc('skin_condition_enc', `${MARK}SKIN-${tag}`);
    const allergies = await enc('allergies_enc', `${MARK}ALLERGY-${tag}`);
    const contra = await enc('contraindications_enc', `${MARK}CONTRA-${tag}`);
    await tx.execute(sql`INSERT INTO customer_clinical_profiles (id, tenant_id, customer_id,
        skin_condition_enc, allergies_enc, contraindications_enc, key_version, updated_by)
      VALUES (${id}::uuid, ${w.ta}::uuid, ${customerId}::uuid, ${skin}, ${allergies}, ${contra},
        ${readKeyVersion(skin)}, ${w.actors.doctor.userId}::uuid)`);
  });
  return id;
}
/** `count` notes `CLIN-NOTE-<prefix><n>` (n = 1 oldest), one statement each (clock_timestamp). */
async function seedNotes(customerId: string, prefix: string, count: number) {
  const made: string[] = [];
  await withTenant(w.ta, async (tx) => {
    for (let n = 1; n <= count; n += 1) {
      const id = uuidv7();
      const body = await seal(
        tx,
        `customer_clinical_notes.body_enc:${id}`,
        `${MARK}NOTE-${prefix}${n}`,
      );
      await tx.execute(sql`INSERT INTO customer_clinical_notes (id, tenant_id, customer_id,
          branch_id, kind, body_enc, key_version, author_user_id)
        VALUES (${id}::uuid, ${w.ta}::uuid, ${customerId}::uuid, ${w.B}::uuid,
          ${n % 2 === 1 ? 'doctor_note' : 'session_note'}, ${body}, ${readKeyVersion(body)},
          ${w.actors.doctor.userId}::uuid)`);
      made.push(id);
    }
  });
  return made;
}
async function seedPhoto(customerId: string, takenOn: string | null) {
  const id = uuidv7();
  await inTenant(sql`INSERT INTO customer_clinical_photos (id, tenant_id, customer_id, kind,
      storage_key, mime_type, size_bytes, taken_on, uploaded_by)
    VALUES (${id}::uuid, ${w.ta}::uuid, ${customerId}::uuid, ${takenOn === null ? 'after' : 'before'},
      ${`tenants/${w.ta}/clinical/${customerId}/${id}.jpg`}, 'image/jpeg', 2048, ${takenOn}::date,
      ${w.actors.doctor.userId}::uuid)`);
  return id;
}
/** One appointment of `customerId` with session metrics sealed under the row's binding (S13-03b). */
async function seedMetrics(
  customerId: string,
  metrics: { skinScore: number; pigmentLevel: string },
) {
  const [service, appointment, id] = [uuidv7(), uuidv7(), uuidv7()];
  await inTenant(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
    VALUES (${service}::uuid, ${w.ta}::uuid, 'Treatment', 30, 0)`);
  await inTenant(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
    VALUES (${w.ta}::uuid, ${w.B}::uuid, ${service}::uuid)`);
  await inTenant(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
      performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
    VALUES (${appointment}::uuid, ${w.ta}::uuid, ${customerId}::uuid, ${w.B}::uuid,
      ${service}::uuid, ${w.actors.doctor.userId}::uuid, now() + interval '1 day',
      now() + interval '1 day 30 minutes', now() + interval '1 day 30 minutes', 'completed',
      'staff', ${w.actors.owner.userId}::uuid)`);
  await withTenant(w.ta, async (tx) => {
    const enc = await seal(
      tx,
      `customer_clinical_session_metrics.metrics_enc:${id}`,
      JSON.stringify(metrics),
    );
    await tx.execute(sql`INSERT INTO customer_clinical_session_metrics (id, tenant_id, customer_id,
        appointment_id, metrics_enc, key_version, recorded_by, updated_by)
      VALUES (${id}::uuid, ${w.ta}::uuid, ${customerId}::uuid, ${appointment}::uuid, ${enc},
        ${readKeyVersion(enc)}, ${w.actors.doctor.userId}::uuid, ${w.actors.doctor.userId}::uuid)`);
  });
  return id;
}
const newestFirst = (list: readonly string[]) => [...list].reverse();

beforeAll(async () => {
  w = await buildProfileWorld('clinical-read');
  crypto = w.server.app.get(CryptoService);
  await consent(w.k.kB, 'granted');
  ids.profileB = await seedProfile(w.k.kB, 'B');
  ids.notesB = await seedNotes(w.k.kB, '', 25);
  ids.photosB = [await seedPhoto(w.k.kB, '2026-11-01'), await seedPhoto(w.k.kB, null)];
  ids.metricsB = await seedMetrics(w.k.kB, { skinScore: 64, pigmentLevel: 'medium' });
}, 120_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('GET /customers/:id/clinical access', () => {
  it('customer.view ∩ customer.clinical.view in scope: 200 for owner, doctor, mgrB, ktvB on kB', async () => {
    for (const key of ['owner', 'doctor', 'mgrB', 'ktvB'] as const) {
      const got = await view(await clinical(key, w.k.kB));
      expect(got.customerId).toBe(w.k.kB);
      expect(got.consent).toMatchObject({ status: 'granted', textVersion: 'v1', branchId: w.B });
      expect(got.consent.recordedBy).toEqual({ id: w.actors.owner.userId, name: 'Staff owner' });
      expect(got.profile).toMatchObject({
        id: ids.profileB,
        customerId: w.k.kB,
        version: 1,
        skinCondition: 'CLIN-SKIN-B',
        allergies: 'CLIN-ALLERGY-B',
        contraindications: 'CLIN-CONTRA-B',
        updatedBy: { id: w.actors.doctor.userId, name: 'Staff doctor' },
      });
      expect(got.mergedProfiles).toEqual([]);
      expect(got.notes.map((n) => n.id)).toEqual(newestFirst(ids.notesB).slice(0, 20));
      expect(got.notes.map((n) => n.body)).toEqual(
        Array.from({ length: 20 }, (_, i) => `CLIN-NOTE-${25 - i}`),
      );
      expect(got.notes[0]).toMatchObject({
        customerId: w.k.kB,
        kind: 'doctor_note', // n = 25
        branchId: w.B,
        author: { id: w.actors.doctor.userId, name: 'Staff doctor' },
      });
      expect(got.notes[1]!.kind).toBe('session_note');
      expect(got.notesNextCursor).toEqual(expect.any(String));
      expect(got.photos.map((p) => p.id)).toEqual(newestFirst(ids.photosB));
      expect(got.photos[1]).toEqual({
        id: ids.photosB[0],
        customerId: w.k.kB,
        kind: 'before',
        mimeType: 'image/jpeg',
        sizeBytes: 2048,
        takenOn: '2026-11-01',
        uploadedBy: { id: w.actors.doctor.userId, name: 'Staff doctor' },
        appointmentId: null,
        visibility: 'internal', // a legacy photo has no visibility row
        createdAt: expect.any(String),
      });
      expect(got.photos[0]!.takenOn).toBeNull();
    }
    expect((await clinical('owner', w.k.kB.toUpperCase())).status).toBe(200);
  });

  it('403 without customer.clinical.view or customer.view, before any lookup; no audit', async () => {
    const before = await allViewAudits();
    for (const [key, id] of [
      ['saleB', w.k.kB],
      ['saleB', w.k.kSale],
      ['viewAll', w.k.kB],
      ['chatOnly', w.k.kB],
      ['saleB', 'not-a-uuid'],
    ] as const) {
      expect(codeOf(await clinical(key, id))).toBe('403 PERMISSION_DENIED');
      expect(codeOf(await notesPage(key, id))).toBe('403 PERMISSION_DENIED');
    }
    expect(await allViewAudits()).toBe(before);
  });

  it('one 404 body: out of scope, another tenant, malformed and merged; no audit', async () => {
    const before = await allViewAudits();
    const misses = [
      await clinical('ktvB', w.k.kC),
      // S15-06a: mgrB reads kC now (customer.view all); ktvB on another unassigned customer is out.
      await clinical('ktvB', w.k.kSale),
      await clinical('owner', w.k.kForeign),
      await clinical('ownerT2', w.k.kB),
      await clinical('owner', 'not-a-uuid'),
      await clinical('owner', w.k.kMerged),
      await notesPage('ktvB', w.k.kC),
      await notesPage('ownerT2', w.k.kB),
      await notesPage('owner', w.k.kMerged),
    ];
    for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
    // One body per route (the problem `instance` is the route template).
    const [first, firstNotes] = [problemOf(misses[0]!.text), problemOf(misses[6]!.text)];
    for (const reply of misses.slice(0, 6)) expect(problemOf(reply.text)).toEqual(first);
    for (const reply of misses.slice(6)) expect(problemOf(reply.text)).toEqual(firstNotes);
    expect(firstNotes).toEqual({ ...first, instance: '/customers/:id/clinical/notes' });
    expect(await allViewAudits()).toBe(before);
  });
});

describe('consent', () => {
  it('409 CONSENT_REQUIRED without a consent (kC, in scope); no audit row', async () => {
    for (const reply of [await clinical('owner', w.k.kC), await notesPage('doctor', w.k.kC)])
      expect(codeOf(reply)).toBe('409 CONSENT_REQUIRED');
    expect(await viewAudits(w.k.kC)).toHaveLength(0);
  });

  // S15-06a (ADR 0003 M6 / A12): Quản lý of B holds customer.clinical.view at all, so a customer of
  // branch C is in scope: the consent gate and the per-read audit still apply.
  it('mgrB on a customer of branch C: 409 without a consent, no audit row', async () => {
    const before = await allViewAudits();
    expect(codeOf(await clinical('mgrB', w.k.kC))).toBe('409 CONSENT_REQUIRED');
    expect(codeOf(await notesPage('mgrB', w.k.kC))).toBe('409 CONSENT_REQUIRED');
    expect(await viewAudits(w.k.kC)).toHaveLength(0);
    expect(await allViewAudits()).toBe(before);
  });

  it('mgrB on a customer of branch C with a consent: 200 and exactly one audit row', async () => {
    const id = await freshCustomer(w.C);
    await consent(id, 'granted');
    await seedProfile(id, 'MGR');
    const got = await view(await clinical('mgrB', id));
    expect(got.profile?.skinCondition).toBe(`${MARK}SKIN-MGR`);
    const rows = await viewAudits(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actorId).toBe(w.actors.mgrB.userId);
  });

  it('a withdrawal after a grant: 409, no new audit row, the data kept', async () => {
    const id = await freshCustomer();
    await consent(id, 'granted');
    const [noteId] = await seedNotes(id, 'W', 1);
    expect((await view(await clinical('doctor', id))).notes.map((n) => n.id)).toEqual([noteId]);
    expect(await viewAudits(id)).toHaveLength(1);
    await consent(id, 'withdrawn');
    for (const reply of [await clinical('doctor', id), await notesPage('doctor', id)])
      expect(codeOf(reply)).toBe('409 CONSENT_REQUIRED');
    expect(await viewAudits(id)).toHaveLength(1);
    const kept = await inTenant<{ n: number }>(sql`SELECT count(*)::int AS n
      FROM customer_clinical_notes WHERE customer_id = ${id}::uuid`);
    expect(kept[0]!.n).toBe(1);
  });
});

describe('session metrics', () => {
  it('are opened in the read and named, with no plaintext, in the audit', async () => {
    const got = await view(await clinical('doctor', w.k.kB));
    expect(got.metrics).toEqual([
      {
        id: ids.metricsB,
        customerId: w.k.kB,
        appointmentId: expect.any(String),
        version: 1,
        skinScore: 64,
        pigmentLevel: 'medium',
        updatedBy: { id: w.actors.doctor.userId, name: 'Staff doctor' },
        updatedAt: expect.any(String),
      },
    ]);
    const rows = await viewAudits(w.k.kB);
    expect(JSON.stringify(rows.at(-1)?.after)).toContain(ids.metricsB);
    expect(JSON.stringify(rows)).not.toMatch(/skinScore|pigmentLevel|medium/);
    // A caller outside the clinical scope reads no metrics (404), see the access describe.
    expect(codeOf(await clinical('ktvB', w.k.kC))).toBe('404 NOT_FOUND');
  });
});

describe('audit of every read', () => {
  it('two reads: exactly two customer.clinical_viewed rows, ids only, never content', async () => {
    const before = await viewAudits(w.k.kB);
    const first = await view(await clinical('doctor', w.k.kB));
    const second = await view(await clinical('doctor', w.k.kB));
    const rows = await viewAudits(w.k.kB);
    expect(rows).toHaveLength(before.length + 2);
    for (const [row, got] of [
      [rows.at(-2)!, first],
      [rows.at(-1)!, second],
    ] as const) {
      expect(row).toMatchObject({ actorId: w.actors.doctor.userId, objectType: 'customer' });
      expect(row.after).toEqual({
        sections: ['profile', 'notes', 'photos', 'metrics'],
        itemIds: [
          ...got.notes.map((n) => n.id),
          ...got.photos.map((p) => p.id),
          ...got.metrics.map((m) => m.id),
        ],
      });
      expect(got.metrics.map((m) => m.id)).toEqual([ids.metricsB]);
      expect((row.after as { itemIds: string[] }).itemIds).toHaveLength(23);
    }
    const dump = await inTenant<{ text: string | null }>(sql`SELECT string_agg(a::text, ' ')
      AS "text" FROM audit_logs a`);
    expect(dump[0]!.text).not.toContain(MARK);
  });

  it('an audit failure is 500 without content, and no row', async () => {
    const before = (await viewAudits(w.k.kB)).length;
    const original = AuditWriter.prototype.record;
    const spy = vi.spyOn(AuditWriter.prototype, 'record').mockImplementation(function (
      this: AuditWriter,
      ...args: Parameters<AuditWriter['record']>
    ) {
      if (args[1].action === 'customer.clinical_viewed') throw new Error('AUDIT_DOWN');
      return original.apply(this, args);
    });
    try {
      for (const reply of [await clinical('owner', w.k.kB), await notesPage('owner', w.k.kB)]) {
        expect(reply.status).toBe(500);
        expect(reply.text).not.toContain(MARK);
      }
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(await viewAudits(w.k.kB)).toHaveLength(before);
    expect(w.logs.join('\n')).not.toContain(MARK);
  });
});

describe('GET /customers/:id/clinical/notes', () => {
  it('pages the notes by cursor; one audit row per page with the notes section only', async () => {
    const first = await view(await clinical('owner', w.k.kB));
    const unpaged = await page(await notesPage('owner', w.k.kB));
    expect(unpaged.items).toEqual(first.notes);
    expect(unpaged.nextCursor).toBe(first.notesNextCursor);
    const before = await viewAudits(w.k.kB);
    const rest = await page(await notesPage('owner', w.k.kB, cursorQuery(first.notesNextCursor!)));
    expect(rest.items.map((n) => n.body)).toEqual([5, 4, 3, 2, 1].map((n) => `CLIN-NOTE-${n}`));
    expect(rest.items.map((n) => n.id)).toEqual(newestFirst(ids.notesB).slice(20));
    expect(rest.nextCursor).toBeNull();
    const rows = await viewAudits(w.k.kB);
    expect(rows).toHaveLength(before.length + 1);
    expect(rows.at(-1)!.after).toEqual({
      sections: ['notes'],
      itemIds: rest.items.map((n) => n.id),
    });
  });

  it('a malformed cursor or an unknown query field is 400, with no audit', async () => {
    const before = await allViewAudits();
    for (const query of [
      '?cursor=x',
      `?cursor=${Buffer.from('not-a-cursor').toString('base64url')}`,
      `?cursor=${'a'.repeat(201)}`,
      '?cursor=',
      '?limit=5',
    ]) {
      const reply = await notesPage('owner', w.k.kB, query);
      expect(codeOf(reply)).toBe('400 BAD_REQUEST');
      expect(reply.headers['cache-control']).toBe('no-store');
    }
    expect(await allViewAudits()).toBe(before);
  });
});

describe('the merge lineage', () => {
  it('the kept profile, the merged profiles read-only, the merged notes; the merged id is 404', async () => {
    const [kept, merged] = [await freshCustomer(), await freshCustomer()];
    await consent(merged, 'granted');
    const profileM = await seedProfile(merged, 'M');
    const notesM = await seedNotes(merged, 'M', 2);
    await consent(kept, 'granted');
    const profileK = await seedProfile(kept, 'K');
    await inTenant(sql`UPDATE customers SET merged_into_id = ${kept}::uuid, merged_at = now()
      WHERE id = ${merged}::uuid`);
    const got = await view(await clinical('owner', kept));
    expect(got.profile).toMatchObject({
      id: profileK,
      customerId: kept,
      skinCondition: 'CLIN-SKIN-K',
    });
    expect(got.mergedProfiles).toHaveLength(1);
    expect(got.mergedProfiles[0]).toMatchObject({
      id: profileM,
      customerId: merged,
      skinCondition: 'CLIN-SKIN-M',
      allergies: 'CLIN-ALLERGY-M',
      contraindications: 'CLIN-CONTRA-M',
    });
    expect(got.notes.map((n) => [n.id, n.customerId, n.body])).toEqual(
      newestFirst(notesM).map((id, i) => [id, merged, `CLIN-NOTE-M${2 - i}`]),
    );
    expect(got.notesNextCursor).toBeNull();
    expect(codeOf(await clinical('owner', merged))).toBe('404 NOT_FOUND');
  });

  it('a kept customer without a profile answers profile null beside the merged one', async () => {
    const [kept, merged] = [await freshCustomer(), await freshCustomer()];
    await consent(merged, 'granted');
    const profileM = await seedProfile(merged, 'M2');
    await inTenant(sql`UPDATE customers SET merged_into_id = ${kept}::uuid, merged_at = now()
      WHERE id = ${merged}::uuid`);
    // The merged profile's granted consent is the newest of the lineage: in force for the kept one.
    const got = await view(await clinical('doctor', kept));
    expect(got.profile).toBeNull();
    expect(got.mergedProfiles.map((p) => p.id)).toEqual([profileM]);
    expect(got.notes).toEqual([]);
    expect(got.photos).toEqual([]);
  });
});

describe('response hygiene', () => {
  it('no-store on 200, 403, 404 and 409', async () => {
    const replies = [
      await clinical('owner', w.k.kB),
      await notesPage('owner', w.k.kB),
      await clinical('saleB', w.k.kB),
      await notesPage('viewAll', w.k.kB),
      await clinical('ktvB', w.k.kC),
      await notesPage('ownerT2', w.k.kB),
      await clinical('owner', w.k.kC),
      await notesPage('owner', w.k.kC),
    ];
    expect(replies.map((r) => r.status)).toEqual([200, 200, 403, 403, 404, 404, 409, 409]);
    for (const reply of replies) expect(reply.headers['cache-control']).toBe('no-store');
  });

  it('photo metadata names no object key and no URL', async () => {
    const reply = await clinical('owner', w.k.kB);
    const got = await view(reply);
    expect(got.photos).toHaveLength(2);
    for (const photo of got.photos)
      expect(Object.keys(photo).sort()).toEqual(
        [
          'appointmentId',
          'createdAt',
          'customerId',
          'id',
          'kind',
          'mimeType',
          'sizeBytes',
          'takenOn',
          'uploadedBy',
          'visibility',
        ].sort(),
      );
    expect(reply.text).not.toContain('tenants/');
    expect(reply.text).not.toContain('http');
    expect(reply.text).not.toContain('storage');
  });

  it('latency of 20 reads (p95 reported, not gated)', async () => {
    const times: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      const start = performance.now();
      const reply = await clinical('owner', w.k.kB);
      times.push(performance.now() - start);
      expect(reply.status).toBe(200);
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.ceil(0.95 * times.length) - 1]!;
    console.info(
      `S3-12e GET /customers/:id/clinical p95 = ${p95.toFixed(1)} ms over 20 calls (20 notes, 2 photos, 1 profile)`,
    );
    expect(p95).toBeGreaterThan(0);
  });
});
