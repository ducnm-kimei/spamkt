// S12-03c (CLAUDE.md invariants 1, 2, 7): who a customer appointment push goes to, re-read at send
// time. Raw SQL inside the caller's withTenant; every statement also filters on the tenant of the
// transaction. A device is reachable only through a LIVE customer session of the appointment's
// owner (the merge-kept customer): never another customer, never a staff subscription.
import { effectivePushPrivacy, type CustomerPushKind } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import { LIVE_SESSION_SQL } from '../auth/customer-session.repository.js';

const TENANT = sql`current_setting('app.tenant_id')::uuid`;
export const CUSTOMER_PUSH_DEVICES_MAX = 50;

/** The appointment status each kind is about; anything else at send time means "stale, skip". */
const KIND_STATUS: Record<CustomerPushKind, string> = {
  appointment_confirmed: 'confirmed',
  appointment_rescheduled: 'confirmed',
  appointment_reminder: 'confirmed',
  appointment_proposed: 'proposed',
  appointment_rejected: 'rejected',
  appointment_cancelled: 'cancelled',
};

export type CustomerDeviceRow = {
  readonly id: string;
  readonly endpoint_enc: Buffer;
  readonly p256dh_enc: Buffer;
  readonly auth_enc: Buffer;
  readonly updatedAt: string;
};

/** The customer (merge-kept) the appointment belongs to, only while it is in the kind's state. */
export async function readOwner(
  tx: Tx,
  appointmentId: string,
  kind: CustomerPushKind,
): Promise<string | undefined> {
  const future = kind === 'appointment_reminder' ? sql`AND a.starts_at > now()` : sql``;
  const { rows } = await tx.execute<{ owner: string }>(sql`
    SELECT COALESCE(c.merged_into_id, a.customer_id)::text AS owner
      FROM appointments a
      JOIN customers c ON (c.tenant_id, c.id) = (a.tenant_id, a.customer_id)
     WHERE a.tenant_id = ${TENANT}
       AND a.id = ${appointmentId}::uuid
       AND a.status = ${KIND_STATUS[kind]}
       ${future}`);
  return rows[0]?.owner;
}

export async function tenantView(tx: Tx): Promise<{ privacy: boolean; spaName: string | null }> {
  const { rows } = await tx.execute<{ settings: unknown; display_name: string | null }>(sql`
    SELECT t.settings, ps.display_name
      FROM tenants t LEFT JOIN portal_settings ps ON ps.tenant_id = t.id
     WHERE t.id = ${TENANT}`);
  const row = rows[0];
  // Fail closed: no tenant row means privacy on (effectivePushPrivacy of nothing) and no name.
  return { privacy: effectivePushPrivacy(row?.settings), spaName: row?.display_name ?? null };
}

/** Devices of live sessions of the owner's accounts (same predicate as the session guard). */
export async function liveDevices(tx: Tx, ownerCustomerId: string): Promise<CustomerDeviceRow[]> {
  const { rows } = await tx.execute<CustomerDeviceRow>(sql`
    SELECT sub.id::text AS id, sub.endpoint_enc, sub.p256dh_enc, sub.auth_enc,
           sub.updated_at::text AS "updatedAt"
      FROM customer_push_subscriptions sub
      JOIN customer_sessions s
        ON (s.tenant_id, s.id, s.customer_account_id)
         = (sub.tenant_id, sub.customer_session_id, sub.customer_account_id)
      JOIN customer_accounts acc ON (acc.tenant_id, acc.id) = (s.tenant_id, s.customer_account_id)
      JOIN customers cu ON (cu.tenant_id, cu.id) = (acc.tenant_id, acc.customer_id)
      JOIN tenants t ON t.id = s.tenant_id
     WHERE sub.tenant_id = ${TENANT}
       AND acc.customer_id = ${ownerCustomerId}::uuid
       AND ${LIVE_SESSION_SQL}
     ORDER BY sub.created_at, sub.id
     LIMIT ${CUSTOMER_PUSH_DEVICES_MAX}`);
  return rows;
}

/** 404/410: drops the device unless it registered again meanwhile (updated_at moved). */
export async function deleteIfUnchanged(tx: Tx, id: string, updatedAt: string): Promise<boolean> {
  const { rows } = await tx.execute(sql`
    DELETE FROM customer_push_subscriptions
     WHERE tenant_id = ${TENANT} AND id = ${id}::uuid AND updated_at = ${updatedAt}::timestamptz
     RETURNING id`);
  return rows.length === 1;
}
