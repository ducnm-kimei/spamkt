// S30-01b: the package line chosen for a walk-in (pinPackageItem) and the edit guard that keeps a
// pinned line, on real spa_app, RLS and permissions loaded from roles. Appointments are seeded as
// the owner so any status can be chosen.
import type { Permission, UpdateCustomerPackageBody } from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { billingWriteAccessOf } from '../../src/modules/customer/billing/customer-billing.repository.js';
import { permissionsOf } from '../../src/modules/customer/customer.service.js';
import {
  applyAutoUsage,
  convertSessions,
  expirePackage,
  reverseUsage,
  useSession,
} from '../../src/modules/customer/packages/customer-package-ledger.repository.js';
import { pinPackageItem } from '../../src/modules/customer/packages/customer-package-pin.repository.js';
import {
  readPackage,
  updatePackage,
} from '../../src/modules/customer/packages/customer-package.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

type Grants = Partial<Record<Permission, 'all' | 'assigned'>>;

async function world() {
  const tenantId = await createTestTenant(`Pin ${uuidv7()}`);
  const ids = Array.from({ length: 6 }, () => uuidv7());
  const [B, C, s1, s2, customerId, otherId] = ids as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  await withTenant(tenantId, async (tx) => {
    for (const branch of [B, C])
      await tx.execute(
        sql`INSERT INTO branches (id, tenant_id, name) VALUES (${branch}, ${tenantId}, ${branch})`,
      );
    for (const service of [s1, s2]) {
      await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
        VALUES (${service}, ${tenantId}, ${`Service ${service}`}, 30)`);
      await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
        VALUES (${tenantId}, ${B}, ${service})`);
    }
    for (const customer of [customerId, otherId])
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
        VALUES (${customer}, ${tenantId}, 'manual')`);
  });
  const userId = await staff(tenantId, { 'customer.view': 'all', 'customer.package': 'all' });
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${tenantId}, ${B}, ${userId})`),
  );
  return { tenantId, B, C, s1, s2, customerId, otherId, userId };
}
type World = Awaited<ReturnType<typeof world>>;

/** A user whose only role holds `grants`. */
async function staff(tenantId: string, grants: Grants) {
  const [userId, roleId] = [uuidv7(), uuidv7()];
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
      VALUES (${userId}, ${tenantId}, 'Sale', ${`${userId}@example.test`}, 'active')`);
    await tx.execute(
      sql`INSERT INTO roles (id, tenant_id, name) VALUES (${roleId}, ${tenantId}, ${roleId})`,
    );
    for (const [key, scope] of Object.entries(grants))
      await tx.execute(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
        VALUES (${tenantId}, ${roleId}, ${key}, ${scope})`);
    await tx.execute(sql`INSERT INTO user_branch_roles (id, tenant_id, user_id, role_id)
      VALUES (${uuidv7()}, ${tenantId}, ${userId}, ${roleId})`);
  });
  return userId;
}

const rows = <T extends Record<string, unknown>>(w: World, query: SQL) =>
  withTenant(w.tenantId, async (tx) => (await tx.execute<T>(query)).rows);

const vnDay = (offset: number) =>
  sql`((clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + ${offset}::int)`;

