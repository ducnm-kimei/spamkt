// S13-01b: the customer package routes (create, read, edit, cancel) over real HTTP, spa_app under
// RLS, permissions reloaded per call (CLAUDE.md invariants 1, 2, 7, 8; permissions.md §7.12).
// customer.view and customer.package in scope 2xx, missing permission 403, plan without the
// customer app 403, out of scope / another tenant / another customer's package 404. No external
// service.
import {
  customerPackageListSchema,
  customerPackageSchema,
  customerPackageTemplateListSchema,
  customerPackageUsageListSchema,
  PLAN_FEATURE_CUSTOMER_APP,
  type CustomerPackage,
} from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { expirePackage } from '../../src/modules/customer/packages/customer-package-ledger.repository.js';
import { saleExpirySql } from '../../src/modules/customer/packages/customer-package.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant, insertSubscription } from '../support/bare-tenant-fixture.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { codeOf, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  problemOf,
  type ProfileWorld,
  request,
} from './customer-profile-fixture.js';

let w: ProfileWorld;
let planId: string;
let barePlanId: string;
let services: [string, string];
let archivedService: string;
let foreignService: string;
let archivedBranch: string;
let foreignBranch: string;

const PAST = '2020-01-01';

const inTenant = async <T extends Record<string, unknown>>(query: SQL) =>
  (await withTenant(w.ta, (tx) => tx.execute<T>(query))).rows;

const line = (serviceId = services[0], sessionsIncluded = 5) => ({ serviceId, sessionsIncluded });
const body = (over: Record<string, unknown> = {}) => ({
  title: 'Goi cham soc',
  items: [line()],
  ...over,
});

const base = (customerId: string) => `/customers/${customerId}/packages`;
const create = (key: Key, customerId: string, over: Record<string, unknown> = {}) =>
  request(w, key, 'POST', base(customerId), body(over));
const get = (key: Key, customerId: string, packageId: string) =>
  request(w, key, 'GET', `${base(customerId)}/${packageId}`);
const patch = (key: Key, customerId: string, packageId: string, changes: unknown) =>
  request(w, key, 'PATCH', `${base(customerId)}/${packageId}`, changes);
const listPackages = (key: Key, customerId: string, query = '') =>
  request(w, key, 'GET', `${base(customerId)}${query}`);
const usagesOf = (customerId: string, packageId: string) =>
  `${base(customerId)}/${packageId}/usages`;
const listUsages = (key: Key, customerId: string, packageId: string, query = '') =>
  request(w, key, 'GET', `${usagesOf(customerId, packageId)}${query}`);
const useSession = (
  key: Key,
  customerId: string,
  pkg: CustomerPackage,
  over: Record<string, unknown> = {},
) =>
  request(w, key, 'POST', usagesOf(customerId, pkg.id), {
    itemId: pkg.items[0]!.id,
    reason: 'Dung tay',
    ...over,
  });
const reverseUsage = (
  key: Key,
  customerId: string,
  packageId: string,
  usageId: string,
  over: Record<string, unknown> = {},
) =>
  request(w, key, 'POST', `${usagesOf(customerId, packageId)}/${usageId}/reverse`, {
    reason: 'Nhap nham',
    ...over,
  });
const cancel = (
  key: Key,
  customerId: string,
  packageId: string,
  changes: unknown = { reason: 'Khach doi y', version: 1 },
) => request(w, key, 'POST', `${base(customerId)}/${packageId}/cancel`, changes);

function parsed(reply: { status: number; text: string }, status = 200): CustomerPackage {
  expect(reply.status, reply.text).toBe(status);
  return customerPackageSchema.parse(json(reply.text));
}
const made = async (customerId = w.k.kB, over: Record<string, unknown> = {}) =>
  parsed(await create('owner', customerId, over), 201);

const useOne = async (pkg: CustomerPackage) =>
  withTenant(w.ta, (tx) =>
    tx.execute(sql`INSERT INTO customer_package_usages
      (id, tenant_id, package_id, package_item_id, kind, reason, actor_user_id)
      VALUES (${uuidv7()}, ${w.ta}, ${pkg.id}, ${pkg.items[0]!.id}, 'manual_use', 'Dung thu',
        ${w.actors.owner.userId})`),
  );

const audits = (packageId: string) =>
  inTenant<{ action: string; objectType: string; after: unknown }>(sql`SELECT action,
      object_type AS "objectType", after FROM audit_logs
    WHERE object_id = ${packageId}::uuid ORDER BY created_at, id`);
