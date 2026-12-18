// Local phone → Zalo uid resolution for the remote code dispatcher: before spending one of the
// 30-per-hour `findUser` lookups (A16), ask the tenant's own data whether the sender account already
// knows this phone's Zalo user. The phone must belong to a customer (customer_identities `phone`),
// and that same customer must already hold exactly one Zalo user on the SENDER account: a
// `zalo_uid` identity or a live `user` contact of that account. A uid is never taken from another
// account (CLAUDE.md invariant 5), and any doubt (no customer, no uid, two different uids) answers
// undefined so the caller falls back to the real lookup. Runs inside the caller's `withTenant`.
import { sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';

export interface KnownZaloContact {
  readonly uid: string;
  readonly globalId: string | null;
}

export async function findKnownZaloContact(
  tx: Tx,
  phoneBidx: Buffer,
  senderChannelAccountId: string,
): Promise<KnownZaloContact | undefined> {
  const { rows } = await tx.execute<{ uid: string; global_id: string | null }>(sql`
    WITH owner AS (
      SELECT DISTINCT COALESCE(c.merged_into_id, c.id) AS id
      FROM customer_identities i
      JOIN customers c ON c.tenant_id = i.tenant_id AND c.id = i.customer_id
      WHERE i.tenant_id = current_setting('app.tenant_id')::uuid
        AND i.kind = 'phone' AND i.value_bidx = ${phoneBidx}
    ), known AS (
      SELECT i.value AS uid, NULL::text AS global_id
      FROM customer_identities i
      JOIN customers c ON c.tenant_id = i.tenant_id AND c.id = i.customer_id
      JOIN owner o ON o.id = COALESCE(c.merged_into_id, c.id)
      WHERE i.tenant_id = current_setting('app.tenant_id')::uuid
        AND i.kind = 'zalo_uid' AND i.channel_account_id = ${senderChannelAccountId}::uuid
      UNION ALL
      SELECT k.external_id AS uid, k.global_id
      FROM channel_contacts k
      JOIN customers c ON c.tenant_id = k.tenant_id AND c.id = k.customer_id
      JOIN owner o ON o.id = COALESCE(c.merged_into_id, c.id)
      WHERE k.tenant_id = current_setting('app.tenant_id')::uuid
        AND k.kind = 'user' AND k.gone_at IS NULL
        AND k.channel_account_id = ${senderChannelAccountId}::uuid
    )
    SELECT uid, max(global_id) AS global_id FROM known GROUP BY uid`);
  // Exactly one owner customer (DISTINCT above) is not enforced here: two customers sharing a phone
  // cannot exist (unique phone identity), merged ones collapse in `owner`. Exactly one uid is.
  if (rows.length !== 1) return undefined;
  const [row] = rows;
  return { uid: row!.uid, globalId: row!.global_id };
}
