// S31-04: the daily expiry of overdue customer packages, against real spa_app and RLS. The expiry
// day D is in the real past because the database trigger reads its own clock; the job's clock is
// injected. Appointments and packages are seeded as the owner to choose their times. No external
// service.
import { createLogger, type AppLogger } from '@spamkt/logger';
import { JOB_CATALOGUE, jobRequestSchema, utcMsToLocal } from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { customerPackageAutoUseSubscription } from '../../src/modules/customer/packages/customer-package-auto-use.js';
import {
  createPackageExpiryHandlers,
  duePackageExpiryDay,
  packageExpiryJobId,
  packageExpiryStart,
} from '../../src/modules/customer/packages/customer-package-expiry.job.js';
import { updatePackage } from '../../src/modules/customer/packages/customer-package.repository.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { WORKER_REGISTRATIONS } from '../../src/platform/queue/worker.module.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const D = '2020-03-10';
const vn = (local: string) => Date.parse(`${local}+07:00`);
/** 00:05 of the day after D: the first run that may close a package of last day D. */
const AFTER = vn('2020-03-11T00:05:00');
/** A completion on D (17:00 in Vietnam), far older than the 48 h catch-up. */
const ON_D = `${D}T10:00:00Z`;

async function world() {
  const tenantId = await createTestTenant(`Expiry ${uuidv7()}`);
  const [branchId, userId, serviceId, secondServiceId, customerId] = Array.from({ length: 5 }, () =>
    uuidv7(),
  ) as [string, string, string, string, string];
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name)
      VALUES (${branchId}, ${tenantId}, ${branchId})`);
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
      VALUES (${userId}, ${tenantId}, 'Sale', ${`${userId}@example.test`}, 'active')`);
    for (const service of [serviceId, secondServiceId]) {
      await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
        VALUES (${service}, ${tenantId}, ${`Service ${service}`}, 30)`);
    }
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${tenantId}, ${branchId}, ${serviceId})`);
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${tenantId}, ${branchId}, ${userId})`);
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${customerId}, ${tenantId}, 'manual')`);
  });
  return { tenantId, branchId, userId, serviceId, secondServiceId, customerId };
}
type World = Awaited<ReturnType<typeof world>>;

const rows = <T extends Record<string, unknown>>(w: World, query: SQL) =>
  withTenant(w.tenantId, async (tx) => (await tx.execute<T>(query)).rows);

/** One active package of last day D; `lines` are the sessions of at most two lines, one per
 * service (the first is the service of the appointments). */
