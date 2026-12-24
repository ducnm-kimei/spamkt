// S4-03a, migration 0055: appointments and the append-only appointment_status_history under real
// spa_app grants and FORCE RLS, through withTenant with two tenants. Appointment rows are written
// with raw SQL and source = 'staff' (the booking_links FK arrives in 0056).
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  branchPerformers,
  branchServices,
  branches,
  customers,
  resources,
  services,
  users,
} from '../../src/db/schema/index.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { sqlState } from '../support/db.js';

const TABLES = ['appointments', 'appointment_status_history'] as const;
type Table = (typeof TABLES)[number];
const T0 = '2030-01-07T03:00:00Z';

const asApp = (tenantId: string, statement: SQL) =>
  withTenant(tenantId, (tx) => tx.execute(statement));

const insertAppointment = (
  f: { tenantId: string; branchId: string; customerId: string; serviceId: string; userId: string },
  id: string,
) => sql`INSERT INTO appointments
  (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,starts_at,ends_at,blocked_until,status,source,created_by)
  VALUES (${id},${f.tenantId},${f.customerId},${f.branchId},${f.serviceId},${f.userId},
    ${T0}::timestamptz,${T0}::timestamptz + interval '1 hour',${T0}::timestamptz + interval '75 minutes',
    'pending','staff',${f.userId})`;

// One branch with a service, a resource, a performer and a customer; one staff appointment with
// its creation history row.
async function fixture() {
  const tenantId = await createTestTenant('Appointments');
  const branchId = uuidv7();
  const userId = uuidv7();
  const otherUserId = uuidv7();
  const customerId = uuidv7();
  const serviceId = uuidv7();
  const resourceId = uuidv7();
  const appointmentId = uuidv7();
  const historyId = uuidv7();
  const f = { tenantId, branchId, userId, otherUserId, customerId, serviceId, resourceId };
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: 'Branch' });
    await tx.insert(users).values([
      { id: userId, tenantId, fullName: 'Staff', email: 'staff@spa.vn' },
      { id: otherUserId, tenantId, fullName: 'Other', email: 'other@spa.vn' },
    ]);
    await tx.insert(customers).values({ id: customerId, tenantId, source: 'manual' });
    await tx
      .insert(services)
      .values({ id: serviceId, tenantId, name: 'Massage', durationMinutes: 60 });
    await tx.insert(branchServices).values({ tenantId, branchId, serviceId });
    await tx
      .insert(resources)
      .values({ id: resourceId, tenantId, branchId, name: 'Room', kind: 'room' });
    await tx.insert(branchPerformers).values([
      { tenantId, branchId, userId },
      { tenantId, branchId, userId: otherUserId },
    ]);
    await tx.execute(insertAppointment(f, appointmentId));
    await tx.execute(sql`INSERT INTO appointment_status_history
      (id,tenant_id,appointment_id,to_status,actor_kind,actor_user_id)
      VALUES (${historyId},${tenantId},${appointmentId},'pending','user',${userId})`);
  });
  return { ...f, appointmentId, historyId };
}