const packageCount = async (customerId: string) =>
  (
    await inTenant<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM customer_packages WHERE customer_id = ${customerId}`,
    )
  )[0]!.n;

const setPlan = (plan: string) =>
  asOwnerTenant(w.ta, (client) =>
    client.query('UPDATE subscriptions SET plan_id = $2 WHERE tenant_id = $1', [w.ta, plan]),
  );

beforeAll(async () => {
  w = await buildProfileWorld('customer-packages');
  planId = await createTestPlan(3, 10, { features: [PLAN_FEATURE_CUSTOMER_APP] });
  barePlanId = await createTestPlan(3, 10);
  for (const tenantId of [w.ta, w.tb])
    await insertSubscription(tenantId, { planId, branchQuota: 3, userQuota: 10 });
  services = [uuidv7(), uuidv7()];
  [archivedService, foreignService, archivedBranch, foreignBranch] = [
    uuidv7(),
    uuidv7(),
    uuidv7(),
    uuidv7(),
  ];
  await withTenant(w.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes,
        cleanup_minutes, status, archived_at) VALUES
      (${services[0]}, ${w.ta}, 'Massage', 30, 0, 'active', NULL),
      (${services[1]}, ${w.ta}, 'Facial', 30, 0, 'active', NULL),
      (${archivedService}, ${w.ta}, 'Old', 30, 0, 'archived', now())`);
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name, status, archived_at)
      VALUES (${archivedBranch}, ${w.ta}, 'Closed', 'archived', now())`);
    // editB also manages packages, but only at branch B.
    await tx.execute(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
      SELECT ${w.ta}, role_id, 'customer.package', 'branch' FROM user_branch_roles
      WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.editB.userId}`);
  });
  await withTenant(w.tb, async (tx) => {
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes,
        cleanup_minutes) VALUES (${foreignService}, ${w.tb}, 'Foreign', 30, 0)`);
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name)
      VALUES (${foreignBranch}, ${w.tb}, 'Foreign 2')`);
  });
}, 60_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('customer package routes', () => {
  it('owner creates two services and reads them back (201/200, totals, no-store)', async () => {
    const reply = await create('owner', w.k.kB, {
      branchId: w.B,
      expiresOn: '2999-01-31',
      referencePriceVnd: 1_500_000,
      internalNote: 'Ghi chu',
      items: [line(services[0], 5), line(services[1], 3)],
    });
    const created = parsed(reply, 201);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(created).toMatchObject({
      title: 'Goi cham soc',
      branchId: w.B,
      branchName: 'Branch B',
      expiresOn: '2999-01-31',
      referencePriceVnd: 1_500_000,
      internalNote: 'Ghi chu',
      status: 'active',
      displayStatus: 'active',
      cancelReason: null,
      version: 1,
      createdBy: w.actors.owner.userId,
      totalSessions: 8,
      usedSessions: 0,
      remainingSessions: 8,
      nearEmpty: false,
    });
    expect(created.items).toMatchObject([
      { serviceId: services[0], serviceName: 'Massage', sessionsIncluded: 5, used: 0 },
      { serviceId: services[1], serviceName: 'Facial', sessionsIncluded: 3, remaining: 3 },
    ]);
    const read = await get('owner', w.k.kB, created.id);
    expect(read.headers['cache-control']).toBe('no-store');
    expect(parsed(read)).toEqual(created);
  });

  it('refuses without the permission (403) on every write and without customer.view on read', async () => {
    const pkg = await made();
    for (const key of ['ktvB', 'doctor'] as const) {
      expect(codeOf(await create(key, w.k.kB))).toBe('403 PERMISSION_DENIED');
      expect(codeOf(await patch(key, w.k.kB, pkg.id, { version: 1, title: 'X' }))).toBe(
        '403 PERMISSION_DENIED',
      );
      expect(codeOf(await cancel(key, w.k.kB, pkg.id))).toBe('403 PERMISSION_DENIED');
    }
    expect(codeOf(await get('chatOnly', w.k.kB, pkg.id))).toBe('403 PERMISSION_DENIED');
    expect((await get('ktvB', w.k.kB, pkg.id)).status).toBe(200);
  });

  it('a plan without the customer app answers 403 PORTAL_DISABLED on all four routes', async () => {
    const pkg = await made();
    await setPlan(barePlanId);
    try {
      const replies = [
        await create('owner', w.k.kB),
        await get('owner', w.k.kB, pkg.id),
        await patch('owner', w.k.kB, pkg.id, { version: 1, title: 'X' }),
        await cancel('owner', w.k.kB, pkg.id),
      ];
      for (const reply of replies) expect(codeOf(reply)).toBe('403 PORTAL_DISABLED');
    } finally {
      await setPlan(planId);
    }
  });

  it('a Sale serves an assigned customer and gets 404 for another one', async () => {
    const created = parsed(await create('saleB', w.k.kSale, { branchId: w.B }), 201);
    expect((await get('saleB', w.k.kSale, created.id)).status).toBe(200);
    expect(
      parsed(await patch('saleB', w.k.kSale, created.id, { version: 1, title: 'Moi' })).version,
    ).toBe(2);
    expect(
      (await cancel('saleB', w.k.kSale, created.id, { reason: 'Huy', version: 2 })).status,
    ).toBe(200);
    expect(codeOf(await create('saleB', w.k.kB))).toBe('404 NOT_FOUND');
  });

  it('a branch-scoped editor writes only packages of covered branches, reads them all', async () => {
    const atC = await made(w.k.kB, { branchId: w.C });
    const atB = parsed(await create('editB', w.k.kB, { branchId: w.B }), 201);
    expect((await create('editB', w.k.kB)).status).toBe(201);
    expect(codeOf(await create('editB', w.k.kB, { branchId: w.C }))).toBe('404 NOT_FOUND');
    // Coverage comes before availability.
    expect(codeOf(await create('editB', w.k.kB, { branchId: uuidv7() }))).toBe('404 NOT_FOUND');
    expect((await get('editB', w.k.kB, atC.id)).status).toBe(200);
    expect(codeOf(await patch('editB', w.k.kB, atC.id, { version: 1, title: 'X' }))).toBe(
      '404 NOT_FOUND',
    );
    expect(codeOf(await patch('editB', w.k.kB, atC.id, { version: 1, branchId: w.B }))).toBe(
      '404 NOT_FOUND',
    );
    expect(codeOf(await cancel('editB', w.k.kB, atC.id))).toBe('404 NOT_FOUND');
    expect(codeOf(await patch('editB', w.k.kB, atB.id, { version: 1, branchId: w.C }))).toBe(
      '404 NOT_FOUND',
    );
    expect((await patch('editB', w.k.kB, atB.id, { version: 1, title: 'Y' })).status).toBe(200);
  });

  it("another tenant, another customer's package and malformed ids give the same 404 body", async () => {
    const pkg = await made();
    const change = { version: 1, title: 'X' };
    // One body per route: the problem `instance` is the route template.
    const groups = [
      [
        await get('ownerT2', w.k.kB, pkg.id),
        await get('owner', w.k.kForeign, pkg.id),
        await get('owner', w.k.kC, pkg.id),
        await get('owner', w.k.kB, 'not-a-uuid'),
        await get('owner', 'not-a-uuid', pkg.id),
        await get('owner', w.k.kB, uuidv7()),
      ],
      [
        await patch('ownerT2', w.k.kB, pkg.id, change),
        await patch('owner', w.k.kC, pkg.id, change),
      ],
      [
        await cancel('ownerT2', w.k.kB, pkg.id),
        await cancel('owner', w.k.kC, pkg.id),
        await cancel('owner', w.k.kB, 'not-a-uuid'),
      ],
      [await create('ownerT2', w.k.kB), await create('owner', w.k.kForeign)],
    ];
    for (const misses of groups) {
      for (const reply of misses) expect(reply.status, reply.text).toBe(404);
      const bodies = misses.map((reply) => problemOf(reply.text));
      for (const other of bodies.slice(1)) expect(other).toEqual(bodies[0]);
    }
    expect(parsed(await get('owner', w.k.kB, pkg.id)).version).toBe(1);
  });

  it('a merged customer id resolves to the kept profile', async () => {
    const created = await made(w.k.kMerged);
    expect((await get('owner', w.k.kB, created.id)).status).toBe(200);
    expect((await get('owner', w.k.kMerged, created.id)).status).toBe(200);
    const [row] = await inTenant<{ customerId: string }>(
      sql`SELECT customer_id AS "customerId" FROM customer_packages WHERE id = ${created.id}`,
    );
    expect(row!.customerId).toBe(w.k.kB);
  });

  it.each<[string, () => Record<string, unknown>]>([
    ['11 items', () => ({ items: Array.from({ length: 11 }, () => line(uuidv7())) })],
    ['a line price', () => ({ items: [{ ...line(), priceVnd: 1 }] })],
    ['a duplicate service', () => ({ items: [line(), line()] })],
    ['0 sessions', () => ({ items: [line(services[0], 0)] })],
    ['101 sessions', () => ({ items: [line(services[0], 101)] })],
    ['a past expiresOn', () => ({ expiresOn: PAST })],
    ['an unknown field', () => ({ orderId: uuidv7() })],
  ])('%s answers 400 and writes nothing', async (_name, over) => {
    const before = await packageCount(w.k.kB);
    expect(codeOf(await create('owner', w.k.kB, over()))).toBe('400 BAD_REQUEST');
    expect(await packageCount(w.k.kB)).toBe(before);
  });

  it('an archived or foreign service or branch answers 422', async () => {
    const before = await packageCount(w.k.kB);
    for (const serviceId of [archivedService, foreignService])
      expect(codeOf(await create('owner', w.k.kB, { items: [line(serviceId)] }))).toBe(
        '422 PACKAGE_SERVICE_UNAVAILABLE',
      );
    for (const branchId of [archivedBranch, foreignBranch])
      expect(codeOf(await create('owner', w.k.kB, { branchId }))).toBe('422 BRANCH_UNAVAILABLE');
    expect(await packageCount(w.k.kB)).toBe(before);
    const pkg = await made();
    expect(
      codeOf(await patch('owner', w.k.kB, pkg.id, { version: 1, branchId: archivedBranch })),
    ).toBe('422 BRANCH_UNAVAILABLE');
    expect(
      codeOf(await patch('owner', w.k.kB, pkg.id, { version: 1, items: [line(archivedService)] })),
    ).toBe('422 PACKAGE_SERVICE_UNAVAILABLE');
  });

  it('a stale version is 409 and only one of two concurrent edits wins', async () => {
    const pkg = await made();
    expect(codeOf(await patch('owner', w.k.kB, pkg.id, { version: 2, title: 'X' }))).toBe(
      '409 VERSION_CONFLICT',
    );
    expect(codeOf(await cancel('owner', w.k.kB, pkg.id, { reason: 'Huy', version: 2 }))).toBe(
      '409 VERSION_CONFLICT',
    );
    const replies = await Promise.all(
      ['A', 'B'].map((title) => patch('owner', w.k.kB, pkg.id, { version: 1, title })),
    );
    expect(replies.map((reply) => reply.status).sort()).toEqual([200, 409]);
    expect(parsed(await get('owner', w.k.kB, pkg.id)).version).toBe(2);
  });

  it('edits replace the items; an unchanged edit writes nothing', async () => {
    const pkg = await made(w.k.kB, { expiresOn: '2999-01-31' });
    const same = parsed(
      await patch('owner', w.k.kB, pkg.id, {
        version: 1,
        title: pkg.title,
        branchId: null,
        expiresOn: '2999-01-31',
        items: [line()],
      }),
    );
    expect(same.version).toBe(1);
    expect((await audits(pkg.id)).map((a) => a.action)).toEqual(['customer.package_created']);
    const changed = parsed(
      await patch('owner', w.k.kB, pkg.id, {
        version: 1,
        title: pkg.title,
        expiresOn: null,
        items: [line(services[1], 2)],
      }),
    );
    expect(changed).toMatchObject({ version: 2, expiresOn: null, totalSessions: 2 });
    expect(changed.items).toMatchObject([{ serviceId: services[1], sessionsIncluded: 2 }]);
    expect((await audits(pkg.id))[1]).toMatchObject({
      action: 'customer.package_updated',
      after: { customerId: w.k.kB, fields: ['expires_on', 'items'] },
    });
  });

  it('an unchanged past expiresOn does not block another edit', async () => {
    const pkg = await made();
    await inTenant(sql`UPDATE customer_packages SET expires_on = ${PAST} WHERE id = ${pkg.id}`);
    const edited = parsed(
      await patch('owner', w.k.kB, pkg.id, { version: 1, title: 'Moi', expiresOn: PAST }),
    );
    expect(edited).toMatchObject({ expiresOn: PAST, displayStatus: 'expired' });
    expect(
      codeOf(await patch('owner', w.k.kB, pkg.id, { version: 2, expiresOn: '2020-01-02' })),
    ).toBe('400 BAD_REQUEST');
  });

  it('a used package keeps its items (409 PACKAGE_IN_USE) but the title may change', async () => {
    const pkg = await made();
    await useOne(pkg);
    expect(
      codeOf(await patch('owner', w.k.kB, pkg.id, { version: 1, items: [line(services[1])] })),
    ).toBe('409 PACKAGE_IN_USE');
    const edited = parsed(
      await patch('owner', w.k.kB, pkg.id, { version: 1, title: 'Moi', items: [line()] }),
    );
    expect(edited).toMatchObject({ title: 'Moi', usedSessions: 1, remainingSessions: 4 });
    expect(edited.items).toMatchObject([{ used: 1, remaining: 4 }]);
  });

  it('a priced package keeps its lines and price (409 PACKAGE_PRICED)', async () => {
    const pkg = await made();
    // spa_app may set price_vnd on INSERT only: seed it as the owner.
    await asOwnerTenant(w.ta, (client) =>
      client.query('UPDATE customer_package_items SET price_vnd = 1000 WHERE package_id = $1', [
        pkg.id,
      ]),
    );
    for (const changes of [{ items: [line(services[1])] }, { referencePriceVnd: 1 }])
      expect(codeOf(await patch('owner', w.k.kB, pkg.id, { version: 1, ...changes }))).toBe(
        '409 PACKAGE_PRICED',
      );
    const same = parsed(
      await patch('owner', w.k.kB, pkg.id, {
        version: 1,
        items: [line()],
        referencePriceVnd: null,
      }),
    );
    expect(same.version).toBe(1);
    expect(same.items[0]!.priceVnd).toBe(1000);
    const renamed = parsed(await patch('owner', w.k.kB, pkg.id, { version: 1, title: 'Moi' }));
    expect(renamed.items[0]!.priceVnd).toBe(1000);
  });

  it('a template package cannot be edited to six lines', async () => {
    const pkg = await made();
    const templateId = uuidv7();
    await asOwnerTenant(w.ta, async (client) => {
      await client.query(
        `INSERT INTO service_packages (id, tenant_id, name, created_by, updated_by)
         VALUES ($1, $2, 'Six lines', $3, $3)`,
        [templateId, w.ta, w.actors.owner.userId],
      );
      await client.query('UPDATE customer_packages SET catalog_package_id = $2 WHERE id = $1', [
        pkg.id,
        templateId,
      ]);
    });
    const items = Array.from({ length: 6 }, () => line(uuidv7()));
    expect(codeOf(await patch('owner', w.k.kB, pkg.id, { version: 1, items }))).toBe(
      '400 BAD_REQUEST',
    );
  });

  it('cancel records the reason; a cancelled package refuses every write', async () => {
    const pkg = await made();
    const cancelled = parsed(await cancel('owner', w.k.kB, pkg.id));
    expect(cancelled).toMatchObject({
      status: 'cancelled',
      displayStatus: 'cancelled',
      cancelReason: 'Khach doi y',
      version: 2,
    });
    expect(codeOf(await patch('owner', w.k.kB, pkg.id, { version: 2, title: 'X' }))).toBe(
      '409 PACKAGE_NOT_ACTIVE',
    );
    expect(codeOf(await cancel('owner', w.k.kB, pkg.id, { reason: 'Huy', version: 2 }))).toBe(
      '409 PACKAGE_NOT_ACTIVE',
    );
    expect((await get('owner', w.k.kB, pkg.id)).status).toBe(200);
  });

  it('phones in the title, note and cancel reason are masked in every answer', async () => {
    const phone = '0912345678';
    const created = await create('owner', w.k.kB, {
      title: `Goi ${phone}`,
      internalNote: `Lien he ${phone}`,
    });
    const pkg = parsed(created, 201);
    const cancelled = await cancel('owner', w.k.kB, pkg.id, {
      reason: `Goi lai ${phone}`,
      version: 1,
    });
    const read = await get('owner', w.k.kB, pkg.id);
    for (const reply of [created, cancelled, read]) expect(reply.text).not.toContain(phone);
    expect(parsed(read).title).toContain('xxx');
  });

  it('audits each write in the same transaction with ids, counts and field names only', async () => {
    const pkg = await made(w.k.kB, { title: 'Bi mat', internalNote: 'Rieng tu' });
    await patch('owner', w.k.kB, pkg.id, { version: 1, internalNote: 'Khac' });
    await cancel('owner', w.k.kB, pkg.id, { reason: 'Ly do rieng', version: 2 });
    const rows = await audits(pkg.id);
    expect(rows.map((r) => [r.action, r.objectType])).toEqual([
      ['customer.package_created', 'customer_package'],
      ['customer.package_updated', 'customer_package'],
      ['customer.package_cancelled', 'customer_package'],
    ]);
    expect(rows.map((r) => r.after)).toEqual([
      { customerId: w.k.kB, branchId: null, itemCount: 1, totalSessions: 5 },
      { customerId: w.k.kB, fields: ['internal_note'] },
      { customerId: w.k.kB },
    ]);
  });

  it('an audit failure is 500 and writes nothing', async () => {
    const pkg = await made();
    const before = await packageCount(w.k.kB);
    const original = AuditWriter.prototype.record;
    const spy = vi.spyOn(AuditWriter.prototype, 'record').mockImplementation(function (
      this: AuditWriter,
      ...args: Parameters<AuditWriter['record']>
    ) {
      if (args[1].action.startsWith('customer.package_')) throw new Error('AUDIT_DOWN');
      return original.apply(this, args);
    });
    try {
      expect((await create('owner', w.k.kB)).status).toBe(500);
      expect((await patch('owner', w.k.kB, pkg.id, { version: 1, title: 'X' })).status).toBe(500);
      expect((await cancel('owner', w.k.kB, pkg.id)).status).toBe(500);
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      spy.mockRestore();
    }
    expect(await packageCount(w.k.kB)).toBe(before);
    expect(parsed(await get('owner', w.k.kB, pkg.id))).toMatchObject({
      title: pkg.title,
      status: 'active',
      version: 1,
    });
  });
});

