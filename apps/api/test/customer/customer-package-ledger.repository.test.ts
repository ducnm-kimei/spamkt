// S13-01a: the per-item usage ledger of customer packages (migration 0108) against real spa_app and
// RLS. Appointments are seeded as the owner so the completion time can be chosen.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  applyAutoUsage,
  expirePackage,
  reverseUsage,
  useSession,
} from '../../src/modules/customer/packages/customer-package-ledger.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const HOUR = 3_600_000;
/** After the packages of a test were created (a package only serves later completions). */
const soon = () => new Date(Date.now() + HOUR).toISOString();

async function world() {
  const tenantId = await createTestTenant(`Ledger ${uuidv7()}`);
  const [B, C, userId, s1, s2, customerId] = Array.from({ length: 6 }, () => uuidv7()) as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  await withTenant(tenantId, async (tx) => {
    for (const branch of [B, C]) {
      await tx.execute(
        sql`INSERT INTO branches (id, tenant_id, name) VALUES (${branch}, ${tenantId}, ${branch})`,
      );
    }
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
      VALUES (${userId}, ${tenantId}, 'Sale', ${`${userId}@example.test`}, 'active')`);
    for (const service of [s1, s2]) {
      await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
        VALUES (${service}, ${tenantId}, ${`Service ${service}`}, 30)`);
    }
    for (const [branch, service] of [
      [B, s1],
      [B, s2],
      [C, s1],
    ]) {
      await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
        VALUES (${tenantId}, ${branch}, ${service})`);
    }
    for (const branch of [B, C]) {
      await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
        VALUES (${tenantId}, ${branch}, ${userId})`);
    }
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${customerId}, ${tenantId}, 'manual')`);
  });
  return { tenantId, B, C, userId, s1, s2, customerId };
}
type World = Awaited<ReturnType<typeof world>>;

const rows = <T extends Record<string, unknown>>(w: World, query: SQL) =>
  withTenant(w.tenantId, async (tx) => (await tx.execute<T>(query)).rows);

async function pack(
  w: World,
  options: {
    customerId?: string;
    serviceId?: string;
    sessions?: number;
    branchId?: string | null;
    expiresOn?: string | null;
  } = {},
) {
  const id = uuidv7();
  const itemId = uuidv7();
  await withTenant(w.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customer_packages
      (id, tenant_id, customer_id, title, branch_id, expires_on, created_by)
      VALUES (${id}, ${w.tenantId}, ${options.customerId ?? w.customerId}, 'Package',
        ${options.branchId ?? null}, ${options.expiresOn ?? null}, ${w.userId})`);
    await tx.execute(sql`INSERT INTO customer_package_items
      (id, tenant_id, package_id, service_id, sessions_included)
      VALUES (${itemId}, ${w.tenantId}, ${id}, ${options.serviceId ?? w.s1}, ${options.sessions ?? 1})`);
  });
  return { id, itemId };
}

async function appointment(
  w: World,
  options: {
    customerId?: string;
    branchId?: string;
    serviceId?: string;
    completedAt?: string;
    status?: 'completed' | 'in_progress';
    /** S30-01b: the package line chosen at the counter; makes the appointment a walk-in. */
    chosenItemId?: string;
  } = {},
) {
  const id = uuidv7();
  const completedAt = options.completedAt ?? soon();
  const status = options.status ?? 'completed';
  await asOwnerTenant(w.tenantId, async (client) => {
    await client.query(
      `INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
         performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by,
         customer_package_item_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz - interval '1 hour', $7::timestamptz,
         $7::timestamptz, $8, $9, $6, $10)`,
      [
        id,
        w.tenantId,
        options.customerId ?? w.customerId,
        options.branchId ?? w.B,
        options.serviceId ?? w.s1,
        w.userId,
        completedAt,
        status,
        options.chosenItemId === undefined ? 'staff' : 'walk_in',
        options.chosenItemId ?? null,
      ],
    );
    if (status === 'completed') {
      await client.query(
        `INSERT INTO appointment_status_history
           (id, tenant_id, appointment_id, from_status, to_status, actor_kind, created_at)
         VALUES ($1, $2, $3, 'in_progress', 'completed', 'system', $4::timestamptz)`,
        [uuidv7(), w.tenantId, id, completedAt],
      );
    }
  });
  return id;
}

const auto = (w: World, appointmentId: string) =>
  withTenant(w.tenantId, (tx) => applyAutoUsage(tx, appointmentId));
