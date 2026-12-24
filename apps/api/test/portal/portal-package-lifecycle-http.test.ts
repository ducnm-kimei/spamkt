// S31-07: the life of a sold package over real HTTP + database: sale -> sessions used -> last day ->
// expiry job -> read back by staff and by the portal customer, with tenant A/B isolation
// (CLAUDE.md invariants 1, 2, 10). "End to end" here means HTTP level, not a browser.
import { createLogger } from '@spamkt/logger';
import {
  customerPackageSaleSchema,
  customerPackageSchema,
  customerPackageUsageListSchema,
  portalPackageDetailSchema,
  portalPackageListSchema,
  portalPackageSessionListSchema,
  utcMsToLocal,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPackageExpiryHandlers,
  packageExpiryStart,
} from '../../src/modules/customer/packages/customer-package-expiry.job.js';
import { withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import type { Reply } from '../support/http.js';
import {
  type BookingWorld,
  bookingWorld,
  json,
  type PortalUser,
} from './portal-booking.fixture.js';
import { packageSeeds } from './portal-packages.fixture.js';

let w: BookingWorld;
let seeds: ReturnType<typeof packageSeeds>;
beforeAll(async () => {
  w = await bookingWorld();
  seeds = packageSeeds(w);
});
afterAll(async () => {
  await w?.close();
});

const get = (u: PortalUser, path: string) =>
  w.call(u.host, 'GET', `/portal/me/packages${path}`, { cookie: u.cookie });
const notFound = (reply: Reply) => {
  const { status } = reply;
  const { code, title, detail } = json<Record<string, unknown>>(reply);
  return { status, code, title, detail };
};

/** The real job runner of `tenantId`, with its clock at 00:05 of the Vietnam day `day`. */
async function runExpiry(tenantId: string, day: string): Promise<void> {
  const at = packageExpiryStart(day);
  const runner = createPackageExpiryHandlers({ now: () => at, logger: createLogger('silent') })[
    'customer_package.expire'
  ]![1] as JobRunner;
  await runner.run(
    { day },
    {
      tenantId,
      jobId: uuid(),
      inTenant: (fn) => withTenant(tenantId, fn),
      delay: async (): Promise<never> => {
        throw new Error('UNEXPECTED_DELAY');
      },
      rateLimit: async (): Promise<never> => {
        throw new Error('UNEXPECTED_RATE_LIMIT');
      },
    },
  );
}

describe('package lifecycle: sale, use, last day, expiry', () => {
  it('closes a sold package the day after its last day, only in its own tenant', async () => {
    // --- Setup ---
    const { serviceId: svc2 } = await seeds.extras();
    const u = await w.newUser('a');
    const ub = await w.newUser('b');
    const today = utcMsToLocal(Date.now()).date;
    const yesterday = utcMsToLocal(packageExpiryStart(today) - 24 * 3600000).date;
    const base = `/customers/${u.customerId}`;

    // --- Sale: a sessions package, a time package and a control package ---
    const sell = async (pkg: Record<string, unknown>) => {
      const reply = await w.f.call('owner', 'POST', `${base}/package-sales`, {
        package: pkg,
        sale: { branchId: w.f.branchA, discountVnd: 0 },
      });
      expect(reply.status, reply.text).toBe(201);
      return customerPackageSaleSchema.parse(json(reply)).package;
    };
    const s = await sell({
      title: 'Goi buoi',
      expiresOn: today,
      items: [
        { serviceId: w.f.svc, sessionsIncluded: 3, priceVnd: 300000 },
        { serviceId: svc2, sessionsIncluded: 2, priceVnd: 200000 },
      ],
    });
    const t = await sell({
      title: 'Goi thoi gian',
      kind: 'time',
      validDays: 30,
      items: [{ serviceId: w.f.svc, sessionsIncluded: null, priceVnd: 100000 }],
    });
    const c = await sell({
      title: 'Goi doi chung',
      items: [{ serviceId: svc2, sessionsIncluded: 5, priceVnd: 500000 }],
    });

    // --- Use: one session of S, two of T ---
    const itemOf = (pack: typeof s, serviceId: string) =>
      pack.items.find((item) => item.serviceId === serviceId)!.id;
    const use = (actor: 'owner' | 'ownerB', packageId: string, itemId: string) =>
      w.f.call(actor, 'POST', `${base}/packages/${packageId}/usages`, { itemId, reason: 'test' });
    for (const pack of [s, t, t]) {
      const reply = await use('owner', pack.id, itemOf(pack, w.f.svc));
      expect(reply.status, reply.text).toBe(201);
    }
    const visit = await seeds.futureAppointment(u.customerId, {
      hours: 3000,
      status: 'confirmed',
    });

    // --- Before expiry: the portal shows the booked visit and three live packages ---
    const detail = async (packageId: string) => {
      const reply = await get(u, `/${packageId}`);
      expect(reply.status, reply.text).toBe(200);
      return portalPackageDetailSchema.parse(json(reply));
    };
    const list = async (user: PortalUser) => {
      const reply = await get(user, '');
      expect(reply.status, reply.text).toBe(200);
      return portalPackageListSchema.parse(json(reply));
    };
    for (const pack of [s, t]) {
      expect((await detail(pack.id)).upcoming.map((row) => row.id)).toEqual([visit]);
    }
    expect((await list(u)).summary).toEqual({
      activeCount: 3,
      usedSessions: 1,
      totalSessions: 10,
    });

    // --- Helpers on the database of tenant A ---
    const setLastDay = (day: string) =>
      withTenant(w.f.ta, (tx) =>
        tx.execute(sql`UPDATE customer_packages SET expires_on = ${day}::date
          WHERE id IN (${s.id}::uuid, ${t.id}::uuid)`),
      );
    const statuses = async () =>
      Object.fromEntries(
        (
          await w.rows<{ id: string; status: string }>(
            sql`SELECT id::text AS id, status FROM customer_packages
              WHERE customer_id = ${u.customerId}::uuid`,
          )
        ).map((row) => [row.id, row.status]),
      );
    const expiryRows = () =>
      w.rows<{ packageId: string; itemId: string; sessions: number }>(
        sql`SELECT u.package_id::text AS "packageId", u.package_item_id::text AS "itemId",
            u.sessions
          FROM customer_package_usages u
          JOIN customer_packages p ON p.tenant_id = u.tenant_id AND p.id = u.package_id
          WHERE u.kind = 'expiry' AND p.customer_id = ${u.customerId}::uuid`,
      );
    const allActive = { [s.id]: 'active', [t.id]: 'active', [c.id]: 'active' };

    // --- Boundary: on the last day itself the packages stay open ---
    await setLastDay(today);
    await runExpiry(w.f.ta, today);
    expect(await statuses()).toEqual(allActive);
    expect(await expiryRows()).toEqual([]);
    expect((await detail(s.id)).displayStatus).toBe('active');
    expect((await detail(t.id)).displayStatus).toBe('active');

    // --- The day after: the run of another tenant changes nothing in A ---
    await setLastDay(yesterday);
    await runExpiry(w.f.tb, today);
    expect(await statuses()).toEqual(allActive);
    expect(await expiryRows()).toEqual([]);

    // --- The run of tenant A, twice: a replay writes nothing more ---
    await runExpiry(w.f.ta, today);
    await runExpiry(w.f.ta, today);
    expect(await statuses()).toEqual({
      [s.id]: 'expired',
      [t.id]: 'expired',
      [c.id]: 'active',
    });
    const closed = await expiryRows();
    expect(closed).toHaveLength(3);
    expect(closed).toEqual(
      expect.arrayContaining([
        { packageId: s.id, itemId: itemOf(s, w.f.svc), sessions: 2 },
        { packageId: s.id, itemId: itemOf(s, svc2), sessions: 2 },
        { packageId: t.id, itemId: itemOf(t, w.f.svc), sessions: 0 },
      ]),
    );

    // --- Staff read back ---
    const staffRead = async (packageId: string) => {
      const reply = await w.f.call('owner', 'GET', `${base}/packages/${packageId}`);
      expect(reply.status, reply.text).toBe(200);
      return customerPackageSchema.parse(json(reply));
    };
    const staffS = await staffRead(s.id);
    expect(staffS).toMatchObject({
      status: 'expired',
      displayStatus: 'expired',
      usedSessions: 1,
      remainingSessions: 0,
    });
    expect(staffS.items.map((item) => item.remaining)).toEqual([0, 0]);
    const staffT = await staffRead(t.id);
    expect(staffT).toMatchObject({
      status: 'expired',
      displayStatus: 'expired',
      usedSessions: 2,
      remainingSessions: null,
    });
    expect(staffT.items.map((item) => item.remaining)).toEqual([null]);

    const usagesOfS = async () => {
      const reply = await w.f.call('owner', 'GET', `${base}/packages/${s.id}/usages`);
      expect(reply.status, reply.text).toBe(200);
      return customerPackageUsageListSchema
        .parse(json(reply))
        .items.map((row) => [row.kind, row.sessions] as const)
        .sort(([a], [b]) => a.localeCompare(b));
    };
    const ledger = [
      ['expiry', 2],
      ['expiry', 2],
      ['manual_use', null],
    ];
    expect(await usagesOfS()).toEqual(ledger);

    for (const pack of [s, t]) {
      const reply = await use('owner', pack.id, itemOf(pack, w.f.svc));
      expect(reply.status, reply.text).toBe(409);
      expect(json<{ code: string }>(reply).code).toBe('PACKAGE_NOT_ACTIVE');
    }
    expect(await usagesOfS()).toEqual(ledger);
    expect(await expiryRows()).toHaveLength(3);

    // --- Portal read back ---
    const after = await list(u);
    for (const pack of [s, t]) {
      expect(after.items.find((row) => row.id === pack.id)).toMatchObject({
        displayStatus: 'expired',
        daysLeft: null,
        nextSessionAt: null,
      });
    }
    expect(after.summary).toEqual({ activeCount: 1, usedSessions: 0, totalSessions: 5 });

    expect((await w.appointment(visit))!.status).toBe('confirmed');
    for (const pack of [s, t]) {
      expect((await detail(pack.id)).upcoming).toEqual([]);
    }
    expect((await detail(s.id)).remainingSessions).toBe(0);

    for (const [pack, count] of [
      [s, 1],
      [t, 2],
    ] as const) {
      const reply = await get(u, `/${pack.id}/sessions`);
      expect(reply.status, reply.text).toBe(200);
      expect(
        portalPackageSessionListSchema.parse(json(reply)).items.map((row) => row.source),
      ).toEqual(Array<string>(count).fill('manual'));
    }

    // --- Another tenant: its staff sees nothing of A ---
    for (const reply of [
      await w.f.call('ownerB', 'GET', `${base}/packages/${s.id}`),
      await w.f.call('ownerB', 'GET', `${base}/packages/${s.id}/usages`),
      await use('ownerB', s.id, itemOf(s, w.f.svc)),
      // B's own customer in the path, so the request reaches the package lookup
      await w.f.call('ownerB', 'GET', `/customers/${ub.customerId}/packages/${s.id}`),
      await w.f.call('ownerB', 'GET', `/customers/${ub.customerId}/packages/${s.id}/usages`),
      await w.f.call('ownerB', 'POST', `/customers/${ub.customerId}/packages/${s.id}/usages`, {
        itemId: itemOf(s, w.f.svc),
        reason: 'test',
      }),
    ]) {
      expect(reply.status, reply.text).toBe(404);
    }

    // --- Another tenant: its customer gets the same 404 as for an unknown id ---
    const foreign = await get(ub, `/${s.id}`);
    expect(foreign.status).toBe(404);
    expect(notFound(foreign)).toEqual(
      notFound(await get(ub, '/0190a000-0000-7000-8000-00000000ffff')),
    );
    expect((await get(ub, `/${s.id}/sessions`)).status).toBe(404);
    expect((await list(ub)).items).toEqual([]);
  });
});