/** A package with one line per entry of `lines`; null sessions make it a time package. */
async function pack(
  w: World,
  options: {
    customerId?: string;
    branchId?: string;
    expiresOn?: SQL;
    lines?: [serviceId: string, sessions: number | null][];
  } = {},
) {
  const id = uuidv7();
  const lines = options.lines ?? [[w.s1, 2]];
  const time = lines[0]![1] === null;
  const itemIds: string[] = [];
  await withTenant(w.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customer_packages
      (id, tenant_id, customer_id, title, branch_id, expires_on, created_by, kind, valid_days)
      VALUES (${id}, ${w.tenantId}, ${options.customerId ?? w.customerId}, 'Package',
        ${options.branchId ?? null}::uuid, ${options.expiresOn ?? sql`NULL::date`}, ${w.userId},
        ${time ? 'time' : 'sessions'}, ${time ? 30 : null}::int)`);
    for (const [serviceId, sessions] of lines) {
      const itemId = uuidv7();
      itemIds.push(itemId);
      await tx.execute(sql`INSERT INTO customer_package_items
        (id, tenant_id, package_id, service_id, sessions_included)
        VALUES (${itemId}, ${w.tenantId}, ${id}, ${serviceId}, ${sessions}::int)`);
    }
  });
  return { id, itemId: itemIds[0]! };
}

async function use(w: World, p: { id: string; itemId: string }) {
  const result = await withTenant(w.tenantId, (tx) =>
    useSession(tx, { packageId: p.id, itemId: p.itemId, reason: 'Manual', actorUserId: w.userId }),
  );
  if (!result.ok) throw new Error(result.code);
  return result.usageId;
}

const pin = (
  w: World,
  itemId: string,
  options: { userId?: string; serviceId?: string; branchId?: string } = {},
) =>
  withTenant(w.tenantId, async (tx) => {
    const userId = options.userId ?? w.userId;
    const access = billingWriteAccessOf(
      await permissionsOf(tx, userId),
      userId,
      'customer.package',
    );
    return pinPackageItem(tx, access, {
      customerId: w.customerId,
      itemId,
      serviceId: options.serviceId ?? w.s1,
      branchId: options.branchId ?? w.B,
    });
  });

/** The HTTP status and code of the AppException `run` rejects with. */
async function failureOf(run: Promise<unknown>) {
  const error = await run.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(AppException);
  if (!(error instanceof AppException)) throw new Error('EXPECTED_A_FAILURE');
  return [error.getStatus(), error.code];
}
const NOT_FOUND = [404, 'NOT_FOUND'];

describe('pinPackageItem', () => {
  it('accepts a line with sessions left and writes nothing', async () => {
    const w = await world();
    const p = await pack(w);
    expect(await pin(w, p.itemId)).toEqual({ ok: true, itemId: p.itemId });
    expect(await pin(w, p.itemId.toUpperCase())).toEqual({ ok: true, itemId: p.itemId });
    expect(await rows(w, sql`SELECT id FROM customer_package_usages`)).toEqual([]);
    expect(await rows(w, sql`SELECT status, version FROM customer_packages`)).toEqual([
      { status: 'active', version: 1 },
    ]);
  });

  it('accepts a time package that has not expired', async () => {
    const w = await world();
    const p = await pack(w, { expiresOn: vnDay(5), lines: [[w.s1, null]] });
    expect(await pin(w, p.itemId)).toEqual({ ok: true, itemId: p.itemId });
  });

  it('accepts the last valid day and refuses the day after, before the expiry job ran', async () => {
    const w = await world();
    const today = await pack(w, { expiresOn: vnDay(0) });
    const yesterday = await pack(w, { expiresOn: vnDay(-1) });
    expect(await pin(w, today.itemId)).toEqual({ ok: true, itemId: today.itemId });
    expect(await pin(w, yesterday.itemId)).toEqual({ ok: false, code: 'PACKAGE_NOT_ACTIVE' });
  });

  it('refuses a cancelled and an expired package', async () => {
    const w = await world();
    const cancelled = await pack(w);
    await rows(
      w,
      sql`UPDATE customer_packages SET status = 'cancelled', cancel_reason = 'x'
        WHERE id = ${cancelled.id}`,
    );
    const expired = await pack(w, { expiresOn: sql`'2020-01-01'::date` });
    const closed = await withTenant(w.tenantId, (tx) =>
      expirePackage(tx, expired.id, '2020-01-02'),
    );
    expect(closed.status).toBe('expired');
    for (const p of [cancelled, expired])
      expect(await pin(w, p.itemId)).toEqual({ ok: false, code: 'PACKAGE_NOT_ACTIVE' });
  });

  it('refuses a used up package until a use is reversed', async () => {
    const w = await world();
    const p = await pack(w, { lines: [[w.s1, 1]] });
    const usageId = await use(w, p);
    expect(await rows(w, sql`SELECT status FROM customer_packages`)).toEqual([
      { status: 'completed' },
    ]);
    expect(await pin(w, p.itemId)).toEqual({ ok: false, code: 'PACKAGE_EXHAUSTED' });
    await withTenant(w.tenantId, (tx) =>
      reverseUsage(tx, { packageId: p.id, usageId, reason: 'Mistake', actorUserId: w.userId }),
    );
    expect(await pin(w, p.itemId)).toEqual({ ok: true, itemId: p.itemId });
  });

  it('refuses a used up line while another line of the package has sessions left', async () => {
    const w = await world();
    const p = await pack(w, {
      lines: [
        [w.s1, 1],
        [w.s2, 3],
      ],
    });
    await use(w, p);
    expect(await pin(w, p.itemId)).toEqual({ ok: false, code: 'PACKAGE_EXHAUSTED' });
  });

  it('refuses a line converted into balance, which shows nothing used and nothing left', async () => {
    const w = await world();
    const p = await pack(w, {
      lines: [
        [w.s1, 2],
        [w.s2, 3],
      ],
    });
    const result = await withTenant(w.tenantId, (tx) =>
      convertSessions(tx, {
        packageId: p.id,
        itemId: p.itemId,
        sessions: 2,
        reason: 'Convert',
        actorUserId: w.userId,
        postGrant: () => Promise.resolve(null),
      }),
    );
    expect(result).toMatchObject({ ok: true });
    expect(await pin(w, p.itemId)).toEqual({ ok: false, code: 'PACKAGE_EXHAUSTED' });

    const read = await withTenant(w.tenantId, async (tx) => {
      const access = billingWriteAccessOf(
        await permissionsOf(tx, w.userId),
        w.userId,
        'customer.package',
      );
      return readPackage(tx, access.customer, w.customerId, p.id);
    });
    expect(read).toMatchObject({ totalSessions: 5, usedSessions: 0, remainingSessions: 3 });
    expect(read.items.map(({ used, remaining }) => [used, remaining])).toEqual([
      [0, 0],
      [0, 3],
    ]);
    expect(Object.keys(read.items[0]!)).not.toContain('converted');
  });

  it('refuses another service and a package of another branch', async () => {
    const w = await world();
    const p = await pack(w);
    const atC = await pack(w, { branchId: w.C });
    expect(await pin(w, p.itemId, { serviceId: w.s2 })).toEqual({
      ok: false,
      code: 'SERVICE_MISMATCH',
    });
    expect(await pin(w, atC.itemId)).toEqual({ ok: false, code: 'BRANCH_UNAVAILABLE' });
  });

  it('answers 404 for another customer, another tenant and a malformed or unknown id', async () => {
    const [w, foreign] = [await world(), await world()];
    const others = await pack(w, { customerId: w.otherId });
    const theirs = await pack(foreign);
    for (const id of [others.itemId, theirs.itemId, 'not-a-uuid', uuidv7()])
      expect(await failureOf(pin(w, id))).toEqual(NOT_FOUND);
  });

  it('accepts a package of a profile merged into the customer', async () => {
    const w = await world();
    const p = await pack(w, { customerId: w.otherId });
    await rows(
      w,
      sql`UPDATE customers SET merged_into_id = ${w.customerId}, merged_at = now()
        WHERE id = ${w.otherId}`,
    );
    expect(await pin(w, p.itemId)).toEqual({ ok: true, itemId: p.itemId });
  });

  it.each<[string, Grants]>([
    ['view and package', { 'customer.view': 'assigned', 'customer.package': 'assigned' }],
    ['package only', { 'customer.view': 'all', 'customer.package': 'assigned' }],
  ])('limits a sale with assigned scope on %s to assigned customers', async (_name, grants) => {
    const w = await world();
    const p = await pack(w);
    const userId = await staff(w.tenantId, grants);
    expect(await failureOf(pin(w, p.itemId, { userId }))).toEqual(NOT_FOUND);
    await rows(
      w,
      sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
        VALUES (${w.tenantId}, ${w.customerId}, ${userId}, 'sale')`,
    );
    expect(await pin(w, p.itemId, { userId })).toEqual({ ok: true, itemId: p.itemId });
  });

  it('answers 403 without customer.package', async () => {
    const w = await world();
    const p = await pack(w);
    const userId = await staff(w.tenantId, { 'customer.view': 'all' });
    expect(await failureOf(pin(w, p.itemId, { userId }))).toEqual([403, 'PERMISSION_DENIED']);
  });
});