const use = (w: World, packageId: string, itemId: string) =>
  withTenant(w.tenantId, (tx) =>
    useSession(tx, { packageId, itemId, reason: 'Manual', actorUserId: w.userId }),
  );
const reverse = (w: World, packageId: string, usageId: string) =>
  withTenant(w.tenantId, (tx) =>
    reverseUsage(tx, { packageId, usageId, reason: 'Mistake', actorUserId: w.userId }),
  );
const usageCount = async (w: World) =>
  (await rows<{ n: number }>(w, sql`SELECT count(*)::int AS n FROM customer_package_usages`))[0]!.n;
const stateOf = async (w: World, packageId: string) =>
  (
    await rows<{ status: string; version: number }>(
      w,
      sql`SELECT status, version FROM customer_packages WHERE id = ${packageId}`,
    )
  )[0];

describe('applyAutoUsage', () => {
  it('uses one session once, completes the package and leaves the appointment alone', async () => {
    const w = await world();
    const p = await pack(w);
    const a = await appointment(w);
    const version = sql`SELECT version, status FROM appointments WHERE id = ${a}`;
    const before = await rows(w, version);

    expect(await auto(w, a)).toEqual({
      status: 'used',
      usageId: expect.any(String),
      packageId: p.id,
      itemId: p.itemId,
      customerId: w.customerId,
      completed: true,
    });
    expect(await auto(w, a)).toEqual({ status: 'already' });
    expect(await usageCount(w)).toBe(1);
    expect(await stateOf(w, p.id)).toEqual({ status: 'completed', version: 2 });
    expect(await rows(w, version)).toEqual(before);
  });

  it('writes one usage when the same completion runs twice at once', async () => {
    const w = await world();
    await pack(w, { sessions: 5 });
    const a = await appointment(w);
    const results = await Promise.all([auto(w, a), auto(w, a)]);
    expect(results.map((r) => r.status).sort()).toEqual(['already', 'used']);
    expect(await usageCount(w)).toBe(1);
  });

  it('gives the last session to only one of a manual and an automatic use', async () => {
    const w = await world();
    const p = await pack(w);
    const a = await appointment(w);
    const [manual, automatic] = await Promise.all([use(w, p.id, p.itemId), auto(w, a)]);
    if (manual.ok) expect(automatic).toEqual({ status: 'no_match' });
    else {
      expect(manual.code).toBe('PACKAGE_EXHAUSTED');
      expect(automatic.status).toBe('used');
    }
    expect(await usageCount(w)).toBe(1);
  });

  it('takes the package that expires first, then the oldest', async () => {
    const w = await world();
    const open = await pack(w);
    const later = await pack(w, { expiresOn: '2032-01-01' });
    const sooner = await pack(w, { expiresOn: '2031-01-01' });
    const openNewer = await pack(w);
    const taken: string[] = [];
    for (let n = 0; n < 4; n++) {
      const result = await auto(w, await appointment(w));
      taken.push(result.status === 'used' ? result.packageId : result.status);
    }
    expect(taken).toEqual([sooner.id, later.id, open.id, openNewer.id]);
  });

  it('writes nothing for another branch or service, a newer package or an open appointment', async () => {
    const w = await world();
    await pack(w, { branchId: w.C, sessions: 5 });
    await pack(w, { serviceId: w.s2, sessions: 5 });
    expect(await auto(w, await appointment(w))).toEqual({ status: 'no_match' });
    await pack(w, { sessions: 5 });
    const past = new Date(Date.now() - HOUR).toISOString();
    expect(await auto(w, await appointment(w, { completedAt: past }))).toEqual({
      status: 'no_match',
    });
    expect(await auto(w, await appointment(w, { status: 'in_progress' }))).toEqual({
      status: 'skipped',
    });
    expect(await auto(w, uuidv7())).toEqual({ status: 'skipped' });
    expect(await auto(w, 'not-a-uuid')).toEqual({ status: 'skipped' });
    expect(await usageCount(w)).toBe(0);
  });

  it('does not see another tenant', async () => {
    const [w, other] = [await world(), await world()];
    await pack(w, { sessions: 5 });
    const a = await appointment(w);
    expect(await auto(other, a)).toEqual({ status: 'skipped' });
    expect(await usageCount(w)).toBe(0);
  });

  it.each([
    ['2031-03-10T16:59:59Z', 'used'],
    ['2031-03-10T17:00:00Z', 'no_match'],
  ])('reads the expiry day in Vietnam time: %s is %s', async (completedAt, status) => {
    const w = await world();
    await pack(w, { expiresOn: '2031-03-10' });
    expect((await auto(w, await appointment(w, { completedAt }))).status).toBe(status);
  });

  it.each(['kept', 'merged'] as const)(
    'serves a merged profile: appointment on the %s id',
    async (on) => {
      const w = await world();
      const merged = uuidv7();
      await withTenant(w.tenantId, (tx) =>
        tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
          VALUES (${merged}, ${w.tenantId}, 'manual')`),
      );
      const p = await pack(w, { customerId: merged });
      const a = await appointment(w, { customerId: on === 'kept' ? w.customerId : merged });
      await withTenant(w.tenantId, (tx) =>
        tx.execute(sql`UPDATE customers SET merged_into_id = ${w.customerId}, merged_at = now()
          WHERE id = ${merged}`),
      );
      expect(await auto(w, a)).toMatchObject({
        status: 'used',
        packageId: p.id,
        customerId: w.customerId,
      });
    },
  );
});

describe('applyAutoUsage with a line chosen at the counter (S30-01b)', () => {
  /** A expires last, B first: without a choice B is charged. */
  async function twoPackages(sessionsOfA = 2) {
    const w = await world();
    const a = await pack(w, { expiresOn: '2032-01-01', sessions: sessionsOfA });
    const b = await pack(w, { expiresOn: '2031-01-01', sessions: 2 });
    return { w, a, b };
  }
  const chargedItems = async (w: World) =>
    (
      await rows<{ itemId: string }>(
        w,
        sql`SELECT package_item_id AS "itemId" FROM customer_package_usages WHERE kind = 'auto'`,
      )
    ).map((row) => row.itemId);

  it('charges the chosen line before a package that expires sooner', async () => {
    const { w, a, b } = await twoPackages();
    const result = await auto(w, await appointment(w, { chosenItemId: a.itemId }));
    expect(result).toMatchObject({ status: 'used', packageId: a.id, itemId: a.itemId });
    expect(await chargedItems(w)).toEqual([a.itemId]);
    expect(await stateOf(w, b.id)).toEqual({ status: 'active', version: 1 });
  });

  it('charges the package that expires first when nothing was chosen', async () => {
    const { w, b } = await twoPackages();
    expect(await auto(w, await appointment(w))).toMatchObject({
      status: 'used',
      itemId: b.itemId,
    });
    expect(await chargedItems(w)).toEqual([b.itemId]);
  });

  it('falls back to the other package when the chosen line is used up', async () => {
    const { w, a, b } = await twoPackages(1);
    const chosen = await appointment(w, { chosenItemId: a.itemId });
    expect(await use(w, a.id, a.itemId)).toMatchObject({ ok: true });
    expect(await auto(w, chosen)).toMatchObject({ status: 'used', itemId: b.itemId });
    expect(await chargedItems(w)).toEqual([b.itemId]);
  });

  it('charges nothing when the chosen package is cancelled and no other matches', async () => {
    const w = await world();
    const a = await pack(w, { sessions: 2 });
    const chosen = await appointment(w, { chosenItemId: a.itemId });
    await rows(
      w,
      sql`UPDATE customer_packages SET status = 'cancelled', cancel_reason = 'x' WHERE id = ${a.id}`,
    );
    expect(await auto(w, chosen)).toEqual({ status: 'no_match' });
    expect(await usageCount(w)).toBe(0);
  });

  it('charges the chosen line once when run twice in a row', async () => {
    const { w, a } = await twoPackages();
    const chosen = await appointment(w, { chosenItemId: a.itemId });
    expect((await auto(w, chosen)).status).toBe('used');
    expect(await auto(w, chosen)).toEqual({ status: 'already' });
    expect(await chargedItems(w)).toEqual([a.itemId]);
  });

  it('charges the chosen line once when run twice at once', async () => {
    const { w, a } = await twoPackages();
    const chosen = await appointment(w, { chosenItemId: a.itemId });
    const results = await Promise.all([auto(w, chosen), auto(w, chosen)]);
    expect(results.map((r) => r.status).sort()).toEqual(['already', 'used']);
    expect(await chargedItems(w)).toEqual([a.itemId]);
  });

  it('does not charge again after the use was reversed', async () => {
    const { w, a } = await twoPackages();
    const chosen = await appointment(w, { chosenItemId: a.itemId });
    const used = await auto(w, chosen);
    if (used.status !== 'used') throw new Error('no usage');
    expect(await reverse(w, a.id, used.usageId)).toMatchObject({ ok: true });
    expect(await auto(w, chosen)).toEqual({ status: 'already' });
    expect(await chargedItems(w)).toEqual([a.itemId]);
  });
});

describe('useSession and reverseUsage', () => {
  it('reopens a completed package by a reversal, which happens once', async () => {
    const w = await world();
    const p = await pack(w);
    const a = await appointment(w);
    const used = await auto(w, a);
    if (used.status !== 'used') throw new Error('no usage');

    const back = await reverse(w, p.id, used.usageId);
    expect(back).toEqual({ ok: true, usageId: expect.any(String), itemId: p.itemId });
    expect(await stateOf(w, p.id)).toEqual({ status: 'active', version: 3 });
    expect(await reverse(w, p.id, used.usageId)).toEqual({
      ok: false,
      code: 'PACKAGE_USAGE_ALREADY_REVERSED',
    });
    if (!back.ok) throw new Error('no reversal');
    expect(await reverse(w, p.id, back.usageId)).toEqual({
      ok: false,
      code: 'PACKAGE_USAGE_NOT_REVERSIBLE',
    });
    // The reversed automatic use still counts as done for its appointment.
    expect(await auto(w, a)).toEqual({ status: 'already' });
    expect(await use(w, p.id, p.itemId.toUpperCase())).toMatchObject({ ok: true });
    expect(await use(w, p.id, p.itemId)).toEqual({ ok: false, code: 'PACKAGE_EXHAUSTED' });
  });

  it('refuses a cancelled or expired package and foreign or malformed ids', async () => {
    const w = await world();
    const p = await pack(w, { sessions: 2 });
    const q = await pack(w, { sessions: 2 });
    const first = await use(w, p.id, p.itemId);
    if (!first.ok) throw new Error('no usage');

    expect(await use(w, p.id, q.itemId)).toEqual({ ok: false, code: 'ITEM_NOT_FOUND' });
    expect(await use(w, p.id, 'x')).toEqual({ ok: false, code: 'ITEM_NOT_FOUND' });
    expect(await use(w, 'x', p.itemId)).toEqual({ ok: false, code: 'PACKAGE_NOT_FOUND' });
    expect(await reverse(w, q.id, first.usageId)).toEqual({ ok: false, code: 'USAGE_NOT_FOUND' });
    expect(await reverse(w, p.id, 'x')).toEqual({ ok: false, code: 'USAGE_NOT_FOUND' });
    const other = await world();
    expect(await use(other, p.id, p.itemId)).toEqual({ ok: false, code: 'PACKAGE_NOT_FOUND' });

    const expired = await pack(w, { sessions: 2, expiresOn: '2020-01-01' });
    expect(await use(w, expired.id, expired.itemId)).toEqual({
      ok: false,
      code: 'PACKAGE_NOT_ACTIVE',
    });

    await rows(
      w,
      sql`UPDATE customer_packages SET status = 'cancelled', cancel_reason = 'x' WHERE id = ${p.id}`,
    );
    expect(await use(w, p.id, p.itemId)).toEqual({ ok: false, code: 'PACKAGE_NOT_ACTIVE' });
    expect(await reverse(w, p.id, first.usageId)).toEqual({
      ok: false,
      code: 'PACKAGE_NOT_ACTIVE',
    });
    expect(await usageCount(w)).toBe(1);
  });
});

// S31-04: D is in the real past because the database trigger reads its own clock.
const DUE = '2020-01-01';
const AFTER = '2020-01-02';
const expire = (w: World, packageId: string, today = AFTER) =>
  withTenant(w.tenantId, (tx) => expirePackage(tx, packageId, today));
const expiryRows = (w: World, packageId: string) =>
  rows<{ itemId: string; sessions: number }>(
    w,
    sql`SELECT package_item_id AS "itemId", sessions FROM customer_package_usages
      WHERE package_id = ${packageId} AND kind = 'expiry'`,
  );

/** A package of `kind` with one line, overdue since DUE. `created_at` is in the past so a
 * completion before DUE can be matched to it. */
async function overdue(
  w: World,
  options: { kind?: 'sessions' | 'time'; sessions?: number; used?: number } = {},
) {
  const id = uuidv7();
  const itemId = uuidv7();
  const kind = options.kind ?? 'sessions';
  const sessions = kind === 'time' ? null : (options.sessions ?? 5);
  await asOwnerTenant(w.tenantId, async (client) => {
    await client.query(
      `INSERT INTO customer_packages
         (id, tenant_id, customer_id, title, expires_on, created_by, kind, valid_days, created_at)
       VALUES ($1, $2, $3, 'Package', $4, $5, $6, $7, '2019-01-01T00:00:00Z')`,
      [id, w.tenantId, w.customerId, DUE, w.userId, kind, kind === 'time' ? 30 : null],
    );
    await client.query(
      `INSERT INTO customer_package_items
         (id, tenant_id, package_id, service_id, sessions_included)
       VALUES ($1, $2, $3, $4, $5)`,
      [itemId, w.tenantId, id, w.s1, sessions],
    );
    for (let i = 0; i < (options.used ?? 0); i += 1) {
      await client.query(
        `INSERT INTO customer_package_usages
           (id, tenant_id, package_id, package_item_id, kind, reason, actor_user_id)
         VALUES ($1, $2, $3, $4, 'manual_use', 'Used', $5)`,
        [uuidv7(), w.tenantId, id, itemId, w.userId],
      );
    }
  });
  return { id, itemId };
}

describe('expirePackage', () => {
  it.each<[string, { kind?: 'time'; used: number }, number]>([
    ['a partly used package', { used: 2 }, 3],
    ['a used up package still marked active', { used: 5 }, 0],
    ['a time package', { kind: 'time', used: 2 }, 0],
  ])('forfeits what is left of %s, once', async (_name, options, forfeited) => {
    const w = await world();
    const p = await overdue(w, options);
    expect(await expire(w, p.id)).toEqual({
      status: 'expired',
      customerId: w.customerId,
      itemCount: 1,
      expiredSessions: forfeited,
    });
    expect(await expire(w, p.id)).toEqual({ status: 'skipped' });
    expect(await expiryRows(w, p.id)).toEqual([{ itemId: p.itemId, sessions: forfeited }]);
    expect((await stateOf(w, p.id))?.status).toBe('expired');
  });

  it('keeps the last day usable and expires from the next one', async () => {
    const w = await world();
    const p = await overdue(w);
    expect(await expire(w, p.id, DUE)).toEqual({ status: 'skipped' });
    expect(await usageCount(w)).toBe(0);
    expect((await expire(w, p.id, AFTER)).status).toBe('expired');
  });

  it('waits while a completed appointment still owes a session', async () => {
    const w = await world();
    const p = await overdue(w);
    const a = await appointment(w, { completedAt: '2019-06-01T03:00:00Z' });
    expect(await expire(w, p.id)).toEqual({ status: 'pending' });
    expect(await usageCount(w)).toBe(0);
    expect(await stateOf(w, p.id)).toEqual({ status: 'active', version: 1 });

    expect((await auto(w, a)).status).toBe('used');
    expect(await expire(w, p.id)).toMatchObject({ status: 'expired', expiredSessions: 4 });
  });

  it('is final: no auto use, manual use or reversal afterwards', async () => {
    const w = await world();
    const p = await overdue(w, { used: 1 });
    const [first] = await rows<{ id: string }>(w, sql`SELECT id FROM customer_package_usages`);
    await expire(w, p.id);
    const [expiry] = await rows<{ id: string }>(
      w,
      sql`SELECT id FROM customer_package_usages WHERE kind = 'expiry'`,
    );
    const a = await appointment(w, { completedAt: '2019-06-01T03:00:00Z' });
    expect(await auto(w, a)).toEqual({ status: 'no_match' });
    expect(await use(w, p.id, p.itemId)).toEqual({ ok: false, code: 'PACKAGE_NOT_ACTIVE' });
    for (const usage of [first!, expiry!])
      expect(await reverse(w, p.id, usage.id)).toEqual({ ok: false, code: 'PACKAGE_NOT_ACTIVE' });
    expect(await usageCount(w)).toBe(2);
    expect((await stateOf(w, p.id))?.status).toBe('expired');
  });

  it('does not see another tenant', async () => {
    const w = await world();
    const other = await world();
    const p = await overdue(w);
    expect(await expire(other, p.id)).toEqual({ status: 'skipped' });
    expect(await expiryRows(w, p.id)).toEqual([]);
    expect((await stateOf(w, p.id))?.status).toBe('active');
  });
});