const count = async (tenantId: string, table: Table, ownerTenant: string) => {
  const result = await asApp(
    tenantId,
    sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)} WHERE tenant_id = ${ownerTenant}`,
  );
  return (result.rows[0] as { n: number }).n;
};

afterAll(closeDatabase);

describe('appointments and appointment_status_history as spa_app', () => {
  it('rows of tenant A are visible in A and hidden from tenant B, in both tables', async () => {
    const a = await fixture();
    const b = await fixture();
    for (const table of TABLES) {
      expect(await count(a.tenantId, table, a.tenantId), table).toBe(1);
      expect(await count(b.tenantId, table, a.tenantId), table).toBe(0);
    }
  });

  it('tenant B updates no appointment of tenant A', async () => {
    const a = await fixture();
    const b = await fixture();
    const write = sql`UPDATE appointments SET status = 'cancelled', version = version + 1
      WHERE tenant_id = ${a.tenantId}`;
    expect((await asApp(b.tenantId, write)).rowCount).toBe(0);
    const kept = await asApp(
      a.tenantId,
      sql`SELECT status, version FROM appointments WHERE id = ${a.appointmentId}`,
    );
    expect(kept.rows).toEqual([{ status: 'pending', version: 1 }]);
  });

  it('rejects an INSERT for another tenant in both tables (42501)', async () => {
    const a = await fixture();
    const b = await fixture();
    const statements = [
      insertAppointment(a, uuidv7()),
      sql`INSERT INTO appointment_status_history (id,tenant_id,appointment_id,to_status,actor_kind)
        VALUES (${uuidv7()},${a.tenantId},${a.appointmentId},'confirmed','system')`,
    ];
    for (const statement of statements) {
      expect(await sqlState(asApp(b.tenantId, statement))).toBe('42501');
    }
    expect(await count(a.tenantId, 'appointments', a.tenantId)).toBe(1);
    expect(await count(a.tenantId, 'appointment_status_history', a.tenantId)).toBe(1);
  });

  it.each([
    ['customer_id', sql`UPDATE appointments SET customer_id = customer_id`],
    ['branch_id', sql`UPDATE appointments SET branch_id = branch_id`],
    ['service_id', sql`UPDATE appointments SET service_id = service_id`],
    ['source', sql`UPDATE appointments SET source = source`],
    ['created_by', sql`UPDATE appointments SET created_by = created_by`],
    ['booking_link_id', sql`UPDATE appointments SET booking_link_id = booking_link_id`],
    ['customer_note', sql`UPDATE appointments SET customer_note = 'x'`],
    ['contact_phone_e164', sql`UPDATE appointments SET contact_phone_e164 = '+84901234567'`],
    ['idempotency_key', sql`UPDATE appointments SET idempotency_key = 'key-12345'`],
    ['tenant_id', sql`UPDATE appointments SET tenant_id = tenant_id`],
    [
      'customer_package_item_id',
      sql`UPDATE appointments SET customer_package_item_id = customer_package_item_id`,
    ],
  ] as const)('cannot UPDATE appointments.%s (no grant, 42501)', async (_column, statement) => {
    const a = await fixture();
    expect(await sqlState(asApp(a.tenantId, statement))).toBe('42501');
  });

  it('cannot DELETE appointments (42501)', async () => {
    const a = await fixture();
    expect(await sqlState(asApp(a.tenantId, sql`DELETE FROM appointments`))).toBe('42501');
    expect(await count(a.tenantId, 'appointments', a.tenantId)).toBe(1);
  });

  it('updates the granted appointment columns', async () => {
    const a = await fixture();
    const update = sql`UPDATE appointments SET status = 'confirmed', version = version + 1,
      performer_user_id = ${a.otherUserId}, resource_id = ${a.resourceId},
      starts_at = starts_at + interval '1 hour', ends_at = ends_at + interval '1 hour',
      blocked_until = blocked_until + interval '1 hour', internal_note = 'ok',
      customer_not_notified = true, updated_at = now()
      WHERE id = ${a.appointmentId} AND version = 1`;
    expect((await asApp(a.tenantId, update)).rowCount).toBe(1);
    const kept = await asApp(
      a.tenantId,
      sql`SELECT status, version, performer_user_id FROM appointments WHERE id = ${a.appointmentId}`,
    );
    expect(kept.rows).toEqual([
      { status: 'confirmed', version: 2, performer_user_id: a.otherUserId },
    ]);
  });

  it('inserts history by column with the server clock, never a client created_at', async () => {
    const a = await fixture();
    const id = uuidv7();
    await asApp(
      a.tenantId,
      sql`INSERT INTO appointment_status_history
        (id,tenant_id,appointment_id,from_status,to_status,actor_kind,actor_user_id,reason_code,reason)
        VALUES (${id},${a.tenantId},${a.appointmentId},'pending','confirmed','user',${a.userId},'approved','ok')`,
    );
    const row = await asApp(
      a.tenantId,
      sql`SELECT (created_at > now() - interval '1 minute') AS fresh
        FROM appointment_status_history WHERE id = ${id}`,
    );
    expect(row.rows).toEqual([{ fresh: true }]);
    const forged = sql`INSERT INTO appointment_status_history
      (id,tenant_id,appointment_id,to_status,actor_kind,created_at)
      VALUES (${uuidv7()},${a.tenantId},${a.appointmentId},'confirmed','system','2020-01-01T00:00:00Z')`;
    expect(await sqlState(asApp(a.tenantId, forged))).toBe('42501');
  });

  it.each([
    ['UPDATE', sql`UPDATE appointment_status_history SET reason = 'x'`],
    ['DELETE', sql`DELETE FROM appointment_status_history`],
  ] as const)('cannot %s appointment_status_history (42501)', async (_verb, statement) => {
    const a = await fixture();
    expect(await sqlState(asApp(a.tenantId, statement))).toBe('42501');
    expect(await count(a.tenantId, 'appointment_status_history', a.tenantId)).toBe(1);
  });

  it('tenant B reads and changes no history of tenant A', async () => {
    const a = await fixture();
    const b = await fixture();
    const read = await asApp(
      b.tenantId,
      sql`SELECT id FROM appointment_status_history WHERE appointment_id = ${a.appointmentId}`,
    );
    expect(read.rows).toEqual([]);
    const lookup = await asApp(
      b.tenantId,
      sql`SELECT id FROM appointments WHERE id = ${a.appointmentId}`,
    );
    expect(lookup.rows).toEqual([]);
  });

  // S4-03c (0057): customer_clinical_notes.appointment_id has a tenant-leading composite FK.
  it('a clinical note links only to an appointment of its own tenant (23503)', async () => {
    const envelope = Buffer.alloc(40, 0xab);
    const a = await fixture();
    const b = await fixture();
    // A clinical note needs a granted clinical_data consent (consent_guard, 0051).
    await asApp(
      a.tenantId,
      sql`INSERT INTO consents
        (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by)
        VALUES (${uuidv7()},${a.tenantId},${a.customerId},${a.branchId},'clinical_data','granted','v1','staff_attested',${a.userId})`,
    );
    const note = (appointmentId: string) => sql`INSERT INTO customer_clinical_notes
      (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id,appointment_id)
      VALUES (${uuidv7()},${a.tenantId},${a.customerId},${a.branchId},'session_note',${envelope},1,${a.userId},${appointmentId})`;
    expect(await sqlState(asApp(a.tenantId, note(b.appointmentId)))).toBe('23503');
    expect(await sqlState(asApp(a.tenantId, note(uuidv7())))).toBe('23503');
    expect((await asApp(a.tenantId, note(a.appointmentId))).rowCount).toBe(1);
  });

  // S30-01a (0139): the chosen package line has a tenant-leading composite FK.
  it('refuses a chosen package line of another tenant', async () => {
    const a = await fixture();
    const b = await fixture();
    const packageLine = async (f: typeof a) => {
      const packageId = uuidv7();
      const itemId = uuidv7();
      await withTenant(f.tenantId, async (tx) => {
        await tx.execute(sql`INSERT INTO customer_packages (id,tenant_id,customer_id,title,created_by)
          VALUES (${packageId},${f.tenantId},${f.customerId},'Package',${f.userId})`);
        await tx.execute(sql`INSERT INTO customer_package_items
          (id,tenant_id,package_id,service_id,sessions_included)
          VALUES (${itemId},${f.tenantId},${packageId},${f.serviceId},3)`);
      });
      return itemId;
    };
    const walkIn = (itemId: string) => sql`INSERT INTO appointments
      (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,starts_at,ends_at,blocked_until,status,source,created_by,customer_package_item_id)
      VALUES (${uuidv7()},${a.tenantId},${a.customerId},${a.branchId},${a.serviceId},${a.userId},
        ${T0}::timestamptz,${T0}::timestamptz + interval '1 hour',${T0}::timestamptz + interval '75 minutes',
        'pending','walk_in',${a.userId},${itemId})`;
    expect(await sqlState(asApp(a.tenantId, walkIn(await packageLine(b))))).toBe('23503');
    expect(await count(a.tenantId, 'appointments', a.tenantId)).toBe(1);
    // The same statement with a line of tenant A is accepted: only the tenant made it fail.
    expect((await asApp(a.tenantId, walkIn(await packageLine(a)))).rowCount).toBe(1);
  });

  it.each(TABLES)('cannot TRUNCATE %s (42501)', async (table) => {
    const a = await fixture();
    const truncate = sql`TRUNCATE ${sql.identifier(table)}`;
    expect(await sqlState(asApp(a.tenantId, truncate))).toBe('42501');
  });
});
