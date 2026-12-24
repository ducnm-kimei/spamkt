// S3-12f (Q-28 (1a)+(3a); brainstorm §3.1-3.3, §3.6-3.9; US-CUS-08/09/10; permissions.md §2, §8;
// CLAUDE.md invariants 1, 2, 7, 8): PATCH /customers/:id/clinical/profile and POST
// /customers/:id/clinical/notes over real HTTP, spa_app under RLS, permissions reloaded per call.
// Four cases each (customer.view ∩ customer.clinical.note; one 404 body for out of scope, another
// tenant, malformed and merged; a note branch the note scope does not cover), 409 CONSENT_REQUIRED
// without a consent or after a withdrawal (nothing written, no audit), the profile version
// (VERSION_CONFLICT, concurrent edits), null clearing a field, one key_version per profile row
// (also after a key rotation), append-only notes, a withdrawal racing a note (the customer row
// lock), an audit failure rolling back, no-store, and write answers never echoing clinical text.
import { setTimeout as delay } from 'node:timers/promises';
import {
  type CustomerClinical,
  clinicalNoteWriteSchema,
  clinicalProfileWriteSchema,
  customerClinicalSchema,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { readKeyVersion } from '../../src/platform/crypto/envelope.js';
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
const MARK = 'CLINW-';
type Reply = { status: number; text: string; headers: Record<string, unknown> };

const patch = (key: Key, id: string, body: unknown) =>
  request(w, key, 'PATCH', `/customers/${id}/clinical/profile`, body);
const addNote = (key: Key, id: string, body: unknown) =>
  request(w, key, 'POST', `/customers/${id}/clinical/notes`, body);
const noteBody = (over: Record<string, unknown> = {}) => ({
  kind: 'doctor_note',
  body: `${MARK}NOTE`,
  branchId: w.B,
  ...over,
});
const inTenant = async <T extends Record<string, unknown>>(query: SQL) =>
  (await withTenant(w.ta, (tx) => tx.execute<T>(query))).rows;

type ProfileDbRow = {
  id: string;
  version: number;
  keyVersion: number;
  updatedBy: string;
  at: number;
  skin: Buffer | null;
  allergies: Buffer | null;
  contra: Buffer | null;
};
const profileRow = async (customerId: string) =>
  (
    await inTenant<ProfileDbRow>(sql`SELECT id::text AS "id", version, key_version AS "keyVersion",
      updated_by::text AS "updatedBy", extract(epoch FROM updated_at)::float8 AS "at",
      skin_condition_enc AS "skin", allergies_enc AS "allergies",
      contraindications_enc AS "contra"
    FROM customer_clinical_profiles WHERE customer_id = ${customerId}::uuid`)
  )[0];
const notesOf = (customerId: string) =>
  inTenant<{ id: string; author: string; branchId: string; kind: string; body: Buffer }>(sql`SELECT
      id::text AS "id", author_user_id::text AS "author", branch_id::text AS "branchId", kind,
      body_enc AS "body"
    FROM customer_clinical_notes WHERE customer_id = ${customerId}::uuid ORDER BY created_at, id`);
const changedAudits = (customerId: string) =>
  inTenant<{ actorId: string; objectType: string; after: Record<string, unknown> }>(sql`SELECT
      actor_id AS "actorId", object_type AS "objectType", after FROM audit_logs
    WHERE action = 'customer.clinical_changed' AND object_id = ${customerId}::uuid
    ORDER BY created_at, id`);
const allChanged = async () =>
  (
    await inTenant<{ n: number }>(sql`SELECT count(*)::int AS n FROM audit_logs
      WHERE action = 'customer.clinical_changed'`)
  )[0]!.n;
const clinicalRows = async () =>
  (
    await inTenant<{ n: number }>(sql`SELECT (SELECT count(*) FROM customer_clinical_notes)
      + (SELECT count(*) FROM customer_clinical_profiles)
      + (SELECT count(*) FROM customer_clinical_visibility) AS n`)
  )[0]!.n;
const visibilityOf = async (itemId: string) =>
  (
    await inTenant<{ visibility: string; customerId: string; updatedBy: string }>(sql`SELECT
        visibility, customer_id::text AS "customerId", updated_by::text AS "updatedBy"
      FROM customer_clinical_visibility WHERE item_kind = 'note' AND item_id = ${itemId}::uuid`)
  )[0];

async function freshCustomer() {
  const id = uuidv7();
  await inTenant(sql`INSERT INTO customers (id, tenant_id, source, full_name)
    VALUES (${id}::uuid, ${w.ta}::uuid, 'manual', 'Khach ghi da lieu')`);
  return id;
}
const consent = (customerId: string, status: 'granted' | 'withdrawn') =>
  inTenant(sql`INSERT INTO consents (id, tenant_id, customer_id, branch_id, kind, status,
      text_version, method, recorded_by) VALUES (${uuidv7()}::uuid, ${w.ta}::uuid,
      ${customerId}::uuid, ${w.B}::uuid, 'clinical_data', ${status}, 'v1', 'staff_attested',
      ${w.actors.owner.userId}::uuid)`);
async function consented() {
  const id = await freshCustomer();
  await consent(id, 'granted');
  return id;
}

function profileOk(reply: Reply) {
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  expect(reply.text).not.toContain(MARK);
  const body = json(reply.text);
  expect(Object.keys(body).sort()).toEqual(['id', 'updatedAt', 'version']);
  return clinicalProfileWriteSchema.parse(body);
}
function noteOk(reply: Reply) {
  expect(reply.status, reply.text).toBe(201);
  expect(reply.headers['cache-control']).toBe('no-store');
  expect(reply.text).not.toContain(MARK);
  const body = json(reply.text);
  expect(Object.keys(body).sort()).toEqual(['createdAt', 'id']);
  return clinicalNoteWriteSchema.parse(body);
}
async function clinicalOf(id: string): Promise<CustomerClinical> {
  const reply = await request(w, 'owner', 'GET', `/customers/${id}/clinical`);
  expect(reply.status, reply.text).toBe(200);
  return customerClinicalSchema.parse(json(reply.text));
}
async function open(binding: string, envelope: Buffer) {
  const plain = await withTenant(w.ta, (tx) => crypto.decrypt(tx, w.ta, binding, envelope));
  return plain.reveal().toString('utf8');
}

beforeAll(async () => {
  w = await buildProfileWorld('clinical-write');
  crypto = w.server.app.get(CryptoService);
  await consent(w.k.kB, 'granted');
}, 120_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('PATCH /customers/:id/clinical/profile access', () => {
  it('customer.view ∩ customer.clinical.note in scope: 200 for doctor, owner, mgrB, ktvB on kB', async () => {
    let version = 0;
    for (const key of ['doctor', 'owner', 'mgrB', 'ktvB'] as const) {
      const got = profileOk(await patch(key, w.k.kB, { version, allergies: `${MARK}A-${key}` }));
      expect(got.version).toBe(version + 1);
      version = got.version;
      expect((await profileRow(w.k.kB))?.updatedBy).toBe(w.actors[key].userId);
    }
    expect((await clinicalOf(w.k.kB)).profile?.allergies).toBe(`${MARK}A-ktvB`);
  });

  it('403 without customer.clinical.note or customer.view; nothing written', async () => {
    const [rows, audits] = [await clinicalRows(), await allChanged()];
    for (const [key, id] of [
      ['saleB', w.k.kB],
      ['saleB', w.k.kSale],
      ['viewAll', w.k.kB],
      ['chatOnly', w.k.kB],
    ] as const)
      expect(codeOf(await patch(key, id, { version: 0, allergies: 'x' }))).toBe(
        '403 PERMISSION_DENIED',
      );
    expect([await clinicalRows(), await allChanged()]).toEqual([rows, audits]);
  });

  it('one 404 body: out of scope, another tenant, malformed and merged; nothing written', async () => {
    const [rows, audits] = [await clinicalRows(), await allChanged()];
    const body = { version: 0, allergies: 'x' };
    const misses = [
      await patch('ktvB', w.k.kC, body),
      await patch('ownerT2', w.k.kB, body),
      await patch('owner', w.k.kForeign, body),
      await patch('owner', 'not-a-uuid', body),
      await patch('owner', w.k.kMerged, body),
    ];
    for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
    const first = problemOf(misses[0]!.text);
    for (const reply of misses) expect(problemOf(reply.text)).toEqual(first);
    expect([await clinicalRows(), await allChanged()]).toEqual([rows, audits]);
  });
});

describe('POST /customers/:id/clinical/notes access', () => {
  it('201 for doctor, owner, mgrB, ktvB on kB at branch B', async () => {
    const before = (await notesOf(w.k.kB)).length;
    for (const key of ['doctor', 'owner', 'mgrB', 'ktvB'] as const)
      noteOk(await addNote(key, w.k.kB, noteBody()));
    expect(await notesOf(w.k.kB)).toHaveLength(before + 4);
  });

  it('403 without customer.clinical.note or customer.view; nothing written', async () => {
    const [rows, audits] = [await clinicalRows(), await allChanged()];
    for (const [key, id] of [
      ['saleB', w.k.kB],
      ['saleB', w.k.kSale],
      ['viewAll', w.k.kB],
    ] as const)
      expect(codeOf(await addNote(key, id, noteBody()))).toBe('403 PERMISSION_DENIED');
    expect([await clinicalRows(), await allChanged()]).toEqual([rows, audits]);
  });

  it('one 404 body: out of scope, another tenant, merged, malformed, an uncovered branch', async () => {
    const [rows, audits] = [await clinicalRows(), await allChanged()];
    const misses = [
      await addNote('ktvB', w.k.kC, noteBody()),
      await addNote('ownerT2', w.k.kB, noteBody()),
      await addNote('owner', w.k.kMerged, noteBody()),
      await addNote('owner', 'not-a-uuid', noteBody()),
      // S15-06a: mgrB holds customer.clinical.note at all, so branch C is covered for it.
      await addNote('ktvB', w.k.kB, noteBody({ branchId: w.C })),
      await addNote('owner', w.k.kB, noteBody({ branchId: uuidv7() })),
    ];
    for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
    const first = problemOf(misses[0]!.text);
    for (const reply of misses) expect(problemOf(reply.text)).toEqual(first);
    expect([await clinicalRows(), await allChanged()]).toEqual([rows, audits]);
  });
});

describe('consent', () => {
  it('409 CONSENT_REQUIRED without a consent and after a withdrawal; nothing written', async () => {
    const withdrawnId = await consented();
    await consent(withdrawnId, 'withdrawn');
    const [rows, audits] = [await clinicalRows(), await allChanged()];
    for (const id of [w.k.kC, withdrawnId]) {
      expect(codeOf(await patch('owner', id, { version: 0, allergies: 'x' }))).toBe(
        '409 CONSENT_REQUIRED',
      );
      expect(codeOf(await addNote('owner', id, noteBody()))).toBe('409 CONSENT_REQUIRED');
    }
    expect([await clinicalRows(), await allChanged()]).toEqual([rows, audits]);
  });
});

describe('the profile version', () => {
  it('creates at version 0, conflicts on a stale version, updates at the current one', async () => {
    const id = await consented();
    const created = profileOk(
      await patch('mgrB', id, {
        version: 0,
        contraindications: `${MARK}C`,
        skinCondition: `${MARK}S`,
      }),
    );
    expect(created.version).toBe(1);
    const row1 = (await profileRow(id))!;
    expect(row1).toMatchObject({ id: created.id, version: 1, updatedBy: w.actors.mgrB.userId });
    expect(codeOf(await patch('doctor', id, { version: 0, allergies: 'x' }))).toBe(
      '409 VERSION_CONFLICT',
    );
    expect(codeOf(await patch('doctor', id, { version: 2, allergies: 'x' }))).toBe(
      '409 VERSION_CONFLICT',
    );
    const updated = profileOk(await patch('doctor', id, { version: 1, allergies: `${MARK}A` }));
    expect(updated).toMatchObject({ id: created.id, version: 2 });
    const row2 = (await profileRow(id))!;
    expect(row2).toMatchObject({ version: 2, updatedBy: w.actors.doctor.userId });
    expect(row2.at).toBeGreaterThan(row1.at);
    expect(Date.parse(updated.updatedAt)).toBeGreaterThanOrEqual(Date.parse(created.updatedAt));
    const audits = await changedAudits(id);
    expect(audits.map((a) => a.after)).toEqual([
      {
        section: 'profile',
        action: 'created',
        itemId: created.id,
        fields: ['skin_condition', 'contraindications'],
      },
      { section: 'profile', action: 'updated', itemId: created.id, fields: ['allergies'] },
    ]);
    for (const a of audits)
      expect(a).toMatchObject({ actorId: expect.any(String), objectType: 'customer' });
    expect(audits.map((a) => a.actorId)).toEqual([w.actors.mgrB.userId, w.actors.doctor.userId]);
    expect(JSON.stringify(audits)).not.toContain(MARK);
  });

  it('two concurrent creates at version 0: one 200, one 409 VERSION_CONFLICT', async () => {
    const id = await consented();
    const replies = await Promise.all([
      patch('owner', id, { version: 0, allergies: `${MARK}1` }),
      patch('doctor', id, { version: 0, allergies: `${MARK}2` }),
    ]);
    expect(replies.map((r) => codeOf(r)).sort()).toEqual(['200', '409 VERSION_CONFLICT']);
    expect((await profileRow(id))?.version).toBe(1);
    expect(await changedAudits(id)).toHaveLength(1);
  });

  it('two concurrent edits at the same version: one 200, one 409 VERSION_CONFLICT', async () => {
    const id = await consented();
    profileOk(await patch('owner', id, { version: 0, allergies: `${MARK}0` }));
    const replies = await Promise.all([
      patch('owner', id, { version: 1, allergies: `${MARK}1` }),
      patch('doctor', id, { version: 1, skinCondition: `${MARK}2` }),
    ]);
    expect(replies.map((r) => codeOf(r)).sort()).toEqual(['200', '409 VERSION_CONFLICT']);
    expect((await profileRow(id))?.version).toBe(2);
    expect(await changedAudits(id)).toHaveLength(2);
  });

  it('null clears one field and keeps the others', async () => {
    const id = await consented();
    profileOk(
      await patch('owner', id, {
        version: 0,
        skinCondition: `${MARK}S`,
        allergies: `${MARK}A`,
        contraindications: `${MARK}C`,
      }),
    );
    const before = (await profileRow(id))!;
    profileOk(await patch('owner', id, { version: 1, allergies: null }));
    const after = (await profileRow(id))!;
    expect(after.allergies).toBeNull();
    expect(after.keyVersion).toBe(before.keyVersion);
    expect((await clinicalOf(id)).profile).toMatchObject({
      version: 2,
      skinCondition: `${MARK}S`,
      allergies: null,
      contraindications: `${MARK}C`,
    });
    expect((await changedAudits(id)).at(-1)!.after).toMatchObject({ fields: ['allergies'] });
  });

  it('trims the text and stores 4000 code points', async () => {
    const id = await consented();
    const long = '😀'.repeat(4000);
    profileOk(
      await patch('owner', id, { version: 0, skinCondition: `  ${MARK}T  `, allergies: long }),
    );
    const got = (await clinicalOf(id)).profile!;
    expect(got.skinCondition).toBe(`${MARK}T`);
    expect(got.allergies).toBe(long);
  });

  it('400 for an invalid body; nothing written', async () => {
    const id = await consented();
    const [rows, audits] = [await clinicalRows(), await allChanged()];
    for (const body of [
      {},
      { version: 0 },
      { allergies: 'x' },
      { version: -1, allergies: 'x' },
      { version: 1.5, allergies: 'x' },
      { version: '0', allergies: 'x' },
      { version: 0, allergies: '' },
      { version: 0, allergies: '   ' },
      { version: 0, allergies: 'a'.repeat(4001) },
      { version: 0, allergies: 'a\u0000b' },
      { version: 0, allergies: 'a\ud800b' },
      { version: 0, allergies: 5 },
      { version: 0, allergies: 'x', notes: 'x' },
      { version: 0, skin_condition: 'x' },
    ]) {
      const reply = await patch('owner', id, body);
      expect(codeOf(reply), JSON.stringify(body)).toBe('400 BAD_REQUEST');
      expect(reply.headers['cache-control']).toBe('no-store');
    }
    expect([await clinicalRows(), await allChanged()]).toEqual([rows, audits]);
  });
});

describe('encryption', () => {
  it('sealed columns, one key_version per row, all fields resealed after a key rotation', async () => {
    const id = await consented();
    const text = { skinCondition: `${MARK}SKIN`, allergies: `${MARK}ALL`, contra: `${MARK}CON` };
    profileOk(
      await patch('owner', id, {
        version: 0,
        skinCondition: text.skinCondition,
        allergies: text.allergies,
        contraindications: text.contra,
      }),
    );
    const row = (await profileRow(id))!;
    for (const [column, plain] of [
      [row.skin, text.skinCondition],
      [row.allergies, text.allergies],
      [row.contra, text.contra],
    ] as const) {
      expect(column).not.toBeNull();
      expect(column!.includes(Buffer.from(plain, 'utf8'))).toBe(false);
      expect(readKeyVersion(column!)).toBe(row.keyVersion);
    }
    const rotated = await withTenant(w.ta, (tx) => crypto.rotate(tx, w.ta));
    expect(rotated).toBeGreaterThan(row.keyVersion);
    profileOk(await patch('owner', id, { version: 1, allergies: `${MARK}ALL2` }));
    const after = (await profileRow(id))!;
    expect(after.keyVersion).toBe(rotated);
    for (const column of [after.skin, after.allergies, after.contra])
      expect(readKeyVersion(column!)).toBe(rotated);
    expect(
      await open(`customer_clinical_profiles.skin_condition_enc:${after.id}`, after.skin!),
    ).toBe(text.skinCondition);
    expect(
      await open(`customer_clinical_profiles.contraindications_enc:${after.id}`, after.contra!),
    ).toBe(text.contra);
    expect((await clinicalOf(id)).profile).toMatchObject({
      skinCondition: text.skinCondition,
      allergies: `${MARK}ALL2`,
      contraindications: text.contra,
    });
  });
});

describe('notes', () => {
  it('append-only: one new row per call, author the caller, branch from the body, read back', async () => {
    const id = await consented();
    const first = noteOk(await addNote('doctor', id, noteBody({ body: `  ${MARK}N1 ` })));
    const second = noteOk(
      await addNote('mgrB', id, noteBody({ kind: 'session_note', body: `${MARK}N2` })),
    );
    expect(second.id).not.toBe(first.id);
    const rows = await notesOf(id);
    expect(rows.map((r) => [r.id, r.author, r.branchId, r.kind])).toEqual([
      [first.id, w.actors.doctor.userId, w.B, 'doctor_note'],
      [second.id, w.actors.mgrB.userId, w.B, 'session_note'],
    ]);
    for (const r of rows) expect(r.body.includes(Buffer.from(MARK, 'utf8'))).toBe(false);
    expect(await open(`customer_clinical_notes.body_enc:${first.id}`, rows[0]!.body)).toBe(
      `${MARK}N1`,
    );
    const got = await clinicalOf(id);
    expect(got.notes.map((n) => [n.id, n.body])).toEqual([
      [second.id, `${MARK}N2`],
      [first.id, `${MARK}N1`],
    ]);
    expect((await changedAudits(id)).map((a) => a.after)).toEqual([
      { section: 'note', action: 'created', itemId: first.id },
      { section: 'note', action: 'created', itemId: second.id },
    ]);
    // A note at a branch the doctor's chain-wide scope covers.
    noteOk(await addNote('doctor', id, noteBody({ branchId: w.C })));
    expect((await notesOf(id)).at(-1)!.branchId).toBe(w.C);
  });

  it('400 for an invalid body; nothing written', async () => {
    const id = await consented();
    const [rows, audits] = [await clinicalRows(), await allChanged()];
    for (const body of [
      noteBody({ body: 'a'.repeat(4001) }),
      noteBody({ body: '' }),
      noteBody({ body: '   ' }),
      noteBody({ kind: 'photo_note' }),
      noteBody({ extra: 1 }),
      noteBody({ branchId: 'not-a-uuid' }),
      { kind: 'doctor_note', body: 'x' },
      { kind: 'doctor_note', branchId: w.B },
      {},
    ]) {
      const reply = await addNote('owner', id, body);
      expect(codeOf(reply), JSON.stringify(body).slice(0, 80)).toBe('400 BAD_REQUEST');
      expect(reply.headers['cache-control']).toBe('no-store');
    }
    expect([await clinicalRows(), await allChanged()]).toEqual([rows, audits]);
  });
});

// S13-03b (A3): a new note gets its visibility row from the tenant's owner switch
// (portal_settings.clinical_default_notes_visible); no settings row means internal.
describe('default visibility of a new note', () => {
  it('no settings row, then the switch true, then false: internal, customer, internal', async () => {
    const author = w.actors.doctor.userId;
    const noteVisibility = async () => {
      const id = await consented();
      const made = noteOk(await addNote('doctor', id, noteBody()));
      const row = await visibilityOf(made.id);
      expect(row?.customerId).toBe(id);
      expect(row?.updatedBy).toBe(author);
      expect(clinicalOfNote(await clinicalOf(id), made.id)).toBe(row?.visibility);
      return row?.visibility;
    };
    expect(await noteVisibility()).toBe('internal');
    await inTenant(sql`INSERT INTO portal_settings (tenant_id, display_name, enabled, updated_by,
        clinical_default_notes_visible)
      VALUES (${w.ta}::uuid, 'Spa', false, ${w.actors.owner.userId}::uuid, true)`);
    expect(await noteVisibility()).toBe('customer');
    await inTenant(sql`UPDATE portal_settings SET clinical_default_notes_visible = false
      WHERE tenant_id = ${w.ta}::uuid`);
    expect(await noteVisibility()).toBe('internal');
  });
});
const clinicalOfNote = (got: CustomerClinical, noteId: string) =>
  got.notes.find((n) => n.id === noteId)?.visibility;

// Staff cannot record the customer's own consent kinds or methods through the staff route.
describe('staff consent recording stays clinical_data / staff_attested', () => {
  it('extra kind or method fields are 400; a recorded row is clinical_data, staff_attested, by the caller', async () => {
    const reply = await request(w, 'owner', 'PATCH', '/tenant', { consentTextVersion: 'v1' });
    expect(reply.status, reply.text).toBe(200);
    const id = await freshCustomer();
    const count = async () =>
      (
        await inTenant<{ n: number }>(sql`SELECT count(*)::int AS n FROM consents
          WHERE customer_id = ${id}::uuid`)
      )[0]!.n;
    for (const extra of [
      { kind: 'portal_clinical_view' },
      { kind: 'clinical_data' },
      { method: 'customer_app' },
      { method: 'staff_attested' },
    ])
      expect(
        codeOf(
          await request(w, 'owner', 'POST', `/customers/${id}/consents`, {
            status: 'granted',
            branchId: w.B,
            ...extra,
          }),
        ),
        JSON.stringify(extra),
      ).toBe('400 BAD_REQUEST');
    expect(await count()).toBe(0);
    const ok = await request(w, 'doctor', 'POST', `/customers/${id}/consents`, {
      status: 'granted',
      branchId: w.B,
    });
    expect(ok.status, ok.text).toBe(201);
    const rows = await inTenant<{ kind: string; method: string; by: string }>(sql`SELECT kind,
        method, recorded_by::text AS "by" FROM consents WHERE customer_id = ${id}::uuid`);
    expect(rows).toEqual([
      { kind: 'clinical_data', method: 'staff_attested', by: w.actors.doctor.userId },
    ]);
  });
});

describe('a withdrawal racing a note', () => {
  it('a note waiting on the customer row lock answers 409 CONSENT_REQUIRED after the withdrawal commits', async () => {
    const id = await consented();
    const before = (await notesOf(id)).length;
    let release!: () => void;
    let holding!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = new Promise<void>((resolve) => {
      holding = resolve;
    });
    const blocker = withTenant(w.ta, async (tx) => {
      await tx.execute(sql`SELECT id FROM customers WHERE id = ${id}::uuid FOR UPDATE`);
      await tx.execute(sql`INSERT INTO consents (id, tenant_id, customer_id, branch_id, kind,
          status, text_version, method, recorded_by) VALUES (${uuidv7()}::uuid, ${w.ta}::uuid,
          ${id}::uuid, ${w.B}::uuid, 'clinical_data', 'withdrawn', 'v1', 'staff_attested',
          ${w.actors.owner.userId}::uuid)`);
      holding();
      await released;
    });
    await held;
    let finished = false;
    const pending = addNote('doctor', id, noteBody()).finally(() => {
      finished = true;
    });
    try {
      await delay(300);
      expect(finished).toBe(false);
    } finally {
      release();
      await blocker;
    }
    expect(codeOf(await pending)).toBe('409 CONSENT_REQUIRED');
    expect(await notesOf(id)).toHaveLength(before);
    expect(await changedAudits(id)).toHaveLength(0);
  });
});

describe('response hygiene', () => {
  it('an audit failure is 500 without content, and no row', async () => {
    const id = await consented();
    const [rows, audits] = [await clinicalRows(), await allChanged()];
    const original = AuditWriter.prototype.record;
    const spy = vi.spyOn(AuditWriter.prototype, 'record').mockImplementation(function (
      this: AuditWriter,
      ...args: Parameters<AuditWriter['record']>
    ) {
      if (args[1].action === 'customer.clinical_changed') throw new Error('AUDIT_DOWN');
      return original.apply(this, args);
    });
    try {
      for (const reply of [
        await patch('owner', id, { version: 0, allergies: `${MARK}FAIL` }),
        await addNote('owner', id, noteBody({ body: `${MARK}FAIL` })),
      ]) {
        expect(reply.status).toBe(500);
        expect(reply.text).not.toContain(MARK);
      }
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect([await clinicalRows(), await allChanged()]).toEqual([rows, audits]);
    expect(w.logs.join('\n')).not.toContain(MARK);
  });

  it('no-store on 200, 201, 403, 404 and 409', async () => {
    const id = await consented();
    const replies = [
      await patch('owner', id, { version: 0, allergies: 'x' }),
      await addNote('owner', id, noteBody()),
      await patch('saleB', id, { version: 0, allergies: 'x' }),
      await addNote('saleB', id, noteBody()),
      await patch('ktvB', w.k.kC, { version: 0, allergies: 'x' }),
      await addNote('ownerT2', id, noteBody()),
      await patch('owner', w.k.kC, { version: 0, allergies: 'x' }),
      await addNote('owner', w.k.kC, noteBody()),
    ];
    expect(replies.map((r) => r.status)).toEqual([200, 201, 403, 403, 404, 404, 409, 409]);
    for (const reply of replies) expect(reply.headers['cache-control']).toBe('no-store');
  });
});
