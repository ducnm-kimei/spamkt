// S13-05a: seeds for the portal package API over bookingWorld(). Rows are written as the owner role
// (asOwnerTenant) like portal-clinical.fixture.ts; appointments and auto usages reuse clinicalSeeds.
import { v7 as uuid } from 'uuid';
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
           (id, tenant_id, customer_id, title, created_by, internal_note, reference_price_vnd, expires_on)
         VALUES ($1, $2, $3, $4, $5, $6, $7, ${seed.expiresOnSql ?? 'NULL'})`,
        [
          id,
          w.f.ta,
          customerId,
          seed.title ?? 'Package',
          w.f.actors.owner.userId,
          seed.internalNote ?? null,
          seed.referencePriceVnd ?? null,
        ],
      );
      await client.query(
        `INSERT INTO customer_package_items (id, tenant_id, package_id, service_id, sessions_included)
         VALUES ($1, $2, $3, $4, $5)`,
        [itemId, w.f.ta, id, w.f.svc, seed.included ?? 10],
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
         VALUES ($1, $2, $3, $4, 'manual', $5, $6)`,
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

  return { ...base, pack, setStatus, manualUse, reverse };
}
