// S13-01c: the appointment.completed auto-use consumer and the hourly 48 h catch-up of customer
// packages, against real spa_app and RLS. Appointments and backdated packages are seeded as the
// owner so the completion and creation times can be chosen. No external service.
import { createLogger } from '@spamkt/logger';
import {
  campaignTickSlot,
  JOB_CATALOGUE,
  jobRequestSchema,
  nextCampaignTickSlot,
} from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  createPackageReconcileHandlers,
  customerPackageAutoUseSubscription,
  packageReconcileJobId,
} from '../../src/modules/customer/packages/customer-package-auto-use.js';
import { useSession } from '../../src/modules/customer/packages/customer-package-ledger.repository.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { WORKER_REGISTRATIONS } from '../../src/platform/queue/worker.module.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);
afterEach(() => vi.restoreAllMocks());

const HOUR = 3_600_000;
/** After the packages of a test were created (a package only serves later completions). */
const soon = () => new Date(Date.now() + HOUR).toISOString();
const iso = (ms: number) => new Date(ms).toISOString();

async function world() {
  const tenantId = await createTestTenant(`Auto use ${uuidv7()}`);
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
      [C, s2],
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

/** One package; `lines` are [serviceId, sessions] (default: s1 x 1). `createdAt` backdates it. */
async function pack(
  w: World,
  options: {
    customerId?: string;
    lines?: readonly (readonly [string, number])[];
    sessions?: number;
    branchId?: string | null;
    expiresOn?: string | null;
    createdAt?: number;
    /** A time package: uncapped lines; needs `expiresOn`. */
    time?: boolean;
  } = {},
) {
  const id = uuidv7();
  const lines = options.lines ?? [[w.s1, options.sessions ?? 1] as const];
  const itemIds = lines.map(() => uuidv7());
  await asOwnerTenant(w.tenantId, async (client) => {
    await client.query(
      `INSERT INTO customer_packages
         (id, tenant_id, customer_id, title, branch_id, expires_on, created_by, created_at,
          kind, valid_days)
       VALUES ($1, $2, $3, 'Package', $4, $5, $6, $7::timestamptz, $8, $9)`,
      [
        id,
        w.tenantId,
        options.customerId ?? w.customerId,
        options.branchId ?? null,
        options.expiresOn ?? null,
        w.userId,
        iso(options.createdAt ?? Date.now()),
        options.time ? 'time' : 'sessions',
        options.time ? 30 : null,
      ],
    );
    for (const [index, [serviceId, sessions]] of lines.entries()) {
      await client.query(
        `INSERT INTO customer_package_items (id, tenant_id, package_id, service_id, sessions_included)
         VALUES ($1, $2, $3, $4, $5)`,
        [itemIds[index], w.tenantId, id, serviceId, options.time ? null : sessions],
      );
    }
  });
  return { id, itemId: itemIds[0]!, itemIds };
}

async function appointment(
  w: World,
  options: {
    customerId?: string;
    branchId?: string;
    serviceId?: string;
    completedAt?: string;
  } = {},
) {
  const id = uuidv7();
  const completedAt = options.completedAt ?? soon();
  await asOwnerTenant(w.tenantId, async (client) => {
    await client.query(
      `INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
         performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz - interval '1 hour', $7::timestamptz,
         $7::timestamptz, 'completed', 'staff', $6)`,
      [
        id,
        w.tenantId,
        options.customerId ?? w.customerId,
        options.branchId ?? w.B,
        options.serviceId ?? w.s1,
        w.userId,
        completedAt,
      ],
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

const consume = (
  w: World,
  appointmentId: string,
  over: { customerId?: string; serviceId?: string; branchId?: string } = {},
) =>
  customerPackageAutoUseSubscription.handle({
    eventId: uuidv7(),
    tenantId: w.tenantId,
    data: {
      appointmentId,
      customerId: over.customerId ?? w.customerId,
      serviceId: over.serviceId ?? w.s1,
      branchId: over.branchId ?? w.B,
    },
  });

const usages = (w: World) =>
  rows<{ packageId: string; itemId: string; kind: string; appointmentId: string | null }>(
    w,
    sql`SELECT package_id AS "packageId", package_item_id AS "itemId", kind,
        appointment_id AS "appointmentId" FROM customer_package_usages ORDER BY created_at, id`,
  );
const usageCount = async (w: World) => (await usages(w)).length;
const statusOf = async (w: World, packageId: string) =>
  (
    await rows<{ status: string }>(
      w,
      sql`SELECT status FROM customer_packages WHERE id = ${packageId}`,
    )
  )[0]!.status;
const autoAudits = (w: World) =>
  rows<{ actorKind: string; objectId: string; after: Record<string, unknown> }>(
    w,
    sql`SELECT actor_kind AS "actorKind", object_id::text AS "objectId", after FROM audit_logs
      WHERE action = 'customer.package_auto_used' ORDER BY created_at, id`,
  );
const jobs = (w: World) =>
  rows<{ id: string; slot: string }>(
    w,
    sql`SELECT id::text, payload->'data'->>'slot' AS slot FROM outbox_events
      WHERE event_type = 'queue.job' AND payload->>'type' = 'customer_package.reconcile'
      ORDER BY payload->'data'->>'slot'`,
  );

class Delayed extends Error {
  constructor(readonly ms: number) {
    super('TEST_DELAYED');
  }
}
const jobContext = (tenantId: string) => ({
  tenantId,
  jobId: uuidv7(),
  inTenant: <T>(fn: (tx: Tx) => Promise<T>) => withTenant(tenantId, fn),
  delay: async (ms: number): Promise<never> => {
    throw new Delayed(ms);
  },
  rateLimit: async (): Promise<never> => {
    throw new Error('UNEXPECTED_RATE_LIMIT');
  },
});
const reconcile = (w: World, at: number, slot = campaignTickSlot(at)) => {
  const runner = createPackageReconcileHandlers({
    now: () => at,
    logger: createLogger('silent'),
  })['customer_package.reconcile']![1] as JobRunner;
  return runner.run({ slot }, jobContext(w.tenantId));
};

describe('customer_package.reconcile catalogue and registration', () => {
  const request = {
    tenantId: '0198b0f0-0000-7000-8000-000000000001',
    type: 'customer_package.reconcile',
    version: 1,
    data: { slot: '2026-12-03T08' },
  };

  it('is a v1 maintenance job with a strict hourly slot', () => {
    expect(JOB_CATALOGUE).toHaveProperty(['customer_package.reconcile', 'queue'], 'maintenance');
    expect(jobRequestSchema.safeParse(request).success).toBe(true);
    for (const data of [{}, { slot: '2026-12-03T08', extra: true }, { slot: '2026-12-03T24' }])
      expect(jobRequestSchema.safeParse({ ...request, data }).success).toBe(false);
    expect(jobRequestSchema.safeParse({ ...request, version: 2 }).success).toBe(false);
  });

  it('is registered on the maintenance worker with a tenant/slot job id', () => {
    expect(WORKER_REGISTRATIONS.find((r) => r.queue === 'maintenance')?.handlers).toHaveProperty([
      'customer_package.reconcile',
    ]);
    const slot = campaignTickSlot(Date.now());
    const [a, b] = [uuidv7(), uuidv7()];
    expect(packageReconcileJobId(a.toUpperCase(), slot)).toBe(packageReconcileJobId(a, slot));
    expect(packageReconcileJobId(a, slot)).not.toBe(packageReconcileJobId(b, slot));
  });
});

describe('customerPackageAutoUseSubscription', () => {
  const valid = () => ({
    appointmentId: uuidv7(),
    customerId: uuidv7(),
    serviceId: uuidv7(),
    branchId: uuidv7(),
  });

  it('is appointment.completed v1 and rejects an extra or a missing key', () => {
    const { schema, type, version } = customerPackageAutoUseSubscription;
    expect([type, version]).toEqual(['appointment.completed', 1]);
    expect(schema.safeParse(valid()).success).toBe(true);
    expect(schema.safeParse({ ...valid(), extra: 1 }).success).toBe(false);
    for (const key of Object.keys(valid())) {
      const data: Record<string, unknown> = valid();
      delete data[key];
      expect(schema.safeParse(data).success).toBe(false);
    }
  });

  it('takes one session once for three deliveries and writes one system audit entry', async () => {
    const w = await world();
    const p = await pack(w, { sessions: 5 });
    const a = await appointment(w);
    await consume(w, a);
    await consume(w, a);
    await consume(w, a);
    expect(await usages(w)).toEqual([
      { packageId: p.id, itemId: p.itemId, kind: 'auto', appointmentId: a },
    ]);
    const [usage] = await rows<{ id: string }>(w, sql`SELECT id FROM customer_package_usages`);
    expect(await autoAudits(w)).toEqual([
      {
        actorKind: 'system',
        objectId: p.id,
        after: {
          appointmentId: a,
          customerId: w.customerId,
          itemId: p.itemId,
          usageId: usage!.id,
          completed: false,
        },
      },
    ]);
  });

  it('serves a time package once per appointment and never completes it (S31-03)', async () => {
    const w = await world();
    const p = await pack(w, { time: true, expiresOn: '2999-01-01' });
    const [a, b] = [await appointment(w), await appointment(w)];
    await consume(w, a);
    await consume(w, a);
    await consume(w, b);
    expect((await usages(w)).map((u) => [u.packageId, u.appointmentId])).toEqual([
      [p.id, a],
      [p.id, b],
    ]);
    expect(await statusOf(w, p.id)).toBe('active');
  });

  it('skips an expired time package and takes the next one (S31-03)', async () => {
    const w = await world();
    await pack(w, { time: true, expiresOn: '2031-03-10' });
    const next = await pack(w, { sessions: 2 });
    await consume(w, await appointment(w, { completedAt: '2031-03-11T10:00:00Z' }));
    expect((await usages(w)).map((u) => u.packageId)).toEqual([next.id]);
  });

  it('takes the line of the completed service in a two-line package', async () => {
    const w = await world();
    const p = await pack(w, {
      lines: [
        [w.s1, 2],
        [w.s2, 2],
      ],
    });
    await consume(w, await appointment(w, { serviceId: w.s2 }), { serviceId: w.s2 });
    expect((await usages(w)).map((u) => u.itemId)).toEqual([p.itemIds[1]]);
  });

  it('serves any branch from a package without a branch, a branch package only its own', async () => {
    const w = await world();
    const open = await pack(w, { sessions: 2 });
    await consume(w, await appointment(w, { branchId: w.C }), { branchId: w.C });
    expect((await usages(w)).map((u) => u.packageId)).toEqual([open.id]);

    const w2 = await world();
    const atB = await pack(w2, { branchId: w2.B });
    await consume(w2, await appointment(w2, { branchId: w2.C }), { branchId: w2.C });
    expect(await usageCount(w2)).toBe(0);
    await consume(w2, await appointment(w2, { branchId: w2.B }), { branchId: w2.B });
    expect((await usages(w2)).map((u) => u.packageId)).toEqual([atB.id]);
  });

  it('skips an expired package and serves one that expires on the completion day (Vietnam)', async () => {
    const w = await world();
    await pack(w, { expiresOn: '2031-03-10' });
    await consume(w, await appointment(w, { completedAt: '2031-03-11T10:00:00Z' }));
    expect(await usageCount(w)).toBe(0);
    await consume(w, await appointment(w, { completedAt: '2031-03-10T10:00:00Z' }));
    expect(await usageCount(w)).toBe(1);
  });

  it('serves a package of a merged profile and completes the package on the last session', async () => {
    const w = await world();
    const merged = uuidv7();
    await withTenant(w.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
        VALUES (${merged}, ${w.tenantId}, 'manual')`),
    );
    const p = await pack(w, { customerId: merged });
    const a = await appointment(w, { customerId: merged });
    await withTenant(w.tenantId, (tx) =>
      tx.execute(sql`UPDATE customers SET merged_into_id = ${w.customerId}, merged_at = now()
        WHERE id = ${merged}`),
    );
    await consume(w, a, { customerId: merged });
    expect((await usages(w)).map((u) => u.packageId)).toEqual([p.id]);
    expect(await statusOf(w, p.id)).toBe('completed');
    expect((await autoAudits(w))[0]!.after).toMatchObject({
      customerId: w.customerId,
      completed: true,
    });
  });

  it('a manual and an automatic use never exceed the sessions included', async () => {
    const w = await world();
    const p = await pack(w);
    const a = await appointment(w);
    await Promise.all([
      withTenant(w.tenantId, (tx) =>
        useSession(tx, {
          packageId: p.id,
          itemId: p.itemId,
          reason: 'Manual',
          actorUserId: w.userId,
        }),
      ),
      consume(w, a),
    ]);
    expect(await usageCount(w)).toBe(1);
    expect(await statusOf(w, p.id)).toBe('completed');
  });

  it('arms the current and next hour only while a live package exists', async () => {
    const t0 = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(t0);
    const none = await world();
    await consume(none, await appointment(none));
    expect(await jobs(none)).toEqual([]);

    const w = await world();
    await pack(w, { sessions: 3 });
    await consume(w, await appointment(w));
    expect(await jobs(w)).toEqual(
      [campaignTickSlot(t0), nextCampaignTickSlot(campaignTickSlot(t0))].map((slot) => ({
        slot,
        id: packageReconcileJobId(w.tenantId, slot),
      })),
    );
  });
});

describe('customer_package.reconcile runner', () => {
  it('moves a job that is early back to delayed', async () => {
    const w = await world();
    const at = Date.now();
    await expect(
      reconcile(w, at, nextCampaignTickSlot(campaignTickSlot(at))),
    ).rejects.toBeInstanceOf(Delayed);
  });

  it('ignores a completion before the package or older than 48 h', async () => {
    const w = await world();
    const at = Date.now();
    await pack(w, { createdAt: at - HOUR, sessions: 5 });
    await appointment(w, { completedAt: iso(at - 2 * HOUR) });
    await reconcile(w, at);
    expect(await usageCount(w)).toBe(0);

    const old = await world();
    await pack(old, { createdAt: at - 72 * HOUR, sessions: 5 });
    await appointment(old, { completedAt: iso(at - 49 * HOUR) });
    await reconcile(old, at);
    expect(await usageCount(old)).toBe(0);
  });

  it('catches a missed completion once, schedules the next hour and leaves another tenant alone', async () => {
    const w = await world();
    const other = await world();
    const at = Date.now();
    const p = await pack(w, { createdAt: at - 3 * HOUR, sessions: 5 });
    const a = await appointment(w, { completedAt: iso(at - HOUR) });
    await pack(other, { createdAt: at - 3 * HOUR, sessions: 5 });
    await appointment(other, { completedAt: iso(at - HOUR) });

    await reconcile(w, at);
    expect(await usages(w)).toEqual([
      { packageId: p.id, itemId: p.itemId, kind: 'auto', appointmentId: a },
    ]);
    expect((await autoAudits(w)).map((row) => [row.actorKind, row.objectId])).toEqual([
      ['system', p.id],
    ]);
    const next = nextCampaignTickSlot(campaignTickSlot(at));
    expect(await jobs(w)).toContainEqual({
      slot: next,
      id: packageReconcileJobId(w.tenantId, next),
    });

    await reconcile(w, at);
    expect(await usageCount(w)).toBe(1);
    expect(await autoAudits(w)).toHaveLength(1);
    expect(await usageCount(other)).toBe(0);
    expect(await jobs(other)).toEqual([]);
  });

  it('catches a missed completion of a time package once (S31-03)', async () => {
    const w = await world();
    const at = Date.now();
    const p = await pack(w, { time: true, expiresOn: '2999-01-01', createdAt: at - 3 * HOUR });
    const a = await appointment(w, { completedAt: iso(at - HOUR) });
    await reconcile(w, at);
    await reconcile(w, at);
    expect(await usages(w)).toEqual([
      { packageId: p.id, itemId: p.itemId, kind: 'auto', appointmentId: a },
    ]);
  });

  it('does not re-arm and writes nothing when no live package exists', async () => {
    const w = await world();
    const at = Date.now();
    const p = await pack(w, { createdAt: at - 3 * HOUR });
    await appointment(w, { completedAt: iso(at - HOUR) });
    await withTenant(w.tenantId, (tx) =>
      tx.execute(sql`UPDATE customer_packages SET status = 'cancelled', cancel_reason = 'x'
        WHERE id = ${p.id}`),
    );
    await reconcile(w, at);
    expect(await jobs(w)).toEqual([]);
    expect(await usageCount(w)).toBe(0);
  });
});