/** A walk-in on the chosen line. */
async function walkIn(w: World, itemId: string, status: 'in_progress' | 'completed') {
  const id = uuidv7();
  await asOwnerTenant(w.tenantId, async (client) => {
    await client.query(
      `INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
         performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by,
         customer_package_item_id)
       VALUES ($1, $2, $3, $4, $5, $6, now(), now() + interval '30 minutes',
         now() + interval '30 minutes', $7, 'walk_in', $6, $8)`,
      [id, w.tenantId, w.customerId, w.B, w.s1, w.userId, status, itemId],
    );
    if (status === 'completed')
      await client.query(
        `INSERT INTO appointment_status_history
           (id, tenant_id, appointment_id, from_status, to_status, actor_kind)
         VALUES ($1, $2, $3, 'in_progress', 'completed', 'system')`,
        [uuidv7(), w.tenantId, id],
      );
  });
  return id;
}

const edit = (
  w: World,
  packageId: string,
  input: Omit<UpdateCustomerPackageBody, 'version'>,
  version = 1,
) =>
  withTenant(w.tenantId, async (tx) =>
    updatePackage(
      tx,
      billingWriteAccessOf(await permissionsOf(tx, w.userId), w.userId, 'customer.package'),
      w.customerId,
      packageId,
      { ...input, version },
    ),
  );