describe('customer package list and usage routes', () => {
  const usageIds = async (packageId: string) =>
    (
      await inTenant<{ id: string }>(
        sql`SELECT id FROM customer_package_usages WHERE package_id = ${packageId}
          ORDER BY created_at, id`,
      )
    ).map((row) => row.id);
  const usageCount = async (packageId: string) => (await usageIds(packageId)).length;

  it('lists newest first with limit=1 paging: no gap, no repeat, last cursor null, cancelled shown', async () => {
    const first = await made();
    const second = await made();
    const third = await made();
    await cancel('owner', w.k.kB, second.id);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const query = `?limit=1${cursor === null ? '' : `&cursor=${cursor}`}`;
      const reply = await listPackages('owner', w.k.kB, query);
      expect(reply.status, reply.text).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      const page = customerPackageListSchema.parse(json(reply.text));
      expect(page.items.length).toBeLessThanOrEqual(1);
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    const stored = await inTenant<{ id: string }>(
      sql`SELECT id FROM customer_packages WHERE customer_id = ${w.k.kB}
        ORDER BY created_at DESC, id DESC`,
    );
    expect(seen).toEqual(stored.map((row) => row.id));
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.indexOf(third.id)).toBeLessThan(seen.indexOf(second.id));
    expect(seen.indexOf(second.id)).toBeLessThan(seen.indexOf(first.id));
    const all = customerPackageListSchema.parse(
      json((await listPackages('owner', w.k.kB, '?limit=50')).text),
    );
    expect(all.items.find((item) => item.id === second.id)?.status).toBe('cancelled');
  });

  it.each(['?cursor=not-a-cursor', '?limit=51', '?limit=0', '?foo=1'])(
    'list and usages refuse the query %s with 400',
    async (query) => {
      const pkg = await made();
      expect(codeOf(await listPackages('owner', w.k.kB, query))).toBe('400 BAD_REQUEST');
      expect(codeOf(await listUsages('owner', w.k.kB, pkg.id, query))).toBe('400 BAD_REQUEST');
    },
  );

  it('list and usages need customer.view and a customer in scope; other tenants and customers are 404', async () => {
    const pkg = await made();
    expect(codeOf(await listPackages('chatOnly', w.k.kB))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await listUsages('chatOnly', w.k.kB, pkg.id))).toBe('403 PERMISSION_DENIED');
    // One body per route: the problem `instance` is the route template.
    const groups = [
      [
        await listPackages('saleB', w.k.kB),
        await listPackages('ownerT2', w.k.kB),
        await listPackages('owner', 'not-a-uuid'),
      ],
      [
        await listUsages('saleB', w.k.kB, pkg.id),
        await listUsages('ownerT2', w.k.kB, pkg.id),
        await listUsages('owner', w.k.kC, pkg.id),
        await listUsages('owner', w.k.kB, 'not-a-uuid'),
        await listUsages('owner', w.k.kB, uuidv7()),
      ],
    ];
    for (const misses of groups) {
      for (const reply of misses) expect(reply.status, reply.text).toBe(404);
      const bodies = misses.map((reply) => problemOf(reply.text));
      for (const other of bodies.slice(1)) expect(other).toEqual(bodies[0]);
    }
    expect((await listPackages('ktvB', w.k.kB)).status).toBe(200);
  });

  it('a plan without the customer app answers 403 PORTAL_DISABLED on the new routes', async () => {
    const pkg = await made();
    await setPlan(barePlanId);
    try {
      const replies = [
        await listPackages('owner', w.k.kB),
        await listUsages('owner', w.k.kB, pkg.id),
        await useSession('owner', w.k.kB, pkg),
        await reverseUsage('owner', w.k.kB, pkg.id, uuidv7()),
      ];
      for (const reply of replies) expect(codeOf(reply)).toBe('403 PORTAL_DISABLED');
    } finally {
      await setPlan(planId);
    }
  });

  it('usages show reversed, the actor name and the reason with phones masked', async () => {
    const phone = '0912345678';
    const pkg = await made();
    parsed(await useSession('owner', w.k.kB, pkg, { reason: `Goi ${phone}` }), 201);
    const [usage] = customerPackageUsageListSchema.parse(
      json((await listUsages('owner', w.k.kB, pkg.id)).text),
    ).items;
    expect(usage).toMatchObject({
      itemId: pkg.items[0]!.id,
      serviceName: 'Massage',
      kind: 'manual_use',
      appointmentId: null,
      reversesUsageId: null,
      reversed: false,
      actorUserId: w.actors.owner.userId,
    });
    const [owner] = await inTenant<{ name: string }>(
      sql`SELECT full_name AS name FROM users WHERE id = ${w.actors.owner.userId}`,
    );
    expect(usage!.actorName).toBe(owner!.name);
    expect(usage!.reason).toContain('xxx');
    const reversal = await reverseUsage('owner', w.k.kB, pkg.id, usage!.id);
    expect(reversal.status, reversal.text).toBe(201);
    const reply = await listUsages('owner', w.k.kB, pkg.id);
    expect(reply.text).not.toContain(phone);
    const page = customerPackageUsageListSchema.parse(json(reply.text));
    expect(page.nextCursor).toBeNull();
    expect(page.items).toMatchObject([
      { kind: 'manual_reversal', reversesUsageId: usage!.id, reversed: false },
      { id: usage!.id, kind: 'manual_use', reversed: true },
    ]);
    const paged = customerPackageUsageListSchema.parse(
      json((await listUsages('owner', w.k.kB, pkg.id, '?limit=1')).text),
    );
    expect(paged.items).toHaveLength(1);
    expect(paged.nextCursor).not.toBeNull();
  });

  it('owner and an assigned Sale take a session (201, used + 1, version + 1, audit without the reason)', async () => {
    const pkg = await made();
    const used = parsed(await useSession('owner', w.k.kB, pkg, { reason: 'Ly do rieng' }), 201);
    expect(used).toMatchObject({ usedSessions: 1, remainingSessions: 4, version: 2 });
    expect(used.items[0]).toMatchObject({ used: 1, remaining: 4 });
    const [usageId] = await usageIds(pkg.id);
    const rows = await audits(pkg.id);
    expect(rows.map((row) => row.action)).toEqual([
      'customer.package_created',
      'customer.package_adjusted',
    ]);
    expect(rows[1]).toMatchObject({
      objectType: 'customer_package',
      after: {
        customerId: w.k.kB,
        itemId: pkg.items[0]!.id,
        usageId,
        kind: 'manual_use',
        reversesUsageId: null,
      },
    });
    expect(JSON.stringify(rows[1]!.after)).not.toContain('Ly do rieng');

    const mine = parsed(await create('saleB', w.k.kSale, { branchId: w.B }), 201);
    expect(parsed(await useSession('saleB', w.k.kSale, mine), 201)).toMatchObject({
      usedSessions: 1,
      version: 2,
    });
  });

  it('use refuses a view-only user, a Sale on an unassigned customer, a branch editor on another branch and a revoked permission', async () => {
    const pkg = await made();
    const atC = await made(w.k.kB, { branchId: w.C });
    expect(codeOf(await useSession('ktvB', w.k.kB, pkg))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await useSession('saleB', w.k.kB, pkg))).toBe('404 NOT_FOUND');
    expect(codeOf(await useSession('ownerT2', w.k.kB, pkg))).toBe('404 NOT_FOUND');
    expect(codeOf(await useSession('owner', w.k.kC, pkg))).toBe('404 NOT_FOUND');
    expect(codeOf(await useSession('editB', w.k.kB, atC))).toBe('404 NOT_FOUND');
    expect(await usageCount(pkg.id)).toBe(0);
    expect(await usageCount(atC.id)).toBe(0);

    await inTenant(sql`DELETE FROM role_permissions WHERE tenant_id = ${w.ta}
      AND permission_key = 'customer.package' AND role_id IN (SELECT role_id FROM user_branch_roles
        WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.editB.userId})`);
    try {
      expect(codeOf(await useSession('editB', w.k.kB, pkg))).toBe('403 PERMISSION_DENIED');
    } finally {
      await inTenant(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
        SELECT ${w.ta}, role_id, 'customer.package', 'branch' FROM user_branch_roles
        WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.editB.userId}`);
    }
    expect(await usageCount(pkg.id)).toBe(0);
  });

  it("use refuses another package's line (404), a bad body (400), an exhausted, cancelled or expired package (409)", async () => {
    const pkg = await made(w.k.kB, { items: [line(services[0], 1)] });
    const other = await made();
    expect(codeOf(await useSession('owner', w.k.kB, pkg, { itemId: other.items[0]!.id }))).toBe(
      '404 NOT_FOUND',
    );
    expect(codeOf(await useSession('owner', w.k.kB, pkg, { itemId: uuidv7() }))).toBe(
      '404 NOT_FOUND',
    );
    for (const over of [{ reason: '' }, { itemId: 'x' }, { extra: 1 }])
      expect(codeOf(await useSession('owner', w.k.kB, pkg, over))).toBe('400 BAD_REQUEST');
    // The last session completes the package; one more is exhausted.
    expect(parsed(await useSession('owner', w.k.kB, pkg), 201)).toMatchObject({
      status: 'completed',
      remainingSessions: 0,
    });
    expect(codeOf(await useSession('owner', w.k.kB, pkg))).toBe('409 PACKAGE_EXHAUSTED');

    const cancelled = await made();
    await cancel('owner', w.k.kB, cancelled.id);
    expect(codeOf(await useSession('owner', w.k.kB, cancelled))).toBe('409 PACKAGE_NOT_ACTIVE');
    const expired = await made();
    await inTenant(sql`UPDATE customer_packages SET expires_on = ${PAST} WHERE id = ${expired.id}`);
    expect(codeOf(await useSession('owner', w.k.kB, expired))).toBe('409 PACKAGE_NOT_ACTIVE');
    expect(await usageCount(other.id)).toBe(0);
    expect(await usageCount(cancelled.id)).toBe(0);
    expect(await usageCount(expired.id)).toBe(0);
  });

  it('two concurrent uses of the last session: one 201, one 409', async () => {
    const pkg = await made(w.k.kB, { items: [line(services[0], 1)] });
    const replies = await Promise.all([
      useSession('owner', w.k.kB, pkg),
      useSession('owner', w.k.kB, pkg),
    ]);
    expect(replies.map((reply) => reply.status).sort()).toEqual([201, 409]);
    expect(await usageCount(pkg.id)).toBe(1);
    expect(parsed(await get('owner', w.k.kB, pkg.id))).toMatchObject({ usedSessions: 1 });
  });

  it('reverse gives the session back (completed -> active); again, or a reversal of a reversal, is 409', async () => {
    const pkg = await made(w.k.kB, { items: [line(services[0], 1)] });
    parsed(await useSession('owner', w.k.kB, pkg), 201);
    const [usageId] = await usageIds(pkg.id);
    const back = parsed(await reverseUsage('owner', w.k.kB, pkg.id, usageId!), 201);
    expect(back).toMatchObject({ status: 'active', usedSessions: 0, remainingSessions: 1 });
    expect(back.version).toBe(3);
    const ids = await usageIds(pkg.id);
    expect(ids).toHaveLength(2);
    expect(codeOf(await reverseUsage('owner', w.k.kB, pkg.id, usageId!))).toBe(
      '409 PACKAGE_USAGE_ALREADY_REVERSED',
    );
    expect(codeOf(await reverseUsage('owner', w.k.kB, pkg.id, ids[1]!))).toBe(
      '409 PACKAGE_USAGE_NOT_REVERSIBLE',
    );
    expect(await usageCount(pkg.id)).toBe(2);
    const rows = await audits(pkg.id);
    expect(rows[rows.length - 1]).toMatchObject({
      action: 'customer.package_adjusted',
      after: {
        customerId: w.k.kB,
        itemId: pkg.items[0]!.id,
        usageId: ids[1],
        kind: 'manual_reversal',
        reversesUsageId: usageId,
      },
    });
    expect(JSON.stringify(rows[rows.length - 1]!.after)).not.toContain('Nhap nham');
  });

  it('reverse refuses a usage of another package (404), a bad body (400), no permission (403), another tenant (404) and a cancelled package (409)', async () => {
    const pkg = await made();
    const other = await made();
    parsed(await useSession('owner', w.k.kB, pkg), 201);
    parsed(await useSession('owner', w.k.kB, other), 201);
    const [usageId] = await usageIds(pkg.id);
    const [otherUsage] = await usageIds(other.id);
    expect(codeOf(await reverseUsage('owner', w.k.kB, pkg.id, otherUsage!))).toBe('404 NOT_FOUND');
    expect(codeOf(await reverseUsage('owner', w.k.kB, pkg.id, uuidv7()))).toBe('404 NOT_FOUND');
    expect(codeOf(await reverseUsage('owner', w.k.kB, pkg.id, 'not-a-uuid'))).toBe('404 NOT_FOUND');
    expect(codeOf(await reverseUsage('owner', w.k.kB, pkg.id, usageId!, { reason: '' }))).toBe(
      '400 BAD_REQUEST',
    );
    expect(codeOf(await reverseUsage('owner', w.k.kB, pkg.id, usageId!, { version: 1 }))).toBe(
      '400 BAD_REQUEST',
    );
    expect(codeOf(await reverseUsage('ktvB', w.k.kB, pkg.id, usageId!))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect(codeOf(await reverseUsage('saleB', w.k.kB, pkg.id, usageId!))).toBe('404 NOT_FOUND');
    expect(codeOf(await reverseUsage('ownerT2', w.k.kB, pkg.id, usageId!))).toBe('404 NOT_FOUND');
    expect(codeOf(await reverseUsage('owner', w.k.kC, pkg.id, usageId!))).toBe('404 NOT_FOUND');
    expect(await usageCount(pkg.id)).toBe(1);
    await cancel('owner', w.k.kB, other.id, { reason: 'Huy', version: 2 });
    expect(codeOf(await reverseUsage('owner', w.k.kB, other.id, otherUsage!))).toBe(
      '409 PACKAGE_NOT_ACTIVE',
    );
  });

  it('an audit failure on use or reverse is 500 and writes nothing', async () => {
    const pkg = await made();
    parsed(await useSession('owner', w.k.kB, pkg), 201);
    const [usageId] = await usageIds(pkg.id);
    const original = AuditWriter.prototype.record;
    const spy = vi.spyOn(AuditWriter.prototype, 'record').mockImplementation(function (
      this: AuditWriter,
      ...args: Parameters<AuditWriter['record']>
    ) {
      if (args[1].action.startsWith('customer.package_')) throw new Error('AUDIT_DOWN');
      return original.apply(this, args);
    });
    try {
      expect((await useSession('owner', w.k.kB, pkg)).status).toBe(500);
      expect((await reverseUsage('owner', w.k.kB, pkg.id, usageId!)).status).toBe(500);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
    expect(await usageCount(pkg.id)).toBe(1);
    expect(parsed(await get('owner', w.k.kB, pkg.id))).toMatchObject({
      usedSessions: 1,
      version: 2,
    });
  });
});

describe('an expired package is closed (S31-04)', () => {
  /** A package with one of five sessions used, then closed by the expiry core. */
  async function closed(over: Record<string, unknown> = {}) {
    const pkg = await made(w.k.kB, over);
    parsed(await useSession('owner', w.k.kB, pkg), 201);
    await inTenant(
      sql`UPDATE customer_packages SET expires_on = ${PAST}::date WHERE id = ${pkg.id}::uuid`,
    );
    const result = await withTenant(w.ta, (tx) => expirePackage(tx, pkg.id, '2020-01-02'));
    expect(result.status).toBe('expired');
    return parsed(await get('owner', w.k.kB, pkg.id));
  }
  const usagesBody = async (packageId: string) =>
    customerPackageUsageListSchema.parse(json((await listUsages('owner', w.k.kB, packageId)).text))
      .items;

  it('reads nothing left, the used count and the sessions of the expiry row', async () => {
    const pkg = await closed();
    expect(pkg).toMatchObject({
      status: 'expired',
      displayStatus: 'expired',
      usedSessions: 1,
      remainingSessions: 0,
      nearEmpty: false,
    });
    expect(pkg.items[0]).toMatchObject({ used: 1, remaining: 0 });
    const usages = await usagesBody(pkg.id);
    expect(usages.map((u) => [u.kind, u.sessions])).toEqual(
      expect.arrayContaining([
        ['expiry', 4],
        ['manual_use', null],
      ]),
    );
    expect(usages).toHaveLength(2);
  });

  it('refuses use, reversal, a new expiry and cancel: 403, 404, 404 and then 409', async () => {
    const pkg = await closed({ branchId: w.C });
    const usageId = (await usagesBody(pkg.id)).find((u) => u.kind === 'manual_use')!.id;
    const writes: ((key: Key) => ReturnType<typeof request>)[] = [
      (key) => useSession(key, w.k.kB, pkg),
      (key) => reverseUsage(key, w.k.kB, pkg.id, usageId),
      (key) => patch(key, w.k.kB, pkg.id, { version: pkg.version, expiresOn: '2999-01-01' }),
      (key) => cancel(key, w.k.kB, pkg.id, { reason: 'Huy', version: pkg.version }),
    ];
    for (const write of writes) {
      expect(codeOf(await write('ktvB'))).toBe('403 PERMISSION_DENIED');
      // editB covers branch B only; this package belongs to branch C.
      expect(codeOf(await write('editB'))).toBe('404 NOT_FOUND');
      expect(codeOf(await write('ownerT2'))).toBe('404 NOT_FOUND');
      expect(codeOf(await write('owner'))).toBe('409 PACKAGE_NOT_ACTIVE');
    }
    expect(parsed(await get('owner', w.k.kB, pkg.id))).toEqual(pkg);
  });

  it('refuses new lines (409) but takes a new title', async () => {
    const pkg = await closed();
    expect(
      codeOf(
        await patch('owner', w.k.kB, pkg.id, {
          version: pkg.version,
          items: [line(services[1], 2)],
        }),
      ),
    ).toBe('409 PACKAGE_NOT_ACTIVE');
    const renamed = parsed(
      await patch('owner', w.k.kB, pkg.id, { version: pkg.version, title: 'Ten moi' }),
    );
    expect(renamed).toMatchObject({ title: 'Ten moi', status: 'expired', remainingSessions: 0 });
  });
});

// S25-07: create from a catalogue template (snapshot), the picker route, 4 permission cases.
describe('customer packages from a catalogue template (S25-07)', () => {
  type TemplateOptions = {
    name?: string;
    price?: number | null;
    lines?: [string, number][];
    tenant?: string;
    ownerId?: string;
    archive?: boolean;
  };
  /** Inserts a catalogue package (items first, archive last: the guards refuse the other order). */
  let templateSeq = 0;
  async function template(options: TemplateOptions = {}): Promise<string> {
    const id = uuidv7();
    const tenant = options.tenant ?? w.ta;
    const ownerId = options.ownerId ?? w.actors.owner.userId;
    const lines = options.lines ?? [
      [services[0], 10],
      [services[1], 2],
    ];
    await asOwnerTenant(tenant, async (c) => {
      await c.query(
        `INSERT INTO service_packages (id, tenant_id, name, reference_price_vnd, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $5)`,
        [
          id,
          tenant,
          options.name ?? `Goi mau ${++templateSeq}`,
          options.price === undefined ? 2_000_000 : options.price,
          ownerId,
        ],
      );
      for (const [serviceId, sessions] of lines)
        await c.query(
          `INSERT INTO service_package_items (id, tenant_id, package_id, service_id, sessions_included)
           VALUES ($1, $2, $3, $4, $5)`,
          [uuidv7(), tenant, id, serviceId, sessions],
        );
      if (options.archive)
        await c.query(
          `UPDATE service_packages SET status = 'archived', archived_at = now() WHERE id = $1`,
          [id],
        );
    });
    return id;
  }
  const fromTemplate = (
    key: Key,
    customerId: string,
    catalogPackageId: string,
    over: Record<string, unknown> = {},
  ) => request(w, key, 'POST', base(customerId), { catalogPackageId, ...over });
  const stored = async (packageId: string) => {
    const [row] = await inTenant<{
      title: string;
      price: number | null;
      catalogId: string | null;
    }>(sql`SELECT title, reference_price_vnd::float8 AS price,
        catalog_package_id::text AS "catalogId" FROM customer_packages WHERE id = ${packageId}::uuid`);
    return row;
  };
  const itemsOf = (packageId: string) =>
    inTenant<{ serviceId: string; sessions: number }>(
      sql`SELECT service_id::text AS "serviceId", sessions_included AS sessions
        FROM customer_package_items WHERE package_id = ${packageId}::uuid
        ORDER BY created_at, id`,
    );
  const rowCounts = async () =>
    (
      await inTenant<{ packages: number; items: number; audits: number }>(sql`SELECT
        (SELECT count(*)::int FROM customer_packages) AS packages,
        (SELECT count(*)::int FROM customer_package_items) AS items,
        (SELECT count(*)::int FROM audit_logs) AS audits`)
    )[0]!;
  // Facial (2 sessions) sorts before Massage (10) in catalogue order.
  const TEMPLATE_LINES = (): [string, number][] => [
    [services[1], 2],
    [services[0], 10],
  ];

  it('copies title, price and lines as a snapshot, links it and audits the id only', async () => {
    const id = await template({ name: 'Goi mau' });
    const reply = await fromTemplate('owner', w.k.kB, id);
    const pkg = parsed(reply, 201);
    expect(pkg).toMatchObject({
      title: 'Goi mau',
      referencePriceVnd: 2_000_000,
      totalSessions: 12,
    });
    expect(pkg.items.map((i) => [i.serviceId, i.sessionsIncluded])).toEqual(TEMPLATE_LINES());
    expect(await stored(pkg.id)).toEqual({ title: 'Goi mau', price: 2_000_000, catalogId: id });
    const [created] = await audits(pkg.id);
    expect(created!.after).toEqual({
      customerId: w.k.kB,
      branchId: null,
      itemCount: 2,
      totalSessions: 12,
      catalogPackageId: id,
    });
  });

  it('honours an own title, price (null too) and sessions over the template', async () => {
    const id = await template({ name: 'Goi mau rieng' });
    const own = parsed(
      await fromTemplate('owner', w.k.kB, id, {
        title: 'Ten rieng',
        referencePriceVnd: 900_000,
        items: [line(services[0], 4), line(services[1], 1)],
      }),
      201,
    );
    expect(own).toMatchObject({ title: 'Ten rieng', referencePriceVnd: 900_000, totalSessions: 5 });
    expect((await itemsOf(own.id)).map((i) => [i.serviceId, i.sessions])).toEqual([
      [services[0], 4],
      [services[1], 1],
    ]);
    expect((await stored(own.id))!.catalogId).toBe(id);
    const free = parsed(await fromTemplate('owner', w.k.kB, id, { referencePriceVnd: null }), 201);
    expect(free).toMatchObject({ title: 'Goi mau rieng', referencePriceVnd: null });
    expect((await stored(free.id))!.price).toBeNull();
  });

  it.each<[string, () => unknown[]]>([
    ['a subset of the services', () => [line(services[0], 3)]],
    [
      'a superset of the services',
      () => [line(services[0], 3), line(services[1], 3), line(archivedService, 1)],
    ],
    ['another service', () => [line(services[0], 3), line(foreignService, 3)]],
  ])('lines with %s answers 400 and writes nothing', async (_name, items) => {
    const id = await template();
    const before = await rowCounts();
    expect(codeOf(await fromTemplate('owner', w.k.kB, id, { items: items() }))).toBe(
      '400 BAD_REQUEST',
    );
    expect(await rowCounts()).toEqual(before);
  });

  it('later catalogue edits and archiving do not touch a created package', async () => {
    const id = await template({ name: 'Goi doi', price: 1_000_000 });
    const pkg = parsed(await fromTemplate('owner', w.k.kB, id), 201);
    await asOwnerTenant(w.ta, async (c) => {
      await c.query(
        `UPDATE service_package_items SET sessions_included = 50 WHERE package_id = $1`,
        [id],
      );
      await c.query(
        `UPDATE service_packages SET name = 'Da doi ten', reference_price_vnd = 1
         WHERE id = $1`,
        [id],
      );
      await c.query(
        `UPDATE service_packages SET status = 'archived', archived_at = now() WHERE id = $1`,
        [id],
      );
    });
    expect(await stored(pkg.id)).toEqual({ title: 'Goi doi', price: 1_000_000, catalogId: id });
    expect((await itemsOf(pkg.id)).map((i) => i.sessions).sort()).toEqual([10, 2]);
    expect(parsed(await get('owner', w.k.kB, pkg.id))).toEqual(pkg);
  });

  it('an archived, unknown or another tenant template is the same 404 and writes nothing', async () => {
    const archived = await template({ archive: true });
    const foreign = await template({
      tenant: w.tb,
      ownerId: w.actors.ownerT2.userId,
      lines: [[foreignService, 3]],
    });
    const before = await rowCounts();
    const bodies: string[] = [];
    for (const id of [archived, uuidv7(), foreign]) {
      const reply = await fromTemplate('owner', w.k.kB, id);
      expect(codeOf(reply)).toBe('404 NOT_FOUND');
      bodies.push(JSON.stringify(problemOf(reply.text)));
    }
    expect(new Set(bodies).size).toBe(1);
    expect(await rowCounts()).toEqual(before);
  });

  it('a template with an archived service answers 422 and writes nothing', async () => {
    const gone = uuidv7();
    await inTenant(sql`INSERT INTO services (id, tenant_id, name, duration_minutes,
        cleanup_minutes) VALUES (${gone}, ${w.ta}, 'Ngung', 30, 0)`);
    const id = await template({
      lines: [
        [services[0], 3],
        [gone, 2],
      ],
    });
    await inTenant(sql`UPDATE services SET status = 'archived', archived_at = now()
      WHERE id = ${gone}`);
    const before = await rowCounts();
    expect(codeOf(await fromTemplate('owner', w.k.kB, id))).toBe('422 PACKAGE_SERVICE_UNAVAILABLE');
    expect(await rowCounts()).toEqual(before);
  });

  it('permissions: owner and a covered Sale create; others are refused like a manual create', async () => {
    const id = await template();
    expect((await fromTemplate('owner', w.k.kB, id)).status).toBe(201);
    // saleB: assigned customer 201, another customer 404.
    expect((await fromTemplate('saleB', w.k.kSale, id, { branchId: w.B })).status).toBe(201);
    expect(codeOf(await fromTemplate('saleB', w.k.kB, id))).toBe('404 NOT_FOUND');
    // editB covers branch B only.
    expect((await fromTemplate('editB', w.k.kB, id, { branchId: w.B })).status).toBe(201);
    expect(codeOf(await fromTemplate('editB', w.k.kB, id, { branchId: w.C }))).toBe(
      '404 NOT_FOUND',
    );
    for (const key of ['ktvB', 'doctor'] as const)
      expect(codeOf(await fromTemplate(key, w.k.kB, id))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await fromTemplate('ownerT2', w.k.kB, id))).toBe('404 NOT_FOUND');
    expect(codeOf(await fromTemplate('owner', w.k.kForeign, id))).toBe('404 NOT_FOUND');
  });

  it('a revoked permission is 403 on the next call, a plan without the customer app too', async () => {
    const id = await template();
    const before = await rowCounts();
    await inTenant(sql`DELETE FROM role_permissions WHERE tenant_id = ${w.ta}
      AND permission_key = 'customer.package' AND role_id IN (SELECT role_id FROM user_branch_roles
        WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.editB.userId})`);
    try {
      expect(codeOf(await fromTemplate('editB', w.k.kB, id))).toBe('403 PERMISSION_DENIED');
    } finally {
      await inTenant(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
        SELECT ${w.ta}, role_id, 'customer.package', 'branch' FROM user_branch_roles
        WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.editB.userId}`);
    }
    await setPlan(barePlanId);
    try {
      expect(codeOf(await fromTemplate('owner', w.k.kB, id))).toBe('403 PORTAL_DISABLED');
    } finally {
      await setPlan(planId);
    }
    expect(await rowCounts()).toEqual(before);
  });

  it('stays strict: no template id on edit, a manual create has no link and no audit key', async () => {
    const id = await template();
    const pkg = await made();
    expect(codeOf(await patch('owner', w.k.kB, pkg.id, { version: 1, catalogPackageId: id }))).toBe(
      '400 BAD_REQUEST',
    );
    expect((await stored(pkg.id))!.catalogId).toBeNull();
    const [created] = await audits(pkg.id);
    expect(created!.after).not.toHaveProperty('catalogPackageId');
    // Neither a template nor title and items.
    expect(codeOf(await request(w, 'owner', 'POST', base(w.k.kB), {}))).toBe('400 BAD_REQUEST');
    expect(codeOf(await request(w, 'owner', 'POST', base(w.k.kB), { title: 'Chi ten' }))).toBe(
      '400 BAD_REQUEST',
    );
    expect(codeOf(await fromTemplate('owner', w.k.kB, 'nope'))).toBe('400 BAD_REQUEST');
  });

  it('an audit failure on a template create is 500 and writes nothing', async () => {
    const id = await template();
    const before = await rowCounts();
    const original = AuditWriter.prototype.record;
    const spy = vi.spyOn(AuditWriter.prototype, 'record').mockImplementation(function (
      this: AuditWriter,
      ...args: Parameters<AuditWriter['record']>
    ) {
      if (args[1].action === 'customer.package_created') throw new Error('AUDIT_DOWN');
      return original.apply(this, args);
    });
    try {
      expect((await fromTemplate('owner', w.k.kB, id)).status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect(await rowCounts()).toEqual(before);
  });
});

