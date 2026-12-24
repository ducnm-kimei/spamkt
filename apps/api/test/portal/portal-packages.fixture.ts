// S13-05a: seeds for the portal package API over bookingWorld(). Rows are written as the owner role
// (asOwnerTenant) like portal-clinical.fixture.ts; appointments and auto usages reuse clinicalSeeds.
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import type { BookingWorld } from './portal-booking.fixture.js';
import { clinicalSeeds } from './portal-clinical.fixture.js';

export type PackSeed = {
  included?: number;
  title?: string;
  status?: 'active' | 'completed' | 'cancelled';
  /** SQL date expression evaluated in Vietnam time, e.g. `(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`. */
  expiresOnSql?: string;
  internalNote?: string;
  referencePriceVnd?: number;
  cancelReason?: string;
  branchId?: string;
  serviceId?: string;
  /** A time package: uncapped line; needs `expiresOnSql`. */
  time?: boolean;
};

export function packageSeeds(w: BookingWorld) {
  const base = clinicalSeeds(w);

  const pack = async (
    customerId: string,
    seed: PackSeed = {},
  ): Promise<{ id: string; itemId: string }> => {
    const id = uuid();
    const itemId = uuid();
    await asOwnerTenant(w.f.ta, async (client) => {
      await client.query(
        `INSERT INTO customer_packages
           (id, tenant_id, customer_id, title, created_by, internal_note, reference_price_vnd, branch_id, expires_on,
            kind, valid_days)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${seed.expiresOnSql ?? 'NULL'}, $9, $10)`,
        [
          id,
          w.f.ta,
          customerId,
          seed.title ?? 'Package',
          w.f.actors.owner.userId,
          seed.internalNote ?? null,
          seed.referencePriceVnd ?? null,
          seed.branchId ?? null,
          seed.time ? 'time' : 'sessions',
          seed.time ? 30 : null,
        ],
      );
      await client.query(
        `INSERT INTO customer_package_items (id, tenant_id, package_id, service_id, sessions_included)
         VALUES ($1, $2, $3, $4, $5)`,
        [itemId, w.f.ta, id, seed.serviceId ?? w.f.svc, seed.time ? null : (seed.included ?? 10)],
      );
      return undefined;
    });
    return { id, itemId };
  };

  /** Status changes go last: a cancel stamps the reason after the usages exist. */
  const setStatus = (packageId: string, status: 'completed' | 'cancelled', reason?: string) =>
    asOwnerTenant(w.f.ta, (client) =>
      client.query(`UPDATE customer_packages SET status = $2, cancel_reason = $3 WHERE id = $1`, [
        packageId,
        status,
        status === 'cancelled' ? (reason ?? 'cancelled') : null,
      ]),
    );

  const manualUse = async (pk: { id: string; itemId: string }, reason: string) => {
    const id = uuid();
    await asOwnerTenant(w.f.ta, (client) =>
      client.query(
        `INSERT INTO customer_package_usages
           (id, tenant_id, package_id, package_item_id, kind, reason, actor_user_id)
         VALUES ($1, $2, $3, $4, 'manual_use', $5, $6)`,
        [id, w.f.ta, pk.id, pk.itemId, reason, w.f.actors.owner.userId],
      ),
    );
    return id;
  };

  const reverse = async (pk: { id: string; itemId: string }, usageId: string, reason: string) => {
    const id = uuid();
    await asOwnerTenant(w.f.ta, (client) =>
      client.query(
        `INSERT INTO customer_package_usages
           (id, tenant_id, package_id, package_item_id, kind, reverses_usage_id, reason, actor_user_id)
         VALUES ($1, $2, $3, $4, 'manual_reversal', $5, $6, $7)`,
        [id, w.f.ta, pk.id, pk.itemId, usageId, reason, w.f.actors.owner.userId],
      ),
    );
    return id;
  };

  /** A future appointment `hours` from now (distinct hours per performer: no overlap). */
  const futureAppointment = async (
    customerId: string,
    o: { hours: number; status: string; branchId?: string; serviceId?: string },
  ): Promise<string> => {
    const id = uuid();
    const proposed = o.status === 'proposed';
    await withTenant(w.f.ta, (tx) =>
      tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
          performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by,
          proposed_starts_at, proposed_ends_at, proposed_expires_at)
        VALUES (${id}::uuid, ${w.f.ta}::uuid, ${customerId}::uuid,
          ${o.branchId ?? w.f.branchA}::uuid, ${o.serviceId ?? w.f.svc}::uuid,
          ${w.f.actors.tech.userId}::uuid, now() + ${`${o.hours} hours`}::interval,
          now() + ${`${o.hours} hours`}::interval + interval '30 minutes',
          now() + ${`${o.hours} hours`}::interval + interval '30 minutes', ${o.status}, 'staff',
          ${w.f.actors.owner.userId}::uuid,
          ${proposed ? sql`now() + ${`${o.hours + 1} hours`}::interval` : sql`NULL::timestamptz`},
          ${proposed ? sql`now() + ${`${o.hours + 1} hours`}::interval + interval '30 minutes'` : sql`NULL::timestamptz`},
          ${proposed ? sql`now() + interval '1 hour'` : sql`NULL::timestamptz`})`),
    );
    return id;
  };

  /** A second branch and a second service of tenant A (not attached to the portal catalog). */
  const extras = async () => {
    const branchId = uuid();
    const serviceId = uuid();
    await withTenant(w.f.ta, async (tx) => {
      await tx.execute(
        sql`INSERT INTO branches (id, tenant_id, name) VALUES (${branchId}::uuid, ${w.f.ta}::uuid, ${`Other branch ${branchId}`})`,
      );
      await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
        VALUES (${serviceId}::uuid, ${w.f.ta}::uuid, ${`Other service ${serviceId}`}, 30)`);
      // appointments FKs: (branch, service) in branch_services and (branch, performer) in branch_performers.
      await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id) VALUES
        (${w.f.ta}::uuid, ${branchId}::uuid, ${w.f.svc}::uuid),
        (${w.f.ta}::uuid, ${branchId}::uuid, ${serviceId}::uuid),
        (${w.f.ta}::uuid, ${w.f.branchA}::uuid, ${serviceId}::uuid)`);
      await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
        VALUES (${w.f.ta}::uuid, ${branchId}::uuid, ${w.f.actors.tech.userId}::uuid)`);
    });
    return { branchId, serviceId };
  };

  return { ...base, pack, setStatus, manualUse, reverse, futureAppointment, extras };
}