const lineIds = async (w: World) =>
  (await rows<{ id: string }>(w, sql`SELECT id FROM customer_package_items`)).map((row) => row.id);
const branchOf = async (w: World, packageId: string) =>
  (
    await rows<{ branchId: string | null }>(
      w,
      sql`SELECT branch_id AS "branchId" FROM customer_packages WHERE id = ${packageId}`,
    )
  )[0]!.branchId;
const choiceOf = async (w: World, appointmentId: string) =>
  (
    await rows<{ itemId: string | null }>(
      w,
      sql`SELECT customer_package_item_id AS "itemId" FROM appointments
        WHERE id = ${appointmentId}`,
    )
  )[0]!.itemId;

describe('updatePackage with a line chosen by a walk-in', () => {
  it('keeps the lines while the walk-in is open, other fields stay editable', async () => {
    const w = await world();
    const p = await pack(w);
    const a = await walkIn(w, p.itemId, 'in_progress');
    const items = [{ serviceId: w.s1, sessionsIncluded: 5 }];
    expect(await edit(w, p.id, { items })).toEqual({ ok: false, code: 'PACKAGE_IN_USE' });
    expect(await lineIds(w)).toEqual([p.itemId]);
    expect(await edit(w, p.id, { title: 'Renamed' })).toMatchObject({
      ok: true,
      fields: ['title'],
    });
    expect(await choiceOf(w, a)).toBe(p.itemId);
  });

  it('refuses a move to another branch than the one of the open walk-in', async () => {
    const w = await world();
    const atB = await pack(w, { branchId: w.B });
    const anywhere = await pack(w);
    for (const p of [atB, anywhere]) {
      const a = await walkIn(w, p.itemId, 'in_progress');
      expect(await edit(w, p.id, { branchId: w.C })).toEqual({
        ok: false,
        code: 'PACKAGE_IN_USE',
      });
      expect(await choiceOf(w, a)).toBe(p.itemId);
    }
    expect(await branchOf(w, atB.id)).toBe(w.B);
    expect(await branchOf(w, anywhere.id)).toBeNull();
  });

  it('allows a move to all branches and to the branch of the open walk-in', async () => {
    const w = await world();
    const p = await pack(w, { branchId: w.B });
    await walkIn(w, p.itemId, 'in_progress');
    expect(await edit(w, p.id, { branchId: null })).toMatchObject({
      ok: true,
      fields: ['branch_id'],
    });
    expect(await branchOf(w, p.id)).toBeNull();
    expect(await edit(w, p.id, { branchId: w.B }, 2)).toMatchObject({
      ok: true,
      fields: ['branch_id'],
    });
    expect(await branchOf(w, p.id)).toBe(w.B);
  });

  it('replaces the lines after a completion without a use and clears the choice', async () => {
    const w = await world();
    const p = await pack(w);
    const a = await walkIn(w, p.itemId, 'completed');
    const items = [{ serviceId: w.s1, sessionsIncluded: 5 }];
    expect(await edit(w, p.id, { items })).toMatchObject({ ok: true, fields: ['items'] });
    expect(await lineIds(w)).not.toContain(p.itemId);
    expect(await choiceOf(w, a)).toBeNull();
  });

  it('does not deadlock with the automatic use of the same line', async () => {
    const w = await world();
    const p = await pack(w);
    const a = await walkIn(w, p.itemId, 'completed');
    const [edited, used] = await Promise.all([
      edit(w, p.id, { items: [{ serviceId: w.s1, sessionsIncluded: 5 }] }),
      withTenant(w.tenantId, (tx) => applyAutoUsage(tx, a)),
    ]);
    // Whoever locks the package first wins; the session is charged exactly once either way.
    expect(used).toMatchObject({ status: 'used', packageId: p.id });
    if (!edited.ok) expect(edited.code).toBe('PACKAGE_IN_USE');
    expect(await rows(w, sql`SELECT kind FROM customer_package_usages`)).toEqual([
      { kind: 'auto' },
    ]);
  });
});