describe('GET /customer-package-templates (S25-07)', () => {
  const list = (key: Key) => request(w, key, 'GET', '/customer-package-templates');

  it('lists the own tenant active, fully active templates only, without description or image', async () => {
    const gone = uuidv7();
    await inTenant(sql`INSERT INTO services (id, tenant_id, name, duration_minutes,
        cleanup_minutes) VALUES (${gone}, ${w.ta}, 'Het han', 30, 0)`);
    const ids = {
      good: uuidv7(),
      archived: uuidv7(),
      brokenService: uuidv7(),
      empty: uuidv7(),
      foreign: uuidv7(),
    };
    await asOwnerTenant(w.ta, async (c) => {
      for (const [key, name] of [
        ['good', 'Goi tot'],
        ['archived', 'Goi luu tru'],
        ['brokenService', 'Goi hong'],
        ['empty', 'Goi trong'],
      ] as const)
        await c.query(
          `INSERT INTO service_packages (id, tenant_id, name, description, created_by, updated_by)
           VALUES ($1, $2, $3, 'Mo ta rieng', $4, $4)`,
          [ids[key], w.ta, name, w.actors.owner.userId],
        );
      await c.query(
        `INSERT INTO service_package_items (id, tenant_id, package_id, service_id, sessions_included)
         VALUES ($1, $2, $3, $4, 6), ($5, $2, $3, $6, 2), ($7, $2, $8, $4, 1), ($9, $2, $10, $11, 1)`,
        [
          uuidv7(),
          w.ta,
          ids.good,
          services[0],
          uuidv7(),
          services[1],
          uuidv7(),
          ids.archived,
          uuidv7(),
          ids.brokenService,
          gone,
        ],
      );
      await c.query(
        `UPDATE service_packages SET status = 'archived', archived_at = now() WHERE id = $1`,
        [ids.archived],
      );
      await c.query(`UPDATE services SET status = 'archived', archived_at = now() WHERE id = $1`, [
        gone,
      ]);
    });
    await asOwnerTenant(w.tb, async (c) => {
      await c.query(
        `INSERT INTO service_packages (id, tenant_id, name, created_by, updated_by)
         VALUES ($1, $2, 'Goi nguoi la', $3, $3)`,
        [ids.foreign, w.tb, w.actors.ownerT2.userId],
      );
      await c.query(
        `INSERT INTO service_package_items (id, tenant_id, package_id, service_id, sessions_included)
         VALUES ($1, $2, $3, $4, 1)`,
        [uuidv7(), w.tb, ids.foreign, foreignService],
      );
    });
    const reply = await list('owner');
    expect(reply.status, reply.text).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    const listed = customerPackageTemplateListSchema.parse(json(reply.text)).items;
    const mine = listed.filter((t) => Object.values(ids).includes(t.id));
    expect(mine.map((t) => t.id)).toEqual([ids.good]);
    expect(mine[0]).toEqual({
      id: ids.good,
      name: 'Goi tot',
      referencePriceVnd: null,
      kind: 'sessions',
      validDays: null,
      items: [
        { serviceId: services[1], serviceName: 'Facial', sessionsIncluded: 2 },
        { serviceId: services[0], serviceName: 'Massage', sessionsIncluded: 6 },
      ],
    });
    expect(reply.text).not.toContain('Mo ta rieng');
    expect(reply.text).not.toContain('imageKey');
    expect(reply.text).not.toContain('description');
    expect(reply.text).not.toContain('Goi nguoi la');
  });

  it('refuses without customer.package (403) and on a plan without the customer app (403)', async () => {
    for (const key of ['ktvB', 'doctor', 'chatOnly'] as const)
      expect(codeOf(await list(key))).toBe('403 PERMISSION_DENIED');
    await setPlan(barePlanId);
    try {
      expect(codeOf(await list('owner'))).toBe('403 PORTAL_DISABLED');
    } finally {
      await setPlan(planId);
    }
    expect((await list('saleB')).status).toBe(200);
  });
});

