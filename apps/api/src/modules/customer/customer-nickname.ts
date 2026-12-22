// S29-01. Its own module: both the contact sweep and the customer merge need it, and the merge
// must not import the sweep (import cycle).
import { sql } from 'drizzle-orm';
import { type Tx } from '../../platform/db/index.js';

/** Recompute one customer's nickname from its active linked friend contacts: newest synced
 * non-empty alias wins; none clears it. Never bumps version (background alias sync). */
export async function syncCustomerNickname(tx: Tx, customerId: string): Promise<void> {
  // Two lookups that each start from the customer: an OR over both would scan every contact.
  const desired = await tx.execute<{
    nickname: string | null;
  }>(sql`SELECT NULLIF(btrim(c.alias_name), '') AS nickname
    FROM (
      SELECT d.* FROM channel_contacts d
      WHERE d.tenant_id = current_setting('app.tenant_id')::uuid AND d.customer_id = ${customerId}
      UNION ALL
      SELECT u.* FROM customers k
      JOIN customer_identities i ON i.tenant_id = k.tenant_id AND i.customer_id = k.id
        AND i.kind = 'zalo_uid'
      JOIN channel_contacts u ON u.tenant_id = i.tenant_id
        AND u.channel_account_id = i.channel_account_id AND u.kind = 'user'
        AND u.external_id = i.value
      WHERE k.tenant_id = current_setting('app.tenant_id')::uuid
        AND (k.id = ${customerId} OR k.merged_into_id = ${customerId})
    ) c
    JOIN channel_accounts a ON a.tenant_id = c.tenant_id AND a.id = c.channel_account_id
      AND a.lifecycle = 'active'
    WHERE c.kind = 'user' AND c.alias_name IS NOT NULL AND c.gone_at IS NULL
      AND c.excluded_at IS NULL
    ORDER BY c.alias_changed_at DESC NULLS LAST, c.last_synced_at DESC, c.id DESC LIMIT 1`);
  const nickname = desired.rows[0]?.nickname ?? null;
  await tx.execute(sql`UPDATE customers SET nickname = ${nickname}, updated_at = now()
    WHERE id = ${customerId} AND nickname IS DISTINCT FROM ${nickname}`);
}
