// S31-06: the 7-day and 1-day expiry reminders recorded by the daily package job, against real
// spa_app and RLS. The last usable day D is in the real past; the job's clock is injected. Packages
// are seeded as the owner to choose their days and statuses. No external service.
import { createLogger } from '@spamkt/logger';
import { utcMsToLocal } from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  PACKAGE_EXPIRING_EVENT,
  packageExpiringEventSchema,
} from '../../src/modules/customer/packages/customer-package-events.js';
import { createPackageExpiryHandlers } from '../../src/modules/customer/packages/customer-package-expiry.job.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const D = '2020-03-10';
const vn = (local: string) => Date.parse(`${local}+07:00`);
/** The Vietnam day `days` before D (after it when negative). */
const before = (days: number) =>
  new Date(Date.parse(`${D}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
/** A run of the day that is `days` before D. */
const at = (days: number, time = '08:00:00') => vn(`${before(days)}T${time}`);

async function world() {
  const tenantId = await createTestTenant(`Expiring ${uuidv7()}`);
  const [userId, serviceId, customerId] = [uuidv7(), uuidv7(), uuidv7()];
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
      VALUES (${userId}, ${tenantId}, 'Sale', ${`${userId}@example.test`}, 'active')`);
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
      VALUES (${serviceId}, ${tenantId}, ${`Service ${serviceId}`}, 30)`);
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${customerId}, ${tenantId}, 'manual')`);
  });
  return { tenantId, userId, serviceId, customerId };
}
type World = Awaited<ReturnType<typeof world>>;

/** One package of last day D with one line. */
async function pack(
  w: World,
  options: { status?: 'active' | 'completed' | 'cancelled' | 'expired'; time?: boolean } = {},
) {
  const id = uuidv7();
  const status = options.status ?? 'active';
  await asOwnerTenant(w.tenantId, async (client) => {
    await client.query(
      `INSERT INTO customer_packages
         (id, tenant_id, customer_id, title, expires_on, created_by, created_at, kind, valid_days,
          status, cancel_reason)
       VALUES ($1, $2, $3, 'Package', $4, $5, '2019-01-01T00:00:00Z', $6, $7, $8, $9)`,
      [
        id,
        w.tenantId,
        w.customerId,
        D,
        w.userId,
        options.time ? 'time' : 'sessions',
        options.time ? 30 : null,
        status,
        status === 'cancelled' ? 'Test' : null,
      ],
    );
    await client.query(
      `INSERT INTO customer_package_items (id, tenant_id, package_id, service_id, sessions_included)
       VALUES ($1, $2, $3, $4, $5)`,
      [uuidv7(), w.tenantId, id, w.serviceId, options.time ? null : 5],
    );
  });
  return id;
}

const rows = <T extends Record<string, unknown>>(w: World, query: SQL) =>
  withTenant(w.tenantId, async (tx) => (await tx.execute<T>(query)).rows);

const events = (w: World) =>
  rows<{ version: number; payload: Record<string, unknown> }>(
    w,
    sql`SELECT payload_version AS version, payload FROM outbox_events
      WHERE event_type = ${PACKAGE_EXPIRING_EVENT}
      ORDER BY payload->>'packageId', (payload->>'daysBefore')::int DESC`,
  );
const packageRow = async (w: World, packageId: string) =>
  (
    await rows<{ status: string; version: number; seven: boolean; one: boolean }>(
      w,
      sql`SELECT status, version, expiring_7_at IS NOT NULL AS seven,
          expiring_1_at IS NOT NULL AS one
        FROM customer_packages WHERE id = ${packageId}`,
    )
  )[0]!;

const event = (w: World, packageId: string, daysBefore: 7 | 1, expiresOn = D) => ({
  version: 1,
  payload: { packageId, customerId: w.customerId, daysBefore, expiresOn },
});

type InTenant = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

function run(w: World, now: number, inTenant?: InTenant): Promise<void> {
  const runner = createPackageExpiryHandlers({
    now: () => now,
    logger: createLogger('silent'),
  })['customer_package.expire']![1] as JobRunner;
  return runner.run(
    { day: utcMsToLocal(now).date },
    {
      tenantId: w.tenantId,
      jobId: uuidv7(),
      inTenant: inTenant ?? ((fn) => withTenant(w.tenantId, fn)),
      delay: async (): Promise<never> => {
        throw new Error('UNEXPECTED_DELAY');
      },
      rateLimit: async (): Promise<never> => {
        throw new Error('UNEXPECTED_RATE_LIMIT');
      },
    },
  );
}