describe('time packages and sale-date expiry (S31-03)', () => {
  const openLine = (serviceId = services[0]) => ({ serviceId, sessionsIncluded: null });
  const timeBody = (over: Record<string, unknown> = {}) => ({
    kind: 'time',
    validDays: 30,
    items: [openLine()],
    ...over,
  });
  const madeTime = async (over: Record<string, unknown> = {}) =>
    made(w.k.kB, timeBody(over) as Record<string, unknown>);

  const dayFromToday = async (days: number) =>
    (
      await inTenant<{ day: string }>(sql`SELECT
        ((clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + ${days}::int)::text AS day`)
    )[0]!.day;

  let seq = 0;
  async function catalogue(
    kind: 'sessions' | 'time',
    validDays: number | null,
    sessions: number | null = kind === 'time' ? null : 4,
  ): Promise<string> {
    const id = uuidv7();
    await asOwnerTenant(w.ta, async (c) => {
      await c.query(
        `INSERT INTO service_packages (id, tenant_id, name, kind, valid_days, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $6)`,
        [id, w.ta, `Goi han ${++seq}`, kind, validDays, w.actors.owner.userId],
      );
      await c.query(
        `INSERT INTO service_package_items (id, tenant_id, package_id, service_id, sessions_included)
         VALUES ($1, $2, $3, $4, $5)`,
        [uuidv7(), w.ta, id, services[0], sessions],
      );
    });
    return id;
  }
  const fromCatalogue = (id: string, over: Record<string, unknown> = {}) =>
    request(w, 'owner', 'POST', base(w.k.kB), { catalogPackageId: id, ...over });

  it.each([
    ['2026-12-23T16:59:59Z', '2027-01-22'],
    ['2026-12-23T17:00:00Z', '2027-01-23'],
  ])('counts validity from the Vietnam day of %s', async (at, day) => {
    const [row] = await inTenant<{ day: string }>(
      sql`SELECT ${saleExpirySql(30, sql`${at}::timestamptz`)}::text AS day`,
    );
    expect(row!.day).toBe(day);
  });

  it('creates a custom time package: expiry from the sale day, no totals, audited', async () => {
    const pkg = await madeTime();
    expect(pkg).toMatchObject({
      kind: 'time',
      validDays: 30,
      expiresOn: await dayFromToday(30),
      totalSessions: null,
      usedSessions: 0,
      remainingSessions: null,
      nearEmpty: false,
      displayStatus: 'active',
    });
    expect(pkg.items).toMatchObject([{ sessionsIncluded: null, remaining: null, used: 0 }]);
    const [created] = await audits(pkg.id);
    expect(created!.after).toMatchObject({ kind: 'time', validDays: 30, totalSessions: 0 });
  });

  it('copies a time template, also when the web sends a null expiry', async () => {
    const id = await catalogue('time', 15);
    for (const over of [{}, { expiresOn: null }, { expiresOn: null, items: [openLine()] }]) {
      const pkg = parsed(await fromCatalogue(id, over), 201);
      expect(pkg).toMatchObject({ kind: 'time', validDays: 15, totalSessions: null });
      expect(pkg.expiresOn).toBe(await dayFromToday(15));
    }
  });

  it('applies the validity of a sessions template; a typed date wins', async () => {
    const id = await catalogue('sessions', 10);
    const byDays = parsed(await fromCatalogue(id, { expiresOn: null }), 201);
    expect(byDays).toMatchObject({ kind: 'sessions', validDays: 10, totalSessions: 4 });
    expect(byDays.expiresOn).toBe(await dayFromToday(10));
    const typed = parsed(await fromCatalogue(id, { expiresOn: '2999-01-31' }), 201);
    expect(typed).toMatchObject({ validDays: 10, expiresOn: '2999-01-31' });
  });

  it('refuses a typed expiry or a session count that does not fit, and writes nothing', async () => {
    const time = await catalogue('time', 15);
    const counted = await catalogue('sessions', null);
    const customer = w.k.kB;
    const before = await packageCount(customer);
    for (const reply of [
      await fromCatalogue(time, { expiresOn: '2999-01-31' }),
      await fromCatalogue(time, { items: [line(services[0], 5)] }),
      await fromCatalogue(counted, { items: [openLine()] }),
      await fromCatalogue(time, { validDays: 5 }),
      await create('owner', customer, timeBody({ validDays: null })),
      await create('owner', customer, timeBody({ expiresOn: '2999-01-31' })),
      await create('owner', customer, { items: [openLine()] }),
    ])
      expect(codeOf(reply)).toBe('400 BAD_REQUEST');
    expect(await packageCount(customer)).toBe(before);
  });

  it('PATCH refuses a new expiry or counted lines on a time package and writes nothing', async () => {
    const pkg = await madeTime();
    for (const change of [
      { expiresOn: '2999-01-31' },
      { expiresOn: null },
      { items: [line(services[0], 5)] },
    ])
      expect(codeOf(await patch('owner', w.k.kB, pkg.id, { version: 1, ...change }))).toBe(
        '400 BAD_REQUEST',
      );
    expect(parsed(await get('owner', w.k.kB, pkg.id))).toEqual(pkg);
    const counted = await made();
    expect(
      codeOf(await patch('owner', w.k.kB, counted.id, { version: 1, items: [openLine()] })),
    ).toBe('400 BAD_REQUEST');
    const renamed = parsed(
      await patch('owner', w.k.kB, pkg.id, {
        version: 1,
        title: 'Ten moi',
        expiresOn: pkg.expiresOn,
        items: [openLine(), openLine(services[1])],
      }),
    );
    expect(renamed).toMatchObject({ title: 'Ten moi', version: 2, totalSessions: null });
    expect(renamed.items).toHaveLength(2);
  });

  it('never exhausts by hand: 101 uses keep it active and can be reversed', async () => {
    const pkg = await madeTime();
    for (let i = 0; i < 100; i += 1) await useOne(pkg);
    const used = await useSession('owner', w.k.kB, pkg);
    expect(used.status, used.text).toBe(201);
    const read = parsed(await get('owner', w.k.kB, pkg.id));
    expect(read).toMatchObject({ status: 'active', displayStatus: 'active', usedSessions: 101 });
    const [usage] = await inTenant<{ id: string }>(sql`SELECT id FROM customer_package_usages
      WHERE package_id = ${pkg.id}::uuid AND reason = 'Dung tay'`);
    const reversed = await reverseUsage('owner', w.k.kB, pkg.id, usage!.id);
    expect(reversed.status, reversed.text).toBe(201);
    expect(parsed(await get('owner', w.k.kB, pkg.id)).usedSessions).toBe(100);
  });

  it('refuses a manual use of an expired time package', async () => {
    const pkg = await madeTime();
    await inTenant(
      sql`UPDATE customer_packages SET expires_on = ${PAST}::date WHERE id = ${pkg.id}::uuid`,
    );
    expect(codeOf(await useSession('owner', w.k.kB, pkg))).toBe('409 PACKAGE_NOT_ACTIVE');
    expect(parsed(await get('owner', w.k.kB, pkg.id)).displayStatus).toBe('expired');
  });

  it('keeps 403 before the body and 404 for another tenant', async () => {
    expect(codeOf(await create('ktvB', w.k.kB, timeBody()))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await create('ktvB', w.k.kB, timeBody({ validDays: null })))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect((await create('ownerT2', w.k.kB, timeBody())).status).toBe(404);
  });
});