async function pack(w: World, options: { lines?: number[]; time?: boolean } = {}) {
  const id = uuidv7();
  const lines = options.lines ?? [5];
  const itemIds = lines.map(() => uuidv7());
  await asOwnerTenant(w.tenantId, async (client) => {
    await client.query(
      `INSERT INTO customer_packages
         (id, tenant_id, customer_id, title, expires_on, created_by, created_at, kind, valid_days)
       VALUES ($1, $2, $3, 'Package', $4, $5, '2019-01-01T00:00:00Z', $6, $7)`,
      [
        id,
        w.tenantId,
        w.customerId,
        D,
        w.userId,
        options.time ? 'time' : 'sessions',
        options.time ? 30 : null,
      ],
    );
    for (const [index, sessions] of lines.entries()) {
      await client.query(
        `INSERT INTO customer_package_items (id, tenant_id, package_id, service_id, sessions_included)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          itemIds[index],
          w.tenantId,
          id,
          [w.serviceId, w.secondServiceId][index],
          options.time ? null : sessions,
        ],
      );
    }
  });
  return { id, itemId: itemIds[0]!, itemIds };
}

async function appointment(w: World, completedAt: string = ON_D) {
  const id = uuidv7();
  await asOwnerTenant(w.tenantId, async (client) => {
    await client.query(
      `INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
         performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz - interval '1 hour', $7::timestamptz,
         $7::timestamptz, 'completed', 'staff', $6)`,
      [id, w.tenantId, w.customerId, w.branchId, w.serviceId, w.userId, completedAt],
    );
    await client.query(
      `INSERT INTO appointment_status_history
         (id, tenant_id, appointment_id, from_status, to_status, actor_kind, created_at)
       VALUES ($1, $2, $3, 'in_progress', 'completed', 'system', $4::timestamptz)`,
      [uuidv7(), w.tenantId, id, completedAt],
    );
  });
  return id;
}

const usages = (w: World, packageId: string) =>
  rows<{ itemId: string; kind: string; sessions: number | null; appointmentId: string | null }>(
    w,
    sql`SELECT package_item_id AS "itemId", kind, sessions, appointment_id AS "appointmentId"
      FROM customer_package_usages WHERE package_id = ${packageId}
      ORDER BY created_at, package_item_id`,
  );
const statusOf = async (w: World, packageId: string) =>
  (
    await rows<{ status: string }>(
      w,
      sql`SELECT status FROM customer_packages WHERE id = ${packageId}`,
    )
  )[0]!.status;
const expiryAudits = (w: World) =>
  rows<{ actorKind: string; objectId: string; after: Record<string, unknown> }>(
    w,
    sql`SELECT actor_kind AS "actorKind", object_id::text AS "objectId", after FROM audit_logs
      WHERE action = 'customer.package_expired' ORDER BY object_id`,
  );
const expiryEvents = (w: World) =>
  rows<{ version: number; payload: Record<string, unknown> }>(
    w,
    sql`SELECT payload_version AS version, payload FROM outbox_events
      WHERE event_type = 'package.expired' ORDER BY payload->>'packageId'`,
  );

class Delayed extends Error {
  constructor(readonly ms: number) {
    super('TEST_DELAYED');
  }
}
type InTenant = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

function run(
  w: World,
  at: number,
  options: { logger?: AppLogger; inTenant?: InTenant } = {},
): Promise<void> {
  const runner = createPackageExpiryHandlers({
    now: () => at,
    logger: options.logger ?? createLogger('silent'),
  })['customer_package.expire']![1] as JobRunner;
  return runner.run(
    { day: utcMsToLocal(at).date },
    {
      tenantId: w.tenantId,
      jobId: uuidv7(),
      inTenant: options.inTenant ?? ((fn) => withTenant(w.tenantId, fn)),
      delay: async (ms: number): Promise<never> => {
        throw new Delayed(ms);
      },
      rateLimit: async (): Promise<never> => {
        throw new Error('UNEXPECTED_RATE_LIMIT');
      },
    },
  );
}

const consume = (w: World, appointmentId: string) =>
  customerPackageAutoUseSubscription.handle({
    eventId: uuidv7(),
    tenantId: w.tenantId,
    data: {
      appointmentId,
      customerId: w.customerId,
      serviceId: w.serviceId,
      branchId: w.branchId,
    },
  });

const everything = { all: true, branchIds: [], assigned: false, own: false };
/** The real staff renewal of a package at version 1. */
const renew = (w: World, tx: Tx, packageId: string) =>
  updatePackage(
    tx,
    { customer: { userId: w.userId, view: everything, phone: undefined }, write: everything },
    w.customerId,
    packageId,
    { expiresOn: '2999-01-01', version: 1 },
  );

/** Locks the package, starts `start`, waits until it blocks on that lock, then runs `meanwhile`
 * before the lock is released. */
async function whileLocked(
  w: World,
  packageId: string,
  start: () => Promise<void>,
  meanwhile: (tx: Tx) => Promise<unknown>,
) {
  let release!: () => void;
  const locked = new Promise<void>((resolve) => {
    release = resolve;
  });
  // Chained out here: a continuation keeps the async context it was registered in, and inside the
  // lock holder's withTenant the job's own transactions would be refused as TX_NESTED.
  const running = locked.then(start);
  await withTenant(w.tenantId, async (tx) => {
    await tx.execute(sql`SELECT 1 FROM customer_packages WHERE id = ${packageId} FOR UPDATE`);
    release();
    await vi.waitFor(
      async () => {
        const { rows: blocked } = await tx.execute(sql`SELECT 1 FROM pg_locks
          WHERE NOT granted AND pg_backend_pid() = ANY (pg_blocking_pids(pid))`);
        expect(blocked.length).toBeGreaterThan(0);
      },
      { timeout: 5_000 },
    );
    await meanwhile(tx);
  });
  await running;
}

describe('customer_package.expire catalogue, clock and registration', () => {
  const request = {
    tenantId: '0198b0f0-0000-7000-8000-000000000001',
    type: 'customer_package.expire',
    version: 1,
    data: { day: D },
  };

  it('is a v1 maintenance job with a strict day', () => {
    expect(JOB_CATALOGUE).toHaveProperty(['customer_package.expire', 'queue'], 'maintenance');
    expect(jobRequestSchema.safeParse(request).success).toBe(true);
    for (const data of [{}, { day: D, extra: true }, { day: '2020-02-30' }])
      expect(jobRequestSchema.safeParse({ ...request, data }).success).toBe(false);
    expect(jobRequestSchema.safeParse({ ...request, version: 2 }).success).toBe(false);
  });

  it('is registered on the maintenance worker with a tenant/day job id', () => {
    expect(WORKER_REGISTRATIONS.find((r) => r.queue === 'maintenance')?.handlers).toHaveProperty([
      'customer_package.expire',
    ]);
    const [a, b] = [uuidv7(), uuidv7()];
    expect(packageExpiryJobId(a.toUpperCase(), D)).toBe(packageExpiryJobId(a, D));
    expect(packageExpiryJobId(a, D)).not.toBe(packageExpiryJobId(b, D));
    expect(packageExpiryJobId(a, D)).not.toBe(packageExpiryJobId(a, '2020-03-11'));
  });

  it.each([
    ['00:00:00', null],
    ['00:04:59', null],
    ['00:05:00', D],
    ['23:59:59', D],
  ])('has at %s of D the due day %s', (time, day) => {
    expect(duePackageExpiryDay(vn(`${D}T${time}`))).toBe(day);
  });

  it('moves a job that is early back to delayed until 00:05', async () => {
    const w = await world();
    expect(packageExpiryStart(D)).toBe(vn(`${D}T00:05:00`));
    await expect(run(w, vn(`${D}T00:04:00`))).rejects.toMatchObject({ ms: 60_000 });
  });
});

describe('customer_package.expire runner', () => {
  it('keeps the last day usable and closes from 00:05 of the next one', async () => {
    const w = await world();
    const p = await pack(w);
    await run(w, vn(`${D}T23:59:00`));
    expect(await statusOf(w, p.id)).toBe('active');
    expect(await usages(w, p.id)).toEqual([]);
    await run(w, AFTER);
    expect(await statusOf(w, p.id)).toBe('expired');
  });

  it('writes one row per line, one audit entry and one event, once, in its tenant only', async () => {
    const w = await world();
    const other = await world();
    const p = await pack(w, { lines: [5, 3] });
    const time = await pack(w, { time: true });
    const untouched = await pack(other);
    await appointment(other);

    await run(w, AFTER);
    await run(w, AFTER);

    const lines = await usages(w, p.id);
    expect(lines).toHaveLength(2);
    expect(lines).toEqual(
      expect.arrayContaining(
        p.itemIds.map((itemId, index) => ({
          itemId,
          kind: 'expiry',
          sessions: [5, 3][index],
          appointmentId: null,
        })),
      ),
    );
    expect(await usages(w, time.id)).toEqual([
      { itemId: time.itemId, kind: 'expiry', sessions: 0, appointmentId: null },
    ]);
    // Package ids are v7: creation order is id order.
    expect(await expiryAudits(w)).toEqual([
      {
        actorKind: 'system',
        objectId: p.id,
        after: { customerId: w.customerId, itemCount: 2, expiredSessions: 8 },
      },
      {
        actorKind: 'system',
        objectId: time.id,
        after: { customerId: w.customerId, itemCount: 1, expiredSessions: 0 },
      },
    ]);
    expect(await expiryEvents(w)).toEqual(
      [p.id, time.id].map((packageId) => ({
        version: 1,
        payload: { packageId, customerId: w.customerId },
      })),
    );

    expect(await statusOf(other, untouched.id)).toBe('active');
    expect(await usages(other, untouched.id)).toEqual([]);
    expect(await expiryAudits(other)).toEqual([]);
    expect(await expiryEvents(other)).toEqual([]);
  });

  it('takes the session of a completion of D before closing, however old', async () => {
    const w = await world();
    const p = await pack(w);
    const onTime = await appointment(w);
    await appointment(w, '2020-03-11T03:00:00Z');
    await run(w, AFTER);
    expect(await usages(w, p.id)).toEqual([
      { itemId: p.itemId, kind: 'auto', sessions: null, appointmentId: onTime },
      { itemId: p.itemId, kind: 'expiry', sessions: 4, appointmentId: null },
    ]);
    expect(await statusOf(w, p.id)).toBe('expired');
  });

  it('takes the session of a completion committed after the catch-up', async () => {
    const w = await world();
    const p = await pack(w);
    let late: string | undefined;
    await whileLocked(
      w,
      p.id,
      () => run(w, AFTER),
      async () => {
        late = await appointment(w);
      },
    );
    expect(await usages(w, p.id)).toEqual([
      { itemId: p.itemId, kind: 'auto', sessions: null, appointmentId: late },
      { itemId: p.itemId, kind: 'expiry', sessions: 4, appointmentId: null },
    ]);
  });

  it('leaves a package renewed before its lock was taken', async () => {
    const w = await world();
    const p = await pack(w);
    await whileLocked(
      w,
      p.id,
      () => run(w, AFTER),
      async (tx) => expect(await renew(w, tx, p.id)).toMatchObject({ ok: true }),
    );
    expect(await statusOf(w, p.id)).toBe('active');
    expect(await usages(w, p.id)).toEqual([]);
    expect(await expiryAudits(w)).toEqual([]);
    expect(await expiryEvents(w)).toEqual([]);
  });

  it('either renews or expires under a concurrent renewal, never both', async () => {
    const w = await world();
    const p = await pack(w);
    const [, renewal] = await Promise.all([
      run(w, AFTER),
      withTenant(w.tenantId, (tx) => renew(w, tx, p.id)),
    ]);
    expect(await statusOf(w, p.id)).toBe(renewal.ok ? 'active' : 'expired');
    expect(await usages(w, p.id)).toHaveLength(renewal.ok ? 0 : 1);
    expect(await expiryEvents(w)).toHaveLength(renewal.ok ? 0 : 1);
  });

  it('takes one automatic session when the completion event runs beside the job', async () => {
    const w = await world();
    const p = await pack(w);
    const a = await appointment(w);
    await Promise.all([run(w, AFTER), consume(w, a)]);
    expect(await usages(w, p.id)).toEqual([
      { itemId: p.itemId, kind: 'auto', sessions: null, appointmentId: a },
      { itemId: p.itemId, kind: 'expiry', sessions: 4, appointmentId: null },
    ]);
  });

  it('rolls a failing package back whole and still closes the next one', async () => {
    const w = await world();
    const failing = await pack(w);
    const next = await pack(w);
    const lines: string[] = [];
    await run(w, AFTER, {
      logger: createLogger('warn', { write: (line) => void lines.push(String(line)) }),
      // Fails the transaction that closes `failing`, after its writes and before the commit.
      inTenant: (fn) =>
        withTenant(w.tenantId, async (tx) => {
          const result = await fn(tx);
          const { rows: closed } = await tx.execute(sql`SELECT 1 FROM customer_packages
            WHERE id = ${failing.id} AND status = 'expired'`);
          if (closed.length > 0) throw new Error('PRIVATE');
          return result;
        }),
    });
    expect(await statusOf(w, failing.id)).toBe('active');
    expect(await usages(w, failing.id)).toEqual([]);
    expect(await statusOf(w, next.id)).toBe('expired');
    expect((await expiryAudits(w)).map((row) => row.objectId)).toEqual([next.id]);
    expect((await expiryEvents(w)).map((row) => row.payload.packageId)).toEqual([next.id]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('PACKAGE_EXPIRY_FAILED');
    expect(lines[0]).not.toContain('PRIVATE');
    expect(lines[0]).not.toContain(w.customerId);
  });
});
