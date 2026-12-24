// S13-03b (A3; brainstorm §3.x): PUT /customers/:id/clinical/sessions/:appointmentId/metrics over real
// HTTP, spa_app under RLS, permissions reloaded per call. Four cases (customer.view ∩
// customer.clinical.note; one 404 body for out of scope, another tenant, malformed, merged and a
// foreign/malformed appointment; a merged child's appointment is the kept customer's), 409
// CONSENT_REQUIRED (nothing written), 409 SESSION_NOT_STARTED before check-in, the optimistic version
// (VERSION_CONFLICT, a concurrent first save, a row of a merged-away customer updated in place),
// 400 on every out-of-range or unknown field, the row sealed (AAD = binding, no plaintext column),
// audit rows with ids only, an audit failure rolling back, no-store, answers without values.
import { clinicalMetricsWriteSchema, customerClinicalSchema } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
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
let service: string;
let slot = 0;
type Reply = { status: number; text: string; headers: Record<string, unknown> };

const put = (key: Key, id: string, appointment: string, body: unknown) =>
  request(w, key, 'PUT', `/customers/${id}/clinical/sessions/${appointment}/metrics`, body);
const value = (over: Record<string, unknown> = {}) => ({
  version: 0,
  skinScore: 80,
  pigmentLevel: 'low',
  ...over,
});
const inTenant = async <T extends Record<string, unknown>>(query: SQL) =>
  (await withTenant(w.ta, (tx) => tx.execute<T>(query))).rows;

