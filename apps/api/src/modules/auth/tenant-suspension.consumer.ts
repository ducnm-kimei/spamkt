// Tenant side of a suspension (S1-16m; CLAUDE.md invariants 1 and 8, Q-19 (a)): spa_app revokes the
// sessions the tenant's session_cutoff_at has voided, inside withTenant, reason `tenant_suspended`.
// Login, refresh and every access token are ALREADY refused by the tenant status and the cutoff
// (SESSION_TENANT_OK), so this sweep is hygiene (session lists, audit trail) that never decides
// access. Two paths run the same batch, idempotently:
//   - the pub/sub subscriber on `tenant.suspended` (prompt, but pub/sub has no replay), and
//   - the auth.token_cleanup job (token-cleanup.job.ts), the durable reconciliation: it is requested
//     after any login or refresh of the tenant, so the first one after a reactivation sweeps whatever
//     a lost message left behind (a tenant nobody logs in to has no reachable session anyway).
// A batch locks its sessions in id order (FOR NO KEY UPDATE, as revokeUserSessions), revokes the ones
// still unrevoked and writes one auth.session_revoked (system actor) per session THIS call revoked,
// in the same transaction; a full batch says there is more. It touches sessions and their push
// subscriptions only (S3-14b; no refresh token, user or Zalo listener: the listener keeps receiving
// and storing messages, invariant 4). A second batch sweeps the customer-portal sessions the cutoff
// voided (S11-03d, reason `tenant_cutoff`); it too is hygiene only: resolveSession already refuses a
// customer session created at or before session_cutoff_at, so access never depends on it.
import { PLATFORM_TENANT_EVENTS, TENANT_SUSPENDED } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import { type Tx, withTenant } from '../../platform/db/index.js';
import type { EventSubscription } from '../../platform/outbox/subscriber.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { revokeSessions } from '../portal/auth/customer-session.repository.js';
import { deleteSessionPushSubscriptions } from '../push/push-subscriptions.repository.js';

/** Sessions revoked (and audited) per transaction. */
export const SESSION_SWEEP_BATCH = 200;

const audit = new AuditWriter();

/** One batch of the sweep in the caller's withTenant transaction: how many sessions it revoked and
 * whether the batch was full (more may remain). */
export async function revokeCutOffSessions(
  tx: Tx,
  batch = SESSION_SWEEP_BATCH,
): Promise<{ revoked: number; more: boolean }> {
  const locked = await tx.execute<{ id: string }>(sql`
    SELECT s.id FROM user_sessions AS s JOIN tenants AS t ON t.id = s.tenant_id
     WHERE s.revoked_at IS NULL AND s.idle_expires_at > now() AND s.expires_at > now()
       AND t.session_cutoff_at IS NOT NULL AND s.created_at <= t.session_cutoff_at
     ORDER BY s.id LIMIT ${batch} FOR NO KEY UPDATE OF s`);
  const staff = await revokeStaffBatch(tx, locked.rows, batch);
  const customers = await tx.execute<{ id: string }>(sql`
    SELECT s.id FROM customer_sessions AS s JOIN tenants AS t ON t.id = s.tenant_id
     WHERE s.revoked_at IS NULL AND s.expires_at > now()
       AND t.session_cutoff_at IS NOT NULL AND s.created_at <= t.session_cutoff_at
     ORDER BY s.id LIMIT ${batch} FOR NO KEY UPDATE OF s`);
  const customer = await revokeSessions(tx, {
    where: { sessionIds: customers.rows.map((r) => r.id) },
    reason: 'tenant_cutoff',
    actor: { kind: 'system' },
  });
  return {
    revoked: staff.revoked + customer,
    more: staff.more || customers.rows.length === batch,
  };
}

async function revokeStaffBatch(
  tx: Tx,
  lockedRows: readonly { id: string }[],
  batch: number,
): Promise<{ revoked: number; more: boolean }> {
  if (lockedRows.length === 0) return { revoked: 0, more: false };
  const revoked = await tx.execute<{ id: string; user_id: string }>(sql`
    UPDATE user_sessions SET revoked_at = now(), revoke_reason = 'tenant_suspended', updated_at = now()
     WHERE id IN (${sql.join(
       lockedRows.map((r) => sql`${r.id}::uuid`),
       sql`, `,
     )}) AND revoked_at IS NULL
     RETURNING id, user_id`);
  await deleteSessionPushSubscriptions(tx, revoked.rows.map((r) => r.id).sort());
  const rows = [...revoked.rows].sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const row of rows) {
    await audit.record(tx, {
      action: 'auth.session_revoked',
      actor: { kind: 'system' },
      objectId: row.id,
      after: { userId: row.user_id, reason: 'tenant_suspended' },
    });
  }
  return { revoked: rows.length, more: lockedRows.length === batch };
}

/** The whole sweep of one tenant, one transaction per batch; returns the sessions revoked. */
export async function sweepCutOffSessions(tenantId: string, batch = SESSION_SWEEP_BATCH) {
  let total = 0;
  for (;;) {
    const result = await withTenant(tenantId, (tx) => revokeCutOffSessions(tx, batch));
    total += result.revoked;
    if (!result.more) return total;
  }
}

const schema = PLATFORM_TENANT_EVENTS[TENANT_SUSPENDED][1];

export const tenantSuspendedSubscription: EventSubscription<z.infer<typeof schema>> = {
  type: TENANT_SUSPENDED,
  version: 1,
  schema,
  handle: async ({ tenantId, data }) => {
    // The tenant is the channel's (the relay's row), never the payload's: a mismatch is refused.
    if (data.tenantId !== tenantId) throw new Error('TENANT_MISMATCH');
    await sweepCutOffSessions(tenantId);
  },
};