describe('package.expiring reminders', () => {
  it.each([
    [7, 7 as const],
    [6, 7 as const],
    [1, 1 as const],
    [0, 1 as const],
  ])(
    'records at %i days before the last day the mark %i, with nothing overdue',
    async (days, mark) => {
      const w = await world();
      const p = await pack(w);
      await run(w, at(days));
      expect(await events(w)).toEqual([event(w, p, mark)]);
      // A reminder mark is not an edit of the package: its version stays.
      expect(await packageRow(w, p)).toEqual({
        status: 'active',
        version: 1,
        seven: mark === 7,
        one: mark === 1,
      });
    },
  );

  it.each([8, 5, 2])('records nothing %i days before the last day', async (days) => {
    const w = await world();
    const p = await pack(w);
    await run(w, at(days));
    expect(await events(w)).toEqual([]);
    expect(await packageRow(w, p)).toMatchObject({ seven: false, one: false });
  });

  it('records nothing after the last day and expires the package as before', async () => {
    const w = await world();
    const p = await pack(w);
    await run(w, at(-1));
    expect(await events(w)).toEqual([]);
    expect(await packageRow(w, p)).toMatchObject({ status: 'expired', seven: false, one: false });
  });

  it('records mark 7 once across the Vietnam midnight', async () => {
    const w = await world();
    const p = await pack(w);
    await run(w, at(7, '23:59:00'));
    await run(w, at(6, '00:05:00'));
    expect(await events(w)).toEqual([event(w, p, 7)]);
  });

  it.each([
    [7, 7 as const],
    [1, 1 as const],
  ])('records mark %i days once when the job is replayed', async (days, mark) => {
    const w = await world();
    const p = await pack(w);
    await run(w, at(days));
    await run(w, at(days));
    expect(await events(w)).toEqual([event(w, p, mark)]);
  });

  it('records one event under two concurrent runs', async () => {
    const w = await world();
    const p = await pack(w);
    await Promise.all([run(w, at(7)), run(w, at(7))]);
    expect(await events(w)).toEqual([event(w, p, 7)]);
  });

  it('records each mark of the same package', async () => {
    const w = await world();
    const p = await pack(w);
    await run(w, at(7));
    await run(w, at(1));
    expect(await events(w)).toEqual([event(w, p, 7), event(w, p, 1)]);
  });

  it.each(['completed', 'cancelled', 'expired'] as const)(
    'records nothing for a %s package',
    async (status) => {
      const w = await world();
      const p = await pack(w, { status });
      await run(w, at(7));
      await run(w, at(1));
      expect(await events(w)).toEqual([]);
      expect(await packageRow(w, p)).toMatchObject({ seven: false, one: false });
    },
  );

  it('records a time package too', async () => {
    const w = await world();
    const p = await pack(w, { time: true });
    await run(w, at(7));
    expect(await events(w)).toEqual([event(w, p, 7)]);
  });

  it('does not repeat mark 7 after the last day moved later', async () => {
    const w = await world();
    const p = await pack(w);
    await run(w, at(7));
    await asOwnerTenant(w.tenantId, async (client) => {
      await client.query(`UPDATE customer_packages SET expires_on = $2 WHERE id = $1`, [
        p,
        before(-10),
      ]);
    });
    await run(w, at(-3)); // 7 days before the new last day
    expect(await events(w)).toEqual([event(w, p, 7)]);
  });

  it('marks the packages of its own tenant only', async () => {
    const w = await world();
    const other = await world();
    await pack(w);
    const untouched = await pack(other);
    await run(w, at(7));
    expect(await events(w)).toHaveLength(1);
    expect(await events(other)).toEqual([]);
    expect(await packageRow(other, untouched)).toMatchObject({ seven: false, one: false });
  });

  it('keeps neither the marker nor the event when the transaction fails', async () => {
    const w = await world();
    const p = await pack(w);
    // Fails the transaction that marks the package, after its writes and before the commit.
    await run(w, at(7), (fn) =>
      withTenant(w.tenantId, async (tx) => {
        const result = await fn(tx);
        const { rows: marked } = await tx.execute(sql`SELECT 1 FROM customer_packages
          WHERE id = ${p} AND expiring_7_at IS NOT NULL`);
        if (marked.length > 0) throw new Error('PRIVATE');
        return result;
      }),
    );
    expect(await events(w)).toEqual([]);
    expect(await packageRow(w, p)).toMatchObject({ seven: false });
  });

  it('carries ids, the mark and the date only', async () => {
    const w = await world();
    await pack(w);
    await run(w, at(7));
    const [{ payload }] = (await events(w)) as [{ version: number; payload: object }];
    expect(packageExpiringEventSchema.safeParse(payload).success).toBe(true);
    expect(Object.keys(payload).sort()).toEqual([
      'customerId',
      'daysBefore',
      'expiresOn',
      'packageId',
    ]);
  });
});