/** An appointment of `customerId` at branch B in `status`, in its own day slot. */
async function appointment(customerId: string, status = 'completed') {
  const id = uuidv7();
  const day = `${(slot += 1)} days`;
  await inTenant(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
      performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
    VALUES (${id}::uuid, ${w.ta}::uuid, ${customerId}::uuid, ${w.B}::uuid, ${service}::uuid,
      ${w.actors.doctor.userId}::uuid, now() + ${day}::interval,
      now() + ${day}::interval + interval '30 minutes',
      now() + ${day}::interval + interval '30 minutes', ${status}, 'staff',
      ${w.actors.owner.userId}::uuid)`);
  return id;
}
async function freshCustomer() {
  const id = uuidv7();
  await inTenant(sql`INSERT INTO customers (id, tenant_id, source, full_name)
    VALUES (${id}::uuid, ${w.ta}::uuid, 'manual', 'Khach chi so')`);
  return id;
}
const consent = (customerId: string, status: 'granted' | 'withdrawn') =>
  inTenant(sql`INSERT INTO consents (id, tenant_id, customer_id, branch_id, kind, status,
      text_version, method, recorded_by) VALUES (${uuidv7()}::uuid, ${w.ta}::uuid,
      ${customerId}::uuid, ${w.B}::uuid, 'clinical_data', ${status}, 'v1', 'staff_attested',
      ${w.actors.owner.userId}::uuid)`);
type MetricsDb = {
  id: string;
  customerId: string;
  version: number;
  keyVersion: number;
  enc: Buffer;
};
const rowsOf = (appointmentId: string) =>
  inTenant<MetricsDb>(sql`SELECT id::text AS "id", customer_id::text AS "customerId", version,
      key_version AS "keyVersion", metrics_enc AS "enc"
    FROM customer_clinical_session_metrics WHERE appointment_id = ${appointmentId}::uuid`);
const metricsCount = async () =>
  (
    await inTenant<{ n: number }>(sql`SELECT count(*)::int AS n
      FROM customer_clinical_session_metrics`)
  )[0]!.n;
const savedAudits = (customerId?: string) =>
  inTenant<{ after: Record<string, unknown> }>(sql`SELECT after FROM audit_logs
    WHERE action = 'customer.clinical_metrics_saved'
      AND (${customerId ?? null}::uuid IS NULL OR object_id = ${customerId ?? null}::uuid)
    ORDER BY created_at, id`);

function saved(reply: Reply) {
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  const body = json(reply.text);
  expect(Object.keys(body).sort()).toEqual(['id', 'updatedAt', 'version']);
  return clinicalMetricsWriteSchema.parse(body);
}
async function opened(row: MetricsDb) {
  const binding = `customer_clinical_session_metrics.metrics_enc:${row.id}`;
  const plain = await withTenant(w.ta, (tx) => crypto.decrypt(tx, w.ta, binding, row.enc));
  return JSON.parse(plain.reveal().toString('utf8')) as unknown;
}

beforeAll(async () => {
  w = await buildProfileWorld('clinical-metrics');
  crypto = w.server.app.get(CryptoService);
  service = uuidv7();
  await inTenant(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
    VALUES (${service}::uuid, ${w.ta}::uuid, 'Treatment', 30, 0)`);
  await inTenant(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
    VALUES (${w.ta}::uuid, ${w.B}::uuid, ${service}::uuid)`);
  await consent(w.k.kB, 'granted');
}, 120_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('PUT …/sessions/:appointmentId/metrics access', () => {
  it('200 for doctor, owner, mgrB, ktvB on a completed appointment of kB', async () => {
    for (const key of ['doctor', 'owner', 'mgrB', 'ktvB'] as const) {
      const appt = await appointment(w.k.kB);
      expect(saved(await put(key, w.k.kB, appt, value())).version).toBe(1);
      const [row] = await rowsOf(appt);
      expect(row?.customerId).toBe(w.k.kB);
    }
  });

  it('403 without customer.clinical.note or customer.view; nothing written', async () => {
    const appt = await appointment(w.k.kB);
    const [rows, audits] = [await metricsCount(), (await savedAudits()).length];
    for (const [key, id] of [
      ['saleB', w.k.kB],
      ['viewAll', w.k.kB],
      ['chatOnly', w.k.kB],
    ] as const)
      expect(codeOf(await put(key, id, appt, value()))).toBe('403 PERMISSION_DENIED');
    expect([await metricsCount(), (await savedAudits()).length]).toEqual([rows, audits]);
  });

  it('one 404 body: out of scope, another tenant, malformed, merged, a foreign appointment', async () => {
    const [mine, other] = [await appointment(w.k.kB), await appointment(w.k.kC)];
    const [rows, audits] = [await metricsCount(), (await savedAudits()).length];
    const misses = [
      await put('ktvB', w.k.kC, other, value()),
      await put('ownerT2', w.k.kB, mine, value()),
      await put('owner', w.k.kForeign, mine, value()),
      await put('owner', 'not-a-uuid', mine, value()),
      await put('owner', w.k.kMerged, mine, value()),
      await put('owner', w.k.kB, uuidv7(), value()),
      await put('owner', w.k.kB, 'not-a-uuid', value()),
      await put('owner', w.k.kB, other, value()), // another customer's appointment
    ];
    for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
    const first = problemOf(misses[0]!.text);
    for (const reply of misses) expect(problemOf(reply.text)).toEqual(first);
    expect([await metricsCount(), (await savedAudits()).length]).toEqual([rows, audits]);
  });

  it("a merged child's appointment is the kept customer's: 200", async () => {
    const appt = await appointment(w.k.kMerged);
    saved(await put('owner', w.k.kB, appt, value()));
    expect((await rowsOf(appt))[0]?.customerId).toBe(w.k.kB);
  });
});

describe('consent and session status', () => {
  it('409 CONSENT_REQUIRED without a consent and after a withdrawal; nothing written', async () => {
    const withdrawn = await freshCustomer();
    await consent(withdrawn, 'granted');
    await consent(withdrawn, 'withdrawn');
    const none = await freshCustomer();
    const [rows, audits] = [await metricsCount(), (await savedAudits()).length];
    for (const id of [none, withdrawn])
      expect(codeOf(await put('owner', id, await appointment(id), value()))).toBe(
        '409 CONSENT_REQUIRED',
      );
    expect([await metricsCount(), (await savedAudits()).length]).toEqual([rows, audits]);
  });

  it('409 SESSION_NOT_STARTED before check-in, cancelled, rejected or no-show; 200 after', async () => {
    const rows = await metricsCount();
    for (const status of ['pending', 'confirmed', 'cancelled', 'rejected', 'no_show'])
      expect(codeOf(await put('owner', w.k.kB, await appointment(w.k.kB, status), value()))).toBe(
        '409 SESSION_NOT_STARTED',
      );
    expect(await metricsCount()).toBe(rows);
    for (const status of ['checked_in', 'in_progress', 'completed'])
      saved(await put('owner', w.k.kB, await appointment(w.k.kB, status), value()));
  });
});

describe('the version', () => {
  it('0 creates (version 1); a repeat of 0 or a stale one is VERSION_CONFLICT', async () => {
    const appt = await appointment(w.k.kB);
    const first = saved(await put('owner', w.k.kB, appt, value()));
    expect(first.version).toBe(1);
    expect(codeOf(await put('owner', w.k.kB, appt, value()))).toBe('409 VERSION_CONFLICT');
    const second = saved(await put('doctor', w.k.kB, appt, value({ version: 1, skinScore: 55 })));
    expect([second.id, second.version]).toEqual([first.id, 2]);
    expect(codeOf(await put('owner', w.k.kB, appt, value({ version: 1 })))).toBe(
      '409 VERSION_CONFLICT',
    );
    expect(await rowsOf(appt)).toHaveLength(1);
    expect(await opened((await rowsOf(appt))[0]!)).toEqual({
      skinScore: 55,
      pigmentLevel: 'low',
    });
  });

  it('a concurrent pair of first saves: one 200, one 409', async () => {
    const appt = await appointment(w.k.kB);
    const replies = await Promise.all([
      put('owner', w.k.kB, appt, value()),
      put('doctor', w.k.kB, appt, value({ skinScore: 10 })),
    ]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await rowsOf(appt)).toHaveLength(1);
  });

  it('a row of a merged-away customer is updated in place through the kept consent', async () => {
    const [child, kept] = [await freshCustomer(), await freshCustomer()];
    await consent(child, 'granted');
    const appt = await appointment(child);
    const made = saved(await put('owner', child, appt, value()));
    await inTenant(sql`UPDATE customers SET merged_into_id = ${kept}::uuid, merged_at = now()
      WHERE id = ${child}::uuid`);
    const again = saved(await put('owner', kept, appt, value({ version: 1, skinScore: 42 })));
    expect([again.id, again.version]).toEqual([made.id, 2]);
    const rows = await rowsOf(appt);
    expect(rows).toHaveLength(1);
    expect([rows[0]?.customerId, rows[0]?.version]).toEqual([child, 2]);
    const read = await request(w, 'owner', 'GET', `/customers/${kept}/clinical`);
    const got = customerClinicalSchema.parse(json(read.text));
    expect(got.metrics.map((m) => [m.id, m.customerId, m.skinScore])).toEqual([
      [made.id, child, 42],
    ]);
    await consent(kept, 'withdrawn');
    expect(codeOf(await put('owner', kept, appt, value({ version: 2 })))).toBe(
      '409 CONSENT_REQUIRED',
    );
    expect((await rowsOf(appt))[0]?.version).toBe(2);
  });
});

describe('the body', () => {
  it('400 for an out-of-range, mistyped, unknown or missing field; nothing written', async () => {
    const appt = await appointment(w.k.kB);
    const rows = await metricsCount();
    const bad = [
      value({ skinScore: 101 }),
      value({ skinScore: -1 }),
      value({ skinScore: 7.5 }),
      value({ skinScore: '80' }),
      value({ pigmentLevel: 'none' }),
      value({ extra: 1 }),
      { skinScore: 80, pigmentLevel: 'low' },
      value({ version: -1 }),
    ];
    for (const body of bad)
      expect(codeOf(await put('owner', w.k.kB, appt, body))).toBe('400 BAD_REQUEST');
    expect(await metricsCount()).toBe(rows);
  });
});

describe('storage and audit', () => {
  it('the row is sealed (AAD = binding), no plaintext column; the audit carries ids only', async () => {
    const appt = await appointment(w.k.kB);
    const made = saved(
      await put('owner', w.k.kB, appt, value({ skinScore: 77, pigmentLevel: 'high' })),
    );
    const row = (await rowsOf(appt))[0]!;
    expect(await opened(row)).toEqual({ skinScore: 77, pigmentLevel: 'high' });
    expect(row.enc.includes(Buffer.from('skinScore'))).toBe(false);
    const columns = await inTenant<{ name: string }>(sql`SELECT column_name AS "name"
      FROM information_schema.columns WHERE table_name = 'customer_clinical_session_metrics'`);
    expect(columns.filter((c) => /skin|pigment|score/.test(c.name))).toEqual([]);
    const audits = (await savedAudits(w.k.kB)).filter((a) => a.after.appointmentId === appt);
    expect(audits.map((a) => a.after)).toEqual([
      { appointmentId: appt, metricsId: made.id, action: 'created' },
    ]);
    for (const table of ['audit_logs', 'outbox_events']) {
      const leaked = await inTenant<{ n: number }>(sql`SELECT count(*)::int AS n
        FROM ${sql.raw(table)} t WHERE row_to_json(t)::text ~ 'skinScore|pigmentLevel'`);
      expect(leaked[0]?.n).toBe(0);
    }
    expect(w.logs.join('\n')).not.toMatch(/skinScore|pigmentLevel/);
  });

  it('an audit failure is 500 without content, and no row', async () => {
    const appt = await appointment(w.k.kB);
    const original = AuditWriter.prototype.record;
    const spy = vi.spyOn(AuditWriter.prototype, 'record').mockImplementation(function (
      this: AuditWriter,
      ...args: Parameters<AuditWriter['record']>
    ) {
      if (args[1].action === 'customer.clinical_metrics_saved') throw new Error('AUDIT_DOWN');
      return original.apply(this, args);
    });
    try {
      const reply = await put('owner', w.k.kB, appt, value());
      expect(reply.status).toBe(500);
      expect(reply.text).not.toMatch(/skinScore|pigmentLevel/);
    } finally {
      spy.mockRestore();
    }
    expect(await rowsOf(appt)).toEqual([]);
  });
});
