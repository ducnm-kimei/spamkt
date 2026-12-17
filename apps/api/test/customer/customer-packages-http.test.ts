// S13-01b: the customer package routes (create, read, edit, cancel) over real HTTP, spa_app under
// RLS, permissions reloaded per call (CLAUDE.md invariants 1, 2, 7, 8; permissions.md §7.12).
// customer.view and customer.package in scope 2xx, missing permission 403, plan without the
// customer app 403, out of scope / another tenant / another customer's package 404. No external
// service.
import {
  customerPackageListSchema,
  customerPackageSchema,
  customerPackageUsageListSchema,
  PLAN_FEATURE_CUSTOMER_APP,
  type CustomerPackage,
} from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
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
    ['6 items', () => ({ items: Array.from({ length: 6 }, () => line(uuidv7())) })],
    ['a duplicate service', () => ({ items: [line(), line()] })],
    ['0 sessions', () => ({ items: [line(services[0], 0)] })],
    ['101 sessions', () => ({ items: [line(services[0], 101)] })],
    ['a past expiresOn', () => ({ expiresOn: PAST })],
    ['an unknown field', () => ({ catalogPackageId: uuidv7() })],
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
