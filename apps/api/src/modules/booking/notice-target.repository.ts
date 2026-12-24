import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { openOutboundUserConversation } from '../chat/inbound/thread.repository.js';

export type NoticeTarget =
  | { conversationId: string }
  | { conversationId: null; reason: 'no_conversation' | 'channel_removed' | 'needs_lookup' };

/** The account `ca` is linked to the appointment's branch (its branch list, not ca.branch_id). */
const listedForBranch = sql`EXISTS (SELECT 1 FROM channel_account_branches cab
  WHERE cab.tenant_id = a.tenant_id AND cab.channel_account_id = ca.id AND cab.branch_id = a.branch_id)`;

/**
 * S15-05b (ADR 0003 M10): the 1-1 conversation an appointment notice, reminder or proposal goes to,
 * for an appointment at branch B, in order: (1) the preferred conversation (`preferred`, evaluated
 * with alias `a` = appointments), (2) the latest 1-1 conversation of the (effective, after merge)
 * customer on an active account listed for B, (3) B's default account when the customer has a
 * zalo_uid identity on that very account (Q-07: never across accounts; the thread is created),
 * (4) nothing. Session state is ignored: a
 * disconnected active account still queues on its own send queue. `undefined` = not visible (RLS).
 * Never looks a phone number up here (no findUser, not inside a business transaction): with
 * `deferLookup`, a customer with a phone and no uid on B's default account gets `needs_lookup` and
 * the caller enqueues the lookup job instead. `(4)` is then `no_conversation`.
 */
export async function resolveNoticeTarget(
  tx: Tx,
  appointmentId: string,
  preferred: SQL,
  opts: { deferLookup?: boolean } = {},
): Promise<NoticeTarget | undefined> {
  const head = (
    await tx.execute<{
      branchId: string;
      customerId: string | null;
      ranked: string | null;
      removedOnly: boolean;
    }>(sql`SELECT a.branch_id::text AS "branchId", eff.id::text AS "customerId",
        (SELECT conv.id::text FROM conversations conv
          JOIN channel_accounts ca ON ca.tenant_id = conv.tenant_id AND ca.id = conv.channel_account_id
          WHERE conv.tenant_id = a.tenant_id AND conv.thread_type = 'user'
            AND conv.customer_id = eff.id AND ca.lifecycle = 'active' AND ${listedForBranch}
          ORDER BY (conv.id = ${preferred}) IS TRUE DESC, conv.last_inbound_at DESC NULLS LAST,
            conv.last_message_at DESC, conv.id
          LIMIT 1) AS ranked,
        EXISTS (SELECT 1 FROM conversations conv
          JOIN channel_accounts ca ON ca.tenant_id = conv.tenant_id AND ca.id = conv.channel_account_id
          WHERE conv.tenant_id = a.tenant_id AND conv.thread_type = 'user'
            AND conv.customer_id = eff.id AND ca.lifecycle = 'removed' AND ${listedForBranch}
        ) AS "removedOnly"
      FROM appointments a
      LEFT JOIN customers c ON c.tenant_id = a.tenant_id AND c.id = a.customer_id
      CROSS JOIN LATERAL (SELECT COALESCE(c.merged_into_id, c.id) AS id) eff
      WHERE a.id = ${appointmentId}::uuid`)
  ).rows[0];
  if (head === undefined) return undefined;
  if (head.ranked !== null) return { conversationId: head.ranked };
  if (head.customerId === null) return { conversationId: null, reason: 'no_conversation' };
  // Step 3: only the identity on B's default account itself; a uid seen by another account is not
  // the same thread (Q-07).
  const identity = (
    await tx.execute<{ accountId: string; uid: string }>(sql`
      SELECT cab.channel_account_id::text AS "accountId", ci.value AS uid
      FROM channel_account_branches cab
      JOIN channel_accounts ca ON ca.tenant_id = cab.tenant_id AND ca.id = cab.channel_account_id
        AND ca.lifecycle = 'active'
      JOIN customer_identities ci ON ci.tenant_id = cab.tenant_id
        AND ci.channel_account_id = cab.channel_account_id AND ci.kind = 'zalo_uid'
        AND ci.customer_id = ${head.customerId}::uuid
      WHERE cab.branch_id = ${head.branchId}::uuid AND cab.is_default
      ORDER BY ci.id LIMIT 1`)
  ).rows[0];
  if (identity !== undefined) {
    const opened = await openOutboundUserConversation(tx, {
      accountId: identity.accountId,
      uid: identity.uid,
      customerId: head.customerId,
    });
    if (opened !== null) return { conversationId: opened };
  }
  if (identity === undefined && opts.deferLookup) {
    const lookable = (
      await tx.execute<{ ok: boolean }>(sql`
        SELECT EXISTS (
          SELECT 1 FROM channel_account_branches cab
          JOIN channel_accounts ca ON ca.tenant_id = cab.tenant_id AND ca.id = cab.channel_account_id
            AND ca.lifecycle = 'active' AND ca.kind = 'zalo_personal'
          WHERE cab.branch_id = ${head.branchId}::uuid AND cab.is_default
            AND EXISTS (SELECT 1 FROM customer_identities ci
              WHERE ci.tenant_id = cab.tenant_id AND ci.kind = 'phone'
                AND ci.customer_id = ${head.customerId}::uuid)
        ) AS ok`)
    ).rows[0];
    if (lookable?.ok === true) return { conversationId: null, reason: 'needs_lookup' };
  }
  return {
    conversationId: null,
    reason: head.removedOnly ? 'channel_removed' : 'no_conversation',
  };
}
